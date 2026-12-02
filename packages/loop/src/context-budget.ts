import { RewireError, redact, sanitizeTerminal } from "@rewire/core";
import { type ChatMessage, type ToolSpec, USABLE_WINDOW_SHARE } from "@rewire/providers";
import type { AgentTool } from "./types.js";

/** The most recent tool results of a turn that the context budget never clears. */
export const IN_TURN_KEEP = 2;
/** The last-resort floor: the most recent tool result always stays. */
export const PREFILL_KEEP = 1;
/**
 * Once clearing starts, it goes down to this share of its trigger (the low-water mark).
 *
 * The prefix-cache model behind it: a server (Ollama's runner, Anthropic's cache) reuses the
 * longest prefix a request shares with the previous one, so stubbing the result at index i makes
 * the model re-read everything from i on. Clearing goes oldest first, so i is right after the
 * stubs of earlier batches, and the re-read is about the target. Each batch then buys
 * (limit - target) tokens of growth before the next one: re-read per token of growth is
 * target / (limit - target), 1.5 at 0.6 and 1.0 at 0.5. On a local model that reads a few
 * hundred tokens a second, that is minutes per clearing.
 */
export const LOW_WATER_SHARE = 0.5;
/**
 * The limit pass skips results whose stub would save fewer characters than this share of the
 * limit (in tokens; at ~4 characters a token, about 1% of it): stubbing one moves the start of
 * the re-read (see `LOW_WATER_SHARE`) back to it for almost no room. 2,450 characters at a 49K
 * limit. The last-resort passes (reading time, window) clear them too.
 */
export const MIN_CLEAR_GAIN_SHARE = 0.05;
/** Code points of the tool label in a stub. */
const LABEL_CAP = 120;

/**
 * What a cleared tool result becomes in the model-visible context: fixed text from the call's
 * safe label and the result's length, so the same result always clears to the same bytes.
 * `recall`: the chat's wording, which points at its `recall` tool for after the turn.
 */
export function clearedStub(label: string, chars: number, recall = false): string {
  const after = recall ? ", or use recall after this turn" : "";
  return `[tool output cleared to fit the context: ${label} — ${chars} chars. Run it again (with offset/limit for read) if you still need it${after}.]`;
}

const str = (args: Record<string, unknown>, k: string): string | undefined =>
  typeof args[k] === "string" ? (args[k] as string) : undefined;
const int = (args: Record<string, unknown>, k: string): string =>
  typeof args[k] === "number" && Number.isFinite(args[k]) ? ` ${k}=${args[k]}` : "";
const quoted = (s: string | undefined): string => (s === undefined ? "" : `"${s}"`);

/** Chosen fields of the agents' own tools (never the whole argument object). */
const FIELDS: Readonly<Record<string, (a: Record<string, unknown>) => string>> = {
  read: (a) => `${str(a, "path") ?? ""}${int(a, "offset")}${int(a, "limit")}`,
  grep: (a) => {
    const where = str(a, "path") ?? str(a, "glob");
    return `${quoted(str(a, "pattern"))}${where !== undefined ? ` in ${where}` : ""}`;
  },
  find: (a) => str(a, "glob") ?? str(a, "pattern") ?? "",
  bash: (a) => str(a, "command") ?? "",
  recall: (a) => quoted(str(a, "query")),
  skill: (a) => str(a, "name") ?? "",
  write: (a) => str(a, "path") ?? "",
  edit: (a) => str(a, "path") ?? "",
};

/**
 * The label of a call in its stub: the tool's own `summary` hook when it has one (web: the
 * cleaned query or host and path), else chosen fields of the known tools, else the name alone.
 * Never the raw argument object. Sanitized, redacted, whitespace folded, then capped.
 */
