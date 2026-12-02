import { RewireError, RunEvent } from "@rewire/core";
import type { ChatRequest, ChatResponse, Provider } from "@rewire/providers";
import { call, FauxProvider, text } from "@rewire/providers";
import { describe, expect, test, vi } from "vitest";
import {
  type AgentTool,
  type LoopHooks,
  lengthNudge,
  MAX_LENGTH_CONTINUES,
  runAgent,
  wrapUpNote,
} from "../src/index.js";

const mkTool = (name: string, content = "ok", required: string[] = []) => {
  const execute = vi.fn(async (args: Record<string, unknown>) => ({
    content: name === "echo" ? String(args.value) : content,
    isError: false,
  }));
  const tool: AgentTool = {
    spec: {
      name,
      description: name,
      inputSchema: { type: "object", required },
    },
    execute,
  };
  return { tool, execute };
};

const base = (provider: Provider, tools: AgentTool[], extra: object = {}) => ({
  provider,
  model: "m",
  system: "sys",
  prompt: "go",
  tools,
  maxTurns: 10,
  emit: () => {},
  runId: "r1",
  stage: "impl",
  ...extra,
});

describe("runAgent", () => {
  test("history is sent before the new prompt", async () => {
    const faux = new FauxProvider([text("ok")]);
    const h1 = { role: "user" as const, content: "a" };
    const h2 = { role: "assistant" as const, content: "b" };
    const res = await runAgent(base(faux, [], { history: [h1, h2], prompt: "p" }));
    expect(faux.requests[0]?.messages).toEqual([h1, h2, { role: "user", content: "p" }]);
    expect(res.messages.slice(0, 3)).toEqual([h1, h2, { role: "user", content: "p" }]);
  });

  const calls2 = {
    role: "assistant" as const,
    content: "x",
    toolCalls: [
      { id: "t1", name: "echo", arguments: {} },
      { id: "t2", name: "echo", arguments: {} },
    ],
  };
  const res = (id: string) => ({ role: "tool" as const, content: id, toolCallId: id });

  test("history with reversed tool results is accepted unchanged", async () => {
    const faux = new FauxProvider([text("ok")]);
    const history = [{ role: "user" as const, content: "a" }, calls2, res("t2"), res("t1")];
    await runAgent(base(faux, [], { history }));
    expect(faux.requests[0]?.messages.slice(0, 4)).toEqual(history);
  });

  test("history with partially answered tool calls is rejected", async () => {
    const faux = new FauxProvider([text("ok")]);
    const history = [{ role: "user" as const, content: "a" }, calls2, res("t1")];
    const err = await runAgent(base(faux, [], { history })).catch((e) => e);
    expect(err).toBeInstanceOf(RewireError);
    expect(err.code).toBe("loop_history_invalid");
    expect(faux.requests).toHaveLength(0);
  });

  test("history with an unmatched call in a non-last assistant message is rejected", async () => {
    const faux = new FauxProvider([text("ok")]);
    const history = [
      { role: "user" as const, content: "a" },
      calls2,
      { role: "user" as const, content: "b" },
      { role: "assistant" as const, content: "done" },
    ];
    const err = await runAgent(base(faux, [], { history })).catch((e) => e);
    expect(err).toBeInstanceOf(RewireError);
    expect(err.code).toBe("loop_history_invalid");
    expect(faux.requests).toHaveLength(0);
  });

  test("history with a dangling tool call is rejected", async () => {
    const faux = new FauxProvider([text("ok")]);
    const history = [
      { role: "user" as const, content: "a" },
      {
        role: "assistant" as const,
        content: "x",
        toolCalls: [{ id: "t1", name: "echo", arguments: {} }],
      },
    ];
    const err = await runAgent(base(faux, [], { history })).catch((e) => e);
    expect(err).toBeInstanceOf(RewireError);
    expect(err.code).toBe("loop_history_invalid");
    expect(faux.requests).toHaveLength(0);
  });

  test("executes tool calls and feeds results back", async () => {
    const faux = new FauxProvider([call("echo", { value: "a" }), text("done")]);
    const echo = mkTool("echo");
    const res = await runAgent(base(faux, [echo.tool]));
    expect(echo.execute).toHaveBeenCalledTimes(1);
    expect(faux.requests[1]?.messages.some((m) => m.role === "tool" && m.content === "a")).toBe(
      true,
    );
    expect(res.endedBy).toBe("model");
    expect(res.lastText).toBe("done");
    expect(res.turns).toBe(2);
  });

  test("truncated message tool calls are not executed", async () => {
    const faux = new FauxProvider([
      { toolCalls: [{ id: "", name: "write", arguments: { p: 1 } }], stopReason: "length" },
      text("ok"),
    ]);
    const write = mkTool("write");
    await runAgent(base(faux, [write.tool]));
    expect(write.execute).not.toHaveBeenCalled();
    const toolMsg = faux.requests[1]?.messages.find((m) => m.role === "tool");
    expect(toolMsg?.content).toBe(
      'Tool call "write" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.',
    );
  });

  test("a call with invalid arguments goes back to the model as an error result", async () => {
    const bad = {
      id: "b1",
      name: "write",
      arguments: {},
      invalid: "the arguments are not valid JSON",
    };
    const faux = new FauxProvider([{ toolCalls: [bad] }, call("write", { p: 1 }), text("ok")]);
    const write = mkTool("write");
    const res = await runAgent(base(faux, [write.tool]));
    expect(res.endedBy).toBe("model");
    expect(write.execute).toHaveBeenCalledTimes(1);
    const sent = faux.requests[1]?.messages ?? [];
    expect(sent.find((m) => m.role === "tool")?.content).toMatch(
      /^Tool call "write" was not executed: the arguments are not valid JSON\. Re-issue/,
    );
    // The marker never reaches the history.
    const stored = sent.find((m) => m.role === "assistant")?.toolCalls?.[0];
    expect(stored).toEqual({ id: "b1", name: "write", arguments: {} });
  });

  test("only invalid calls for 3 turns in a row fail with provider_bad_tool_args", async () => {
    const bad = () => ({
      toolCalls: [
        { id: "", name: "write", arguments: {}, invalid: "the arguments are not valid JSON" },
      ],
    });
    const faux = new FauxProvider([bad(), bad(), bad(), text("never")]);
    const res = await runAgent(base(faux, [mkTool("write").tool]));
    expect(res.endedBy).toBe("error");
    expect(res.error?.code).toBe("provider_bad_tool_args");
    expect(faux.requests).toHaveLength(3);
  });

  test("a reply cut off at the output cap with no tool call is told so and continues", async () => {
    const faux = new FauxProvider([
      { text: "", stopReason: "length" },
      call("echo", { value: "a" }),
      text("done"),
    ]);
    const echo = mkTool("echo");
    const res = await runAgent(base(faux, [echo.tool], { maxTokens: 8192 }));
    expect(res.endedBy).toBe("model");
    expect(res.lastText).toBe("done");
    expect(echo.execute).toHaveBeenCalledTimes(1);
    expect(faux.requests[1]?.messages.at(-1)).toEqual({
      role: "user",
      content: lengthNudge(8192),
    });
    expect(lengthNudge(8192)).toMatch(/output limit \(8192 tokens\).*smaller/);
  });

  test("length continuations are bounded: the 4th cut-off reply in a row ends the run", async () => {
    const cut = { text: "thinking...", stopReason: "length" as const };
    const faux = new FauxProvider([cut, cut, cut, cut, text("never")]);
    const res = await runAgent(base(faux, []));
    expect(res.endedBy).toBe("model");
    expect(faux.requests).toHaveLength(1 + MAX_LENGTH_CONTINUES);
  });

  test("a stage with a finishTurn hook still decides about a cut-off reply itself", async () => {
    const faux = new FauxProvider([{ text: "x", stopReason: "length" }]);
    const finishTurn = vi.fn(async () => ({ action: "end" as const }));
    const res = await runAgent(base(faux, [], { hooks: { finishTurn } }));
    expect(finishTurn).toHaveBeenCalledTimes(1);
    expect(res.endedBy).toBe("model");
  });

  test("wrapUp: remaining turns are announced, and the last turn sends toolChoice none", async () => {
    const steps = Array.from({ length: 4 }, () => call("echo", { value: "a" }));
    const faux = new FauxProvider([...steps, text("summary: did 4 echoes")]);
    const echo = mkTool("echo");
    const res = await runAgent(base(faux, [echo.tool], { maxTurns: 5, wrapUp: true }));
    expect(res.endedBy).toBe("max_turns");
    expect(res.lastText).toBe("summary: did 4 echoes");
    const lastUserOf = (i: number) => faux.requests[i]?.messages.at(-1);
    expect(lastUserOf(0)?.role).toBe("user");
    expect(lastUserOf(0)?.content).toBe("go");
    expect(lastUserOf(1)?.role).toBe("tool");
    expect(lastUserOf(2)?.content).toBe(wrapUpNote(3));
    expect(lastUserOf(3)?.content).toBe(wrapUpNote(2));
    expect(lastUserOf(4)?.content).toBe(wrapUpNote(1));
    expect(faux.requests.map((r) => r.toolChoice)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      "none",
    ]);
    // The notes are never stored.
    expect(res.messages.some((m) => m.content.startsWith("Note:"))).toBe(false);
    expect(res.messages.some((m) => m.content === wrapUpNote(1))).toBe(false);
  });

  test("wrapUp: a tool call on the last turn is answered, not run, and the run ends", async () => {
    const faux = new FauxProvider([call("echo", { value: "a" }), call("echo", { value: "b" })]);
    const echo = mkTool("echo");
    const res = await runAgent(base(faux, [echo.tool], { maxTurns: 2, wrapUp: true }));
    expect(res.endedBy).toBe("max_turns");
    expect(echo.execute).toHaveBeenCalledTimes(1);
    expect(res.messages.at(-1)).toMatchObject({
      role: "tool",
      content: expect.stringContaining("out of turns"),
    });
  });

  test("without wrapUp the requests carry no notes and no toolChoice", async () => {
    const faux = new FauxProvider([call("echo", { value: "a" }), call("echo", { value: "b" })]);
    await runAgent(base(faux, [mkTool("echo").tool], { maxTurns: 2 }));
    expect(faux.requests.every((r) => r.toolChoice === undefined)).toBe(true);
    expect(faux.requests[1]?.messages.at(-1)?.role).toBe("tool");
  });

  test("beforeToolCall block returns error result without executing", async () => {
    const faux = new FauxProvider([call("write", {}), text("ok")]);
    const write = mkTool("write");
    const hooks: LoopHooks = {
      beforeToolCall: async () => ({ block: true, reason: "nope" }),
    };
    await runAgent(base(faux, [write.tool], { hooks }));
    expect(write.execute).not.toHaveBeenCalled();
    expect(faux.requests[1]?.messages.find((m) => m.role === "tool")?.content).toContain("nope");
  });

  test("afterToolCall can replace the result", async () => {
    const faux = new FauxProvider([call("write", {}), text("ok")]);
    const write = mkTool("write");
    const hooks: LoopHooks = {
      afterToolCall: async () => ({ content: "replaced", isError: false }),
    };
    await runAgent(base(faux, [write.tool], { hooks }));
    expect(faux.requests[1]?.messages.find((m) => m.role === "tool")?.content).toBe("replaced");
  });

  test("finishTurn continue injects message and loops until end", async () => {
    const faux = new FauxProvider([text("a"), text("b")]);
    let n = 0;
    const hooks: LoopHooks = {
      finishTurn: async () =>
        n++ === 0 ? { action: "continue", inject: "gates failed: X" } : { action: "end" },
    };
    const res = await runAgent(base(faux, [], { hooks }));
    const last = faux.requests[1]?.messages.at(-1);
    expect(last?.role).toBe("user");
    expect(last?.content).toContain("gates failed: X");
    expect(res.turns).toBe(2);
    expect(res.endedBy).toBe("model");
  });

  test("stops at maxTurns with endedBy max_turns", async () => {
    const faux = new FauxProvider([call("echo", { value: "a" }), call("echo", { value: "b" })]);
    const echo = mkTool("echo");
    const res = await runAgent(base(faux, [echo.tool], { maxTurns: 2 }));
    expect(res.endedBy).toBe("max_turns");
    expect(res.turns).toBe(2);
    expect(faux.callCount).toBe(2);
  });

  test("unknown tool yields error result listing available tools", async () => {
    const faux = new FauxProvider([call("nope", {}), text("ok")]);
    const echo = mkTool("echo");
    const other = mkTool("other");
    await runAgent(base(faux, [echo.tool, other.tool]));
    const msg = faux.requests[1]?.messages.find((m) => m.role === "tool");
    expect(msg?.content).toBe('Unknown tool "nope". Available: echo, other');
  });

  test("missing required key yields error result without executing", async () => {
    const faux = new FauxProvider([call("write", { a: 1 }), text("ok")]);
    const write = mkTool("write", "ok", ["path"]);
    await runAgent(base(faux, [write.tool]));
    expect(write.execute).not.toHaveBeenCalled();
    expect(faux.requests[1]?.messages.find((m) => m.role === "tool")?.content).toContain("path");
  });

  test("a throwing tool becomes an error result and the loop continues", async () => {
    const faux = new FauxProvider([call("boom", {}), text("ok")]);
    const boom: AgentTool = {
      spec: { name: "boom", description: "", inputSchema: {} },
      execute: async () => {
        throw new Error("kaput");
      },
    };
    const res = await runAgent(base(faux, [boom]));
    expect(faux.requests[1]?.messages.find((m) => m.role === "tool")?.content).toBe(
      "Tool boom failed: kaput",
    );
    expect(res.endedBy).toBe("model");
  });

  test("stopReason tool_use with no calls injects a nudge and counts a turn", async () => {
    const faux = new FauxProvider([{ text: "hmm", stopReason: "tool_use" }, text("fine")]);
    const res = await runAgent(base(faux, []));
    const last = faux.requests[1]?.messages.at(-1);
    expect(last).toEqual({
      role: "user",
      content:
        "You indicated a tool call but none was received. Re-issue it, or answer without tools.",
    });
    expect(res.turns).toBe(2);
    expect(res.endedBy).toBe("model");
  });

  test("tool calls with stopReason end are still executed", async () => {
    const faux = new FauxProvider([
      { toolCalls: [{ id: "", name: "echo", arguments: { value: "z" } }], stopReason: "end" },
      text("done"),
    ]);
    const echo = mkTool("echo");
    await runAgent(base(faux, [echo.tool]));
    expect(echo.execute).toHaveBeenCalledTimes(1);
  });

  test("provider error gives endedBy error with the error attached", async () => {
    const provider: Provider = {
      chat: async () => {
        throw new RewireError("provider_error", "bad");
      },
    };
    const res = await runAgent(base(provider, []));
    expect(res.endedBy).toBe("error");
    expect(res.error?.code).toBe("provider_error");
  });

  test("non-RewireError throw is wrapped in loop_provider_error", async () => {
    const provider: Provider = {
      chat: async () => {
        throw new Error("weird");
      },
    };
    const res = await runAgent(base(provider, []));
    expect(res.endedBy).toBe("error");
    expect(res.error?.code).toBe("loop_provider_error");
  });

  test("stopReason error gives endedBy error", async () => {
    const provider: Provider = {
      chat: async (): Promise<ChatResponse> => ({
        message: { text: "", toolCalls: [] },
        stopReason: "error",
        usage: { inputTokens: 0, outputTokens: 0 },
      }),
    };
    const res = await runAgent(base(provider, []));
    expect(res.endedBy).toBe("error");
    expect(res.error).toBeInstanceOf(RewireError);
  });

  test("abort before the call gives endedBy aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const faux = new FauxProvider([text("x")]);
    const res = await runAgent(base(faux, [], { signal: ac.signal }));
    expect(res.endedBy).toBe("aborted");
    expect(faux.callCount).toBe(0);
  });

  test("provider_aborted gives endedBy aborted", async () => {
    const provider: Provider = {
      chat: async () => {
        throw new RewireError("provider_aborted", "aborted");
      },
    };
    const res = await runAgent(base(provider, []));
    expect(res.endedBy).toBe("aborted");
    expect(res.error).toBeUndefined();
  });

  test("abort during a tool stops remaining tools and the loop", async () => {
    const ac = new AbortController();
    const faux = new FauxProvider([
      {
        toolCalls: [
          { id: "", name: "a", arguments: {} },
          { id: "", name: "b", arguments: {} },
        ],
      },
      text("never"),
    ]);
    const a = mkTool("a");
    a.execute.mockImplementation(async () => {
      ac.abort();
      return { content: "ok", isError: false };
    });
    const b = mkTool("b");
    const res = await runAgent(base(faux, [a.tool, b.tool], { signal: ac.signal }));
    expect(res.endedBy).toBe("aborted");
    expect(b.execute).not.toHaveBeenCalled();
    expect(faux.callCount).toBe(1);
  });

  test("tool results over 64 KiB are truncated with a marker", async () => {
    const faux = new FauxProvider([call("big", {}), text("ok")]);
    const big = mkTool("big", "x".repeat(65536 + 100));
    await runAgent(base(faux, [big.tool]));
    const content = faux.requests[1]?.messages.find((m) => m.role === "tool")?.content ?? "";
    expect(content.startsWith("x".repeat(65536))).toBe(true);
    expect(content.endsWith("[truncated 100 bytes]")).toBe(true);
    expect(content.length).toBeLessThan(65536 + 60);
  });

  test("usage is summed across calls", async () => {
    let i = 0;
    const provider: Provider = {
      chat: async (_req: ChatRequest): Promise<ChatResponse> => {
        i++;
        return {
          message: {
            text: i === 1 ? "" : "done",
            toolCalls: i === 1 ? [{ id: "c1", name: "echo", arguments: { value: "a" } }] : [],
          },
          stopReason: i === 1 ? "tool_use" : "end",
          usage: { inputTokens: 10 * i, outputTokens: i },
        };
      },
    };
    const res = await runAgent(base(provider, [mkTool("echo").tool]));
    expect(res.usage).toEqual({ inputTokens: 30, outputTokens: 3 });
  });

  test("tool_call events validate against RunEvent with name + 200 char args summary", async () => {
    const events: RunEvent[] = [];
    const faux = new FauxProvider([call("echo", { value: "v".repeat(500) }), text("ok")]);
    await runAgent(base(faux, [mkTool("echo").tool], { emit: (e: RunEvent) => events.push(e) }));
    expect(events).toHaveLength(1);
    const parsed = RunEvent.parse(events[0]);
    expect(parsed.type).toBe("tool_call");
    if (parsed.type === "tool_call") {
      expect(parsed.tool).toBe("echo");
      expect(parsed.isError).toBe(false);
      expect(parsed.summary.startsWith("echo ")).toBe(true);
      expect(parsed.summary.length).toBe("echo ".length + 200);
      expect(parsed.stage).toBe("impl");
      expect(parsed.runId).toBe("r1");
    }
  });

  test("a tool's own summary hook replaces the raw arguments in its tool_call event", async () => {
    const events: RunEvent[] = [];
    const hooked = {
      ...mkTool("secretive").tool,
      summary: (args: Record<string, unknown>) => `safe:${String(args.n)}`,
    };
    const throwing = {
      ...mkTool("broken").tool,
      summary: () => {
        throw new Error("x");
      },
    };
    const faux = new FauxProvider([
      call("secretive", { n: 1, key: "xsk-hidden" }),
      call("broken", { key: "xsk-hidden" }),
      call("echo", { value: "plain" }),
      text("ok"),
    ]);
    await runAgent(
      base(faux, [hooked, throwing, mkTool("echo").tool], {
        emit: (e: RunEvent) => events.push(e),
      }),
    );
    const summaries = events.flatMap((e) => (e.type === "tool_call" ? [e.summary] : []));
    expect(summaries[0]).toBe("secretive safe:1");
    expect(summaries[1]).toBe("broken [summary unavailable]");
    expect(summaries[2]).toBe('echo {"value":"plain"}');
    expect(JSON.stringify(events)).not.toContain("xsk-hidden");
  });

  test("a tool's storedArguments hook replaces a call's arguments in history, not in the call", async () => {
    const KEY = "xsk-ant-api03-hiddenhiddenhiddenhidden";
    const guarded = mkTool("guarded");
    const tool: AgentTool = {
      ...guarded.tool,
      storedArguments: (args) =>
        String(args.q).includes("xsk-") ? { refused: "secret-shaped" } : undefined,
    };
    const broken: AgentTool = {
      ...mkTool("broken").tool,
      storedArguments: () => {
        throw new Error("x");
      },
    };
    const faux = new FauxProvider([
      call("guarded", { q: `a ${KEY}` }),
      call("guarded", { q: "plain" }),
      call("broken", { q: KEY }),
      text("ok"),
    ]);
    const res = await runAgent(base(faux, [tool, broken]));
    // The tool itself got the model's real arguments.
    expect(guarded.execute.mock.calls[0]?.[0]).toEqual({ q: `a ${KEY}` });
    const stored = res.messages.flatMap((m) => m.toolCalls ?? []).map((c) => c.arguments);
    expect(stored).toEqual([
      { refused: "secret-shaped" },
      { q: "plain" },
      { refused: "arguments unavailable" },
    ]);
    expect(JSON.stringify(res.messages)).not.toContain(KEY);
    // Later requests carry the stored form, never the key.
    expect(JSON.stringify(faux.requests.slice(1))).not.toContain(KEY);
  });

  test("never appends an empty assistant message", async () => {
    const faux = new FauxProvider([{ text: "", stopReason: "end" }]);
    const res = await runAgent(base(faux, []));
    const asst = res.messages.filter((m) => m.role === "assistant");
    expect(asst.every((m) => m.content !== "" || (m.toolCalls?.length ?? 0) > 0)).toBe(true);
  });

  describe("finishTurn fails closed", () => {
    const run = (decision: () => Promise<unknown>) =>
      runAgent(
        base(new FauxProvider([text("a"), text("b")]), [], {
          hooks: { finishTurn: decision as NonNullable<LoopHooks["finishTurn"]> },
        }),
      );
    test("unknown action gives error loop_hook_error", async () => {
      const res = await run(async () => ({ action: "fail" }));
      expect(res.endedBy).toBe("error");
      expect(res.error?.code).toBe("loop_hook_error");
    });
    test("undefined decision gives error without rejecting", async () => {
      const res = await run(async () => undefined);
      expect(res.endedBy).toBe("error");
      expect(res.error?.code).toBe("loop_hook_error");
    });
    test("continue with missing or empty inject gives error", async () => {
      for (const d of [{ action: "continue" }, { action: "continue", inject: "" }]) {
        const res = await run(async () => d);
        expect(res.endedBy).toBe("error");
        expect(res.error?.code).toBe("loop_hook_error");
      }
    });
    test("circular decision and throwing getter give error without rejecting", async () => {
      const circ: Record<string, unknown> = { action: "bogus" };
      circ.self = circ;
      const getter = {
        get action(): string {
          throw new Error("getter boom");
        },
      };
      for (const d of [circ, getter, { action: 1n }]) {
        const res = await run(async () => d);
        expect(res.endedBy).toBe("error");
        expect(res.error?.code).toBe("loop_hook_error");
      }
    });
    test("throwing finishTurn gives loop_hook_error", async () => {
      const res = await run(async () => {
        throw new Error("hook broke");
      });
      expect(res.endedBy).toBe("error");
      expect(res.error?.code).toBe("loop_hook_error");
    });
  });
});

