// Design adapted from pi-mono packages/agent/src/agent-loop.ts — MIT License, © 2025 Mario Zechner
import { logEvent, RewireError, withLogContext } from "@rewire/core";
import {
  type ChatMessage,
  type ChatResponse,
  DEFAULT_CONTEXT_WINDOW,
  formulaLimit,
  type ToolCall,
  type Usage,
} from "@rewire/providers";
import { fitRequest } from "./context-budget.js";
import type { AgentTool, RunAgentOptions, RunAgentResult, ToolResult } from "./types.js";

const MAX_RESULT_BYTES = 64 * 1024;
const NO_TEXT = "(no text)";
const NO_CALL_NUDGE =
  "You indicated a tool call but none was received. Re-issue it, or answer without tools.";

/** Share of the reply timeout a prompt may take to read (#46), as the chat's prefill guard. */
const READING_SHARE = 0.8;
/** The reading-time cap never goes below this, so a stage can always send its task. */
const MIN_READABLE = 8000;
/** Calls with fewer input tokens say little about reading speed. */
const MIN_RATE_SAMPLE = 1000;
/** Turns in a row with only malformed tool calls before the stage fails (`provider_bad_tool_args`). */
export const MAX_INVALID_ARG_TURNS = 3;
/** A request's output cap when the stage sets none. */
export const DEFAULT_MAX_TOKENS = 8192;
/**
 * Replies in a row cut off at the output cap with no tool call that the loop answers with
 * `lengthNudge` and continues; the next one ends the run as a final reply did before.
 */
export const MAX_LENGTH_CONTINUES = 3;

/**
 * How many prompt tokens a call had to read rather than take from the server's prefix cache, or
 * undefined when that is unknown, for the reading speed (#46): a cache hit read in a moment would
 * otherwise make the model look many times faster than it reads, and the guard would let through
 * prompts it cannot read in time after the next cache miss. Known when the provider reports its
 * cache hits; when the request only appended to the previous one (the previous prompt is the
 * most a cache can hold, so this can only understate the speed); and on a run's first call
 * without prior history (nothing of it was sent before). After a clearing or with prior history
 * the cached share is unknown, so the call is not a sample.
 */
export function uncachedRead(
  usage: Usage,
  prevInput: number | undefined,
  appendOnly: boolean,
  fresh: boolean,
): number | undefined {
  if (usage.cachedInputTokens !== undefined) return usage.inputTokens - usage.cachedInputTokens;
  if (prevInput === undefined) return fresh ? usage.inputTokens : undefined;
  return appendOnly ? usage.inputTokens - prevInput : undefined;
}

/** With `wrapUp`, the model is told how many calls are left once this many or fewer remain. */
export const WRAP_UP_TURNS = 3;

/** The `wrapUp` note for a request with `left` calls left, this one included. */
export function wrapUpNote(left: number): string {
  if (left <= 1) {
    return "This is your last turn in this run: tools are off now. Reply with a short final summary: what you did, what is still missing or failing, and what the next step needs to know.";
  }
  return `Note: ${left} turns are left in this run, this one included; the last one has no tools. Prioritise finishing what matters most, in few large steps.`;
}

/** What the loop tells a model whose reply hit the output cap before it acted or finished. */
export function lengthNudge(maxTokens: number): string {
  return `Your reply hit the output limit (${maxTokens} tokens) before you finished or called a tool, so nothing was done. Continue in smaller steps: think less before acting, make one tool call at a time, and write large files in smaller pieces (create the file with part of it, then add the rest with further edits).`;
}

function truncate(content: string): string {
  const buf = Buffer.from(content, "utf8");
  if (buf.length <= MAX_RESULT_BYTES) return content;
  const head = buf.subarray(0, MAX_RESULT_BYTES).toString("utf8");
  return `${head}\n[truncated ${buf.length - MAX_RESULT_BYTES} bytes]`;
}

function missingRequired(tool: AgentTool, args: Record<string, unknown>): string[] {
  const required = tool.spec.inputSchema.required;
  if (!Array.isArray(required)) return [];
  return required.filter((k): k is string => typeof k === "string" && !(k in args));
}

function describe(v: unknown): string {
  let out: string | undefined;
  try {
    out = JSON.stringify(v);
  } catch {}
  if (out === undefined) {
    try {
      out = String(v);
    } catch {
      out = "<unprintable decision>";
    }
  }
  return out.length > 200 ? `${out.slice(0, 200)}...` : out;
}