export function clearedLabel(
  name: string,
  args: Record<string, unknown>,
  tool: AgentTool | undefined,
): string {
  let shown: string;
  if (tool?.summary) {
    try {
      shown = tool.summary(args);
    } catch {
      shown = "[summary unavailable]";
    }
  } else shown = FIELDS[name]?.(args) ?? "";
  const line = redact(sanitizeTerminal(`${name} ${shown}`))
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(line).slice(0, LABEL_CAP).join("");
}

export type ClearOptions = {
  /** Messages from this index on are the current turn's (its user message and after). */
  from: number;
  /**
   * This turn's cleared results, by message index (indices are stable within a turn: the loop
   * only appends) → stub. Grows; never shrinks within a turn. Keyed by position, not call id,
   * so empty or repeated call ids cannot make two results share a stub.
   */
  cleared: Map<number, string>;
  /** Estimated input tokens of a request with these messages. */
  estimate: (messages: ChatMessage[]) => number;
  /** The stub label of a tool call (`clearedLabel`). */
  label: (call: { name: string; arguments: Record<string, unknown> }) => string;
  /** Clearing starts only when the estimate is over this. */
  max: number;
  /**
   * Once started, clearing goes on down to this (a low-water mark under `max`), so the turn can
   * add several results before the next clearing changes the prompt prefix again.
   */
  target: number;
  /** The most recent results of the turn that are never cleared. */
  keep: number;
  /**
   * Also clear a result whose call repeats one already cleared this turn (the model ran it
   * again because it needed it). Off for the limit, so a cleared read the model repeats is not
   * cleared again and the two cannot loop; on for the last resort.
   */
  clearReruns: boolean;
  /** Stubs mention the chat's `recall` tool. */
  recall?: boolean;
  /** Skip results whose stub would save fewer characters than this (default: none skipped). */
  minGain?: number;
};

/**
 * The messages a model call sends: every result already in `cleared` replaced by its stub, then,
 * when the estimate is over `max`, the oldest remaining results of the current turn (all but
 * the newest `keep`) cleared one at a time until it is at or under `target`. A result no longer
 * than its stub is left as it is. `messages` is not modified, and the ids of every call and
 * result stay as they were.
 */
export function clearToFit(
  messages: readonly ChatMessage[],
  o: ClearOptions,
): { messages: ChatMessage[]; estimate: number; newly: number } {
  const out = messages.map((m, i) => {
    const stub = m.role === "tool" ? o.cleared.get(i) : undefined;
    return stub === undefined ? m : { ...m, content: stub };
  });
  let estimate = o.estimate(out);
  let newly = 0;
  if (estimate <= o.max) return { messages: out, estimate, newly };
  // The call each result answers: the matching id in the assistant message before it (the
  // nearest one, so a repeated id still finds its own call).
  const callOf = (i: number): { name: string; arguments: Record<string, unknown> } => {
    const id = messages[i]?.toolCallId;
    for (let j = i - 1; j >= 0; j--) {
      const c = messages[j]?.toolCalls?.find((t) => t.id === id);
      if (c) return c;
    }
    return { name: "tool", arguments: {} };
  };
  const results: number[] = [];
  for (let i = Math.max(0, o.from); i < messages.length; i++) {
    if (messages[i]?.role === "tool") results.push(i);
  }
  const clearedLabels = new Set([...o.cleared.keys()].map((i) => o.label(callOf(i))));
  for (const i of results.slice(0, Math.max(0, results.length - o.keep))) {
    if (estimate <= o.target) break;
    if (o.cleared.has(i)) continue;
    const m = messages[i] as ChatMessage;
    const label = o.label(callOf(i));
    if (!o.clearReruns && clearedLabels.has(label)) continue;
    const stub = clearedStub(label, m.content.length, o.recall ?? false);
    if (stub.length >= m.content.length) continue;
    if (o.minGain !== undefined && m.content.length - stub.length < o.minGain) continue;
    o.cleared.set(i, stub);
    clearedLabels.add(label);
    out[i] = { ...m, content: stub };
    newly++;
    estimate = o.estimate(out);
  }
  return { messages: out, estimate, newly };
}