describe("runAgent streaming and usage", () => {
  test("onText is passed to the provider as onDelta and sees each delta", async () => {
    const deltas: string[] = [];
    const seen: Array<ChatRequest["onDelta"]> = [];
    const provider: Provider = {
      async chat(req: ChatRequest): Promise<ChatResponse> {
        seen.push(req.onDelta);
        req.onDelta?.("hel");
        req.onDelta?.("lo");
        return {
          message: { text: "hello", toolCalls: [] },
          stopReason: "end",
          usage: { inputTokens: 1, outputTokens: 2 },
        };
      },
    };
    const res = await runAgent(base(provider, [], { onText: (d: string) => deltas.push(d) }));
    expect(typeof seen[0]).toBe("function");
    expect(deltas.join("")).toBe(res.lastText);
  });

  test("without onText the request carries no onDelta key", async () => {
    const keys: string[][] = [];
    const provider: Provider = {
      async chat(req: ChatRequest): Promise<ChatResponse> {
        keys.push(Object.keys(req));
        return {
          message: { text: "ok", toolCalls: [] },
          stopReason: "end",
          usage: { inputTokens: 0, outputTokens: 0 },
        };
      },
    };
    await runAgent(base(provider, []));
    expect(keys[0]).not.toContain("onDelta");
  });

  test("onUsage is called once per model call with that call's usage", async () => {
    let n = 0;
    const provider: Provider = {
      async chat(): Promise<ChatResponse> {
        n++;
        if (n === 1) {
          return {
            message: { text: "", toolCalls: [{ id: "c1", name: "noop", arguments: {} }] },
            stopReason: "tool_use",
            usage: { inputTokens: 10, outputTokens: 3 },
          };
        }
        return {
          message: { text: "done", toolCalls: [] },
          stopReason: "end",
          usage: { inputTokens: 20, outputTokens: 5 },
        };
      },
    };
    const usages: Array<{ inputTokens: number; outputTokens: number }> = [];
    const res = await runAgent(
      base(provider, [mkTool("noop").tool], { onUsage: (u: (typeof usages)[0]) => usages.push(u) }),
    );
    expect(usages).toEqual([
      { inputTokens: 10, outputTokens: 3 },
      { inputTokens: 20, outputTokens: 5 },
    ]);
    expect(res.usage).toEqual({ inputTokens: 30, outputTokens: 8 });
  });

  test("a throwing onUsage observer does not break the loop", async () => {
    const faux = new FauxProvider([text("ok")]);
    const res = await runAgent(
      base(faux, [], {
        onUsage: () => {
          throw new Error("observer");
        },
      }),
    );
    expect(res.endedBy).toBe("model");
  });
});