async function runTool(
  call: ToolCall,
  tools: AgentTool[],
  hooks: RunAgentOptions["hooks"],
  signal: AbortSignal | undefined,
): Promise<ToolResult> {
  try {
    const tool = tools.find((t) => t.spec.name === call.name);
    let result: ToolResult;
    if (tool === undefined) {
      result = {
        content: `Unknown tool "${call.name}". Available: ${tools.map((t) => t.spec.name).join(", ")}`,
        isError: true,
      };
    } else {
      const missing = missingRequired(tool, call.arguments);
      const blocked = await hooks?.beforeToolCall?.(call);
      if (blocked?.block) {
        result = { content: blocked.reason, isError: true };
      } else if (missing.length > 0) {
        result = {
          content: `Invalid arguments for tool "${call.name}": missing required ${missing.join(", ")}`,
          isError: true,
        };
      } else {
        result = await tool.execute(call.arguments, signal);
      }
    }
    const replaced = await hooks?.afterToolCall?.(call, result);
    return replaced ?? result;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { content: `Tool ${call.name} failed: ${message}`, isError: true };
  }
}

/** The call as history keeps it: its tool's `storedArguments` in place of the real ones. */
function storedCall(withMarker: ToolCall, tools: AgentTool[]): ToolCall {
  const { invalid: _invalid, ...call } = withMarker;
  if (_invalid !== undefined) return call;
  const owner = tools.find((t) => t.spec.name === call.name);
  if (!owner?.storedArguments) return call;
  let stored: Record<string, unknown> | undefined;
  try {
    stored = owner.storedArguments(call.arguments);
  } catch {
    stored = { refused: "arguments unavailable" };
  }
  return stored === undefined ? call : { ...call, arguments: stored };
}

function validateHistory(history: ChatMessage[]): void {
  for (let i = 0; i < history.length; i++) {
    const m = history[i];
    if (m?.role !== "assistant" || !m.toolCalls || m.toolCalls.length === 0) continue;
    const answered = new Set<string>();
    for (let j = i + 1; j < history.length && history[j]?.role === "tool"; j++) {
      const id = history[j]?.toolCallId;
      if (id !== undefined) answered.add(id);
    }
    const missing = m.toolCalls.filter((c) => !answered.has(c.id));
    if (missing.length > 0) {
      throw new RewireError(
        "loop_history_invalid",
        `history has tool calls without tool results: ${missing.map((c) => c.name).join(", ")}`,
      );
    }
  }
}

/** One agent stage; everything it logs (#55) carries its stage name. */
export function runAgent(opts: RunAgentOptions): Promise<RunAgentResult> {
  return withLogContext({ stage: opts.stage }, () => runAgentImpl(opts));
}