export type FitInput = {
  system: string;
  messages: readonly ChatMessage[];
  tools: ToolSpec[];
  /** Index of the run's own prompt in `messages` (earlier ones are prior history). */
  from: number;
  /** Cleared results so far (message index → stub); grows across the calls of one run. */
  cleared: Map<number, string>;
  agentTools: readonly AgentTool[];
  estimate: (system: string, messages: ChatMessage[], tools: ToolSpec[]) => number;
  /** Clearing starts over this many estimated tokens. */
  limit: number;
  /** The model's context window: a request is never sent over its usable share. */
  window: number;
  /** Tokens this model can read within its reply timeout (#46); clears further, never refuses. */
  readable?: number;
};

export type FitResult = {
  messages: ChatMessage[];
  /** Results cleared by this call, and the budget that made it clear (for the event). */
  newly: number;
  budget: { limit: number; reason: "limit" | "window" | "reading_time" };
};

/**
 * One agent run's context budget, applied before each model call: over `limit`, the oldest tool
 * results of the run (all but the newest {@link IN_TURN_KEEP}) become stubs, down to the
 * low-water mark. Over the usable share of the window even then, every result but the newest
 * goes, earlier history's too, and a request still over it is not sent (`context_overflow`):
 * a server would cut it from the front, losing the system prompt and the task.
 */
export function fitRequest(i: FitInput): FitResult {
  const base = {
    cleared: i.cleared,
    estimate: (m: ChatMessage[]) => i.estimate(i.system, m, i.tools),
    label: (c: { name: string; arguments: Record<string, unknown> }) =>
      clearedLabel(
        c.name,
        c.arguments,
        i.agentTools.find((t) => t.spec.name === c.name),
      ),
  };
  const low = (n: number): number => Math.floor(n * LOW_WATER_SHARE);
  let fitted = clearToFit(i.messages, {
    ...base,
    from: i.from,
    max: i.limit,
    target: low(i.limit),
    keep: IN_TURN_KEEP,
    clearReruns: false,
    minGain: Math.floor(MIN_CLEAR_GAIN_SHARE * i.limit),
  });
  let newly = fitted.newly;
  let budget: FitResult["budget"] = { limit: i.limit, reason: "limit" };
  let own = 0;
  for (let k = i.from; k < i.messages.length; k++) if (i.messages[k]?.role === "tool") own++;
  // Reading time (#46): a prompt this model cannot read before its reply timeout is cut further,
  // earlier history too, down to the newest result. Never a refusal: the window check decides that.
  if (i.readable !== undefined && fitted.estimate > i.readable) {
    fitted = clearToFit(i.messages, {
      ...base,
      from: 0,
      max: i.readable,
      target: low(i.readable),
      keep: Math.min(PREFILL_KEEP, own),
      clearReruns: true,
    });
    newly += fitted.newly;
    budget = { limit: i.readable, reason: "reading_time" };
  }
  const cap = Math.floor(USABLE_WINDOW_SHARE * i.window);
  if (fitted.estimate > cap) {
    fitted = clearToFit(i.messages, {
      ...base,
      from: 0,
      max: cap,
      target: Math.min(cap, low(i.limit)),
      keep: Math.min(PREFILL_KEEP, own),
      clearReruns: true,
    });
    newly += fitted.newly;
    budget = { limit: cap, reason: "window" };
    if (fitted.estimate > cap) {
      throw new RewireError(
        "context_overflow",
        `not sent: estimated ${fitted.estimate} tokens, over the ${cap} usable tokens of the model's ${i.window}-token window even with earlier tool outputs cleared; the server would cut the prompt from the front`,
        "the task, the system prompt and the newest tool result alone are too big for this model: load it with a larger context window (for Ollama, OLLAMA_CONTEXT_LENGTH), or route this role to a model with a larger one",
      );
    }
  }
  return { messages: fitted.messages, newly, budget };
}