async function runAgentImpl(opts: RunAgentOptions): Promise<RunAgentResult> {
  const { provider, tools, hooks, signal } = opts;
  const history = opts.history ?? [];
  validateHistory(history);
  const messages: ChatMessage[] = [...history, { role: "user", content: opts.prompt }];
  const usage = { inputTokens: 0, outputTokens: 0 };
  let turns = 0;
  let lastText = "";
  let invalidTurns = 0;
  let lengthStops = 0;
  const maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS;

  const finish = (endedBy: RunAgentResult["endedBy"], error?: RewireError): RunAgentResult => ({
    messages,
    turns,
    usage,
    lastText,
    endedBy,
    ...(error ? { error } : {}),
  });
  const fail = (e: unknown, code: string): RunAgentResult => {
    if (e instanceof RewireError) return finish("error", e);
    const msg = e instanceof Error ? e.message : String(e);
    return finish("error", new RewireError(code, msg));
  };

  // The context budget (design decision #42): cleared results by message index, which only
  // grows (the loop only appends), so the prompt prefix is stable between clearing batches.
  const budget = opts.context;
  const specs = tools.map((t) => t.spec);
  const cleared = new Map<number, string>();
  let window = DEFAULT_CONTEXT_WINDOW;
  let windowReads = 0;
  // The fastest reading speed this run has shown at least (#46): tokens the model had to read
  // (`uncachedRead`) over the time to its first output when the call streamed (every Ollama
  // call), else over the whole call (which includes writing, so it can only understate).
  let readRate: number | undefined;
  // The previous call's prompt tokens, and whether this request only appended to that prompt.
  let prevInput: number | undefined;
  let appendOnly = false;
  const readWindow = async (): Promise<void> => {
    windowReads++;
    try {
      const w = await (budget as NonNullable<typeof budget>).window();
      if (Number.isFinite(w) && w > 0) window = w;
    } catch {
      // keep the previous window
    }
  };

  while (true) {
    if (signal?.aborted) return finish("aborted");
    if (turns >= opts.maxTurns) return finish("max_turns");

    let sent: ChatMessage[] = [...messages];
    let estimated: number | undefined;
    if (budget) {
      if (windowReads === 0) await readWindow();
      try {
        const limit = Math.min((budget.limit ?? formulaLimit)(window), window);
        const timeout = budget.replyTimeoutMs;
        const readable =
          readRate !== undefined && timeout !== undefined && timeout > 0
            ? Math.max(MIN_READABLE, Math.floor(readRate * READING_SHARE * (timeout / 1000)))
            : undefined;
        const fit = fitRequest({
          system: opts.system,
          messages,
          tools: specs,
          from: history.length,
          cleared,
          agentTools: tools,
          estimate: (system, m, t) => budget.estimator.estimate(system, m, t),
          limit,
          window,
          ...(readable !== undefined && readable < limit ? { readable } : {}),
        });
        sent = fit.messages;
        appendOnly = fit.newly === 0;
        estimated = budget.estimator.estimate(opts.system, sent, specs);
        if (fit.newly > 0) {
          opts.emit({
            type: "context_cleared",
            runId: opts.runId,
            ts: new Date().toISOString(),
            stage: opts.stage,
            cleared: fit.newly,
            limit: fit.budget.limit,
            reason: fit.budget.reason,
          });
        }
      } catch (e) {
        return fail(e, "context_overflow");
      }
    }

    // Turns running out (option `wrapUp`): a note after everything else, never stored, so the
    // stored history (and the prompt prefix a server caches) stays as it was.
    const left = opts.maxTurns - turns;
    const lastTurn = opts.wrapUp === true && left === 1;
    if (opts.wrapUp === true && left <= WRAP_UP_TURNS) {
      sent = [...sent, { role: "user", content: wrapUpNote(left) }];
    }

    let res: ChatResponse;
    turns++;
    const started = Date.now();
    let firstChunkAt: number | undefined;
    try {
      res = await provider.chat({
        model: opts.model,
        system: opts.system,
        messages: sent,
        tools: specs,
        ...(lastTurn && specs.length > 0 ? { toolChoice: "none" as const } : {}),
        maxTokens,
        ...(signal ? { signal } : {}),
        ...(opts.onText ? { onDelta: opts.onText } : {}),
        ...(budget?.replyTimeoutMs !== undefined
          ? {
              onFirstChunk: () => {
                firstChunkAt ??= Date.now();
              },
            }
          : {}),
      });
    } catch (e) {
      if (signal?.aborted || (e instanceof RewireError && e.code === "provider_aborted")) {
        return finish("aborted");
      }
      return fail(e, "loop_provider_error");
    }
    if (signal?.aborted) return finish("aborted");
    if (budget) {
      const secs = ((firstChunkAt ?? Date.now()) - started) / 1000;
      const read = uncachedRead(res.usage, prevInput, appendOnly, history.length === 0);
      if (read !== undefined && Number.isFinite(read) && read >= MIN_RATE_SAMPLE && secs > 0) {
        readRate = Math.max(readRate ?? 0, read / secs);
      }
      prevInput = res.usage.inputTokens;
      if (estimated !== undefined) {
        try {
          budget.estimator.observe?.(estimated, res.usage.inputTokens);
        } catch {
          // an estimator must not break the loop
        }
      }
      // The window the server actually loaded the model with is known now.
      if (windowReads === 1) await readWindow();
    }

    usage.inputTokens += res.usage.inputTokens;
    usage.outputTokens += res.usage.outputTokens;
    if (opts.onUsage) {
      try {
        opts.onUsage({ inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens });
      } catch {
        // an observer must not break the loop
      }
    }
    if (res.stopReason === "error") {
      return finish(
        "error",
        new RewireError("loop_provider_error", "provider returned stopReason error"),
      );
    }

    const { text, toolCalls } = res.message;
    lastText = text;
    const assistant: ChatMessage = {
      role: "assistant",
      content: text === "" && toolCalls.length === 0 ? NO_TEXT : text,
    };
    if (toolCalls.length > 0) assistant.toolCalls = toolCalls.map((c) => storedCall(c, tools));
    // Opaque to everything but the provider that wrote them (Anthropic thinking blocks, which
    // must go back with a tool-using turn while thinking is on).
    if (res.message.reasoningBlocks && res.message.reasoningBlocks.length > 0) {
      assistant.reasoningBlocks = res.message.reasoningBlocks;
    }
    messages.push(assistant);

    if (lastTurn) {
      // The summary turn: nothing more runs. Calls sent anyway get results so the history stays
      // valid for a caller that continues from it.
      for (const call of toolCalls) {
        messages.push({
          role: "tool",
          content: `Tool call "${call.name}" was not executed: the run is out of turns.`,
          toolCallId: call.id,
        });
      }
      return finish("max_turns");
    }

    if (toolCalls.length > 0) {
      for (const call of toolCalls) {
        let result: ToolResult;
        if (signal?.aborted) {
          result = {
            content: `Tool call "${call.name}" was not executed: run aborted.`,
            isError: true,
          };
        } else if (res.stopReason === "length") {
          result = {
            content: `Tool call "${call.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`,
            isError: true,
          };
        } else if (call.invalid !== undefined) {
          result = {
            content: `Tool call "${call.name}" was not executed: ${call.invalid}. Re-issue it with arguments that are one complete JSON object matching the tool's schema; split very large content into smaller calls.`,
            isError: true,
          };
        } else {
          const t0 = Date.now();
          result = await runTool(call, tools, hooks, signal);
          logEvent("tool_exec", {
            tool: call.name,
            ms: Date.now() - t0,
            isError: result.isError,
            resultChars: result.content.length,
          });
        }
        const content = truncate(result.content);
        messages.push({ role: "tool", content, toolCallId: call.id });
        const owner = tools.find((t) => t.spec.name === call.name);
        let shown: string;
        if (owner?.summary) {
          try {
            shown = owner.summary(call.arguments);
          } catch {
            shown = "[summary unavailable]";
          }
        } else shown = JSON.stringify(call.arguments) ?? "";
        opts.emit({
          type: "tool_call",
          runId: opts.runId,
          ts: new Date().toISOString(),
          stage: opts.stage,
          tool: call.name,
          isError: result.isError,
          summary: `${call.name} ${shown.slice(0, 200)}`,
        });
      }
      // Malformed arguments go back to the model (above); a model that sends nothing else turn
      // after turn is not going to recover, so the stage fails as it did before, just later.
      if (toolCalls.every((c) => c.invalid !== undefined)) {
        invalidTurns++;
        if (invalidTurns >= MAX_INVALID_ARG_TURNS) {
          return finish(
            "error",
            new RewireError(
              "provider_bad_tool_args",
              `the model sent only tool calls with invalid arguments for ${invalidTurns} turns in a row`,
            ),
          );
        }
      } else invalidTurns = 0;
      continue;
    }

    if (res.stopReason === "tool_use") {
      messages.push({ role: "user", content: NO_CALL_NUDGE });
      continue;
    }

    // A reply cut off at the output cap with no tool call is not the model finishing: usually a
    // reasoning model spent the whole cap thinking, or tried to write a whole file in one reply.
    // A stage with its own finishTurn hook decides about truncation itself (the implementer).
    if (res.stopReason === "length" && !hooks?.finishTurn) {
      if (lengthStops < MAX_LENGTH_CONTINUES) {
        lengthStops++;
        messages.push({ role: "user", content: lengthNudge(maxTokens) });
        continue;
      }
    } else lengthStops = 0;

    if (hooks?.finishTurn) {
      let decision: Awaited<ReturnType<NonNullable<typeof hooks.finishTurn>>>;
      try {
        decision = await hooks.finishTurn({ messages, turns, lastText });
      } catch (e) {
        return fail(e, "loop_hook_error");
      }
      const d: unknown = decision;
      let action: unknown;
      let inject: unknown;
      try {
        action = (d as { action?: unknown } | null | undefined)?.action;
        inject = (d as { inject?: unknown } | null | undefined)?.inject;
      } catch (e) {
        return fail(e, "loop_hook_error");
      }
      if (action === "continue" && typeof inject === "string" && inject !== "") {
        messages.push({ role: "user", content: inject });
        continue;
      }
      if (action !== "end") {
        return finish(
          "error",
          new RewireError(
            "loop_hook_error",
            `finishTurn returned an invalid decision: ${describe(d)}`,
          ),
        );
      }
    }
    return finish("model");
  }
}
