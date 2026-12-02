import { RunEvent } from "@rewire/core";
import type { ChatMessage, Provider } from "@rewire/providers";
import { call, FauxProvider, formulaLimit, text } from "@rewire/providers";
import { describe, expect, test, vi } from "vitest";
import {
  type AgentTool,
  type ContextBudget,
  clearedStub,
  fitRequest,
  LOW_WATER_SHARE,
  runAgent,
  uncachedRead,
} from "../src/index.js";

/** One token per character: sizes in tests read directly as tokens. */
const chars = {
  estimate: (system: string, messages: ChatMessage[]) =>
    system.length + messages.reduce((n, m) => n + m.content.length, 0),
};

const bigRead: AgentTool = {
  spec: { name: "read", description: "read", inputSchema: { type: "object" } },
  execute: async (args) => ({
    content: `${String(args.path)}:${"x".repeat(1000)}`,
    isError: false,
  }),
};

function run(provider: Provider, context: ContextBudget | undefined, extra: object = {}) {
  const events: RunEvent[] = [];
  const done = runAgent({
    provider,
    model: "m",
    system: "sys",
    prompt: "go",
    tools: [bigRead],
    maxTurns: 20,
    emit: (e) => events.push(e),
    runId: "r1",
    stage: "implementer",
    ...(context ? { context } : {}),
    ...extra,
  });
  return { done, events };
}

const reads = (n: number) =>
  Array.from({ length: n }, (_, i) => call("read", { path: `f${i}.ts` }));
const toolContents = (messages: ChatMessage[]) =>
  messages.filter((m) => m.role === "tool").map((m) => m.content);

describe("runAgent context budget (#42)", () => {
  test("unset: every request carries the whole history, as before", async () => {
    const faux = new FauxProvider([...reads(5), text("done")]);
    const { done } = run(faux, undefined);
    const res = await done;
    expect(faux.requests.at(-1)?.messages).toEqual(res.messages.slice(0, -1));
  });

  test("over the limit, the oldest results become stubs; the newest two and the history stay whole", async () => {
    const faux = new FauxProvider([...reads(6), text("done")]);
    const { done, events } = run(faux, {
      window: async () => 100_000,
      estimator: chars,
      limit: () => 3000,
    });
    const res = await done;
    expect(res.endedBy).toBe("model");
    const last = toolContents(faux.requests.at(-1)?.messages ?? []);
    expect(last).toHaveLength(6);
    // Cleared down to the low-water mark (60% of 3000): only the newest results stay.
    expect(last.slice(-2).every((c) => c.length > 1000)).toBe(true);
    expect(last[0]).toBe(clearedStub("read f0.ts", 1006));
    expect(last[0]).not.toContain("recall");
    // The run's own history keeps every result whole.
    expect(toolContents(res.messages).every((c) => c.length > 1000)).toBe(true);
    const cleared = events.filter((e) => e.type === "context_cleared");
    expect(cleared.length).toBeGreaterThan(0);
    expect(cleared[0]).toMatchObject({ stage: "implementer", limit: 3000, reason: "limit" });
    expect(RunEvent.safeParse(cleared[0]).success).toBe(true);
  });

  test("a cleared result stays cleared, so the prompt prefix is stable between batches", async () => {
    const faux = new FauxProvider([...reads(8), text("done")]);
    const { done } = run(faux, {
      window: async () => 100_000,
      estimator: chars,
      limit: () => 3000,
    });
    await done;
    const stubbed = faux.requests.map((r) =>
      (r.messages ?? []).flatMap((m, i) =>
        m.role === "tool" && m.content.startsWith("[tool output cleared") ? [i] : [],
      ),
    );
    for (let k = 1; k < stubbed.length; k++) {
      for (const i of stubbed[k - 1] ?? []) expect(stubbed[k]).toContain(i);
    }
  });

  test("over the usable window, earlier history's results go too", async () => {
    const history: ChatMessage[] = [
      { role: "user", content: "earlier" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "h1", name: "read", arguments: { path: "old.ts" } }],
      },
      { role: "tool", content: "y".repeat(3000), toolCallId: "h1" },
      { role: "assistant", content: "noted" },
    ];
    const faux = new FauxProvider([text("done")]);
    const { done, events } = run(faux, { window: async () => 2000, estimator: chars }, { history });
    const res = await done;
    expect(res.endedBy).toBe("model");
    const sent = faux.requests[0]?.messages ?? [];
    expect(sent[2]?.content).toBe(clearedStub("read old.ts", 3000));
    expect(events.find((e) => e.type === "context_cleared")).toMatchObject({
      reason: "window",
      limit: Math.floor(0.85 * 2000),
    });
  });

  test("a request still over the usable window is not sent: context_overflow", async () => {
    const faux = new FauxProvider([text("never")]);
    const { done } = run(
      faux,
      { window: async () => 2000, estimator: chars },
      { prompt: "p".repeat(5000) },
    );
    const res = await done;
    expect(res.endedBy).toBe("error");
    expect(res.error?.code).toBe("context_overflow");
    expect(res.error?.message).toMatch(
      /^not sent: estimated \d+ tokens, over the 1700 usable tokens/,
    );
    expect(faux.requests).toHaveLength(0);
  });

  test("the window is read before the first call and again after it", async () => {
    const window = vi
      .fn<() => Promise<number>>()
      .mockResolvedValueOnce(100_000)
      .mockResolvedValueOnce(4000);
    const faux = new FauxProvider([...reads(4), text("done")]);
    const { done, events } = run(faux, { window, estimator: chars });
    await done;
    expect(window).toHaveBeenCalledTimes(2);
    // The loaded window (4000) replaced the first answer: formulaLimit(4000) applies from call 2.
    expect(events.find((e) => e.type === "context_cleared")).toMatchObject({
      limit: formulaLimit(4000),
    });
  });

  test("on a slow reader, prompts are cut to what it reads within the reply timeout (#46)", async () => {
    // Each model call takes 100 s and reports 5,000 input tokens: at least 50 tokens/s, so with a
    // 300 s reply timeout a prompt may hold 50 × 0.8 × 300 = 12,000 tokens.
    let clock = 0;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const turns = [...reads(6).map((t) => ({ ...t })), text("done")];
      const inner = new FauxProvider(turns);
      const slow: Provider = {
        async chat(req) {
          clock += 100_000;
          const r = await inner.chat(req);
          return { ...r, usage: { inputTokens: 5000, outputTokens: 10 } };
        },
      };
      const big: AgentTool = {
        ...bigRead,
        execute: async (args) => ({
          content: `${String(args.path)}:${"x".repeat(5000)}`,
          isError: false,
        }),
      };
      const { done, events } = run(
        slow,
        {
          window: async () => 200_000,
          estimator: chars,
          limit: () => 100_000,
          replyTimeoutMs: 300_000,
        },
        { tools: [big] },
      );
      expect((await done).endedBy).toBe("model");
      const reading = events.filter(
        (e) => e.type === "context_cleared" && e.reason === "reading_time",
      );
      expect(reading.length).toBeGreaterThan(0);
      expect(reading[0]).toMatchObject({ limit: 12000 });
      for (const r of inner.requests.slice(1)) {
        expect(chars.estimate(r.system, r.messages)).toBeLessThanOrEqual(12000);
      }
    } finally {
      now.mockRestore();
    }
  });

  test("reading speed: uncached tokens over the time to the first chunk, not cache hits (#46)", async () => {
    // Each call: 40 s to its first chunk, 100 s in all; 20,000 prompt tokens of which 18,000
    // came from the server's prefix cache. Read: 2,000 tokens in 40 s = 50 tokens/s, so a 300 s
    // reply timeout allows 50 × 0.8 × 300 = 12,000. Counting the cache hit as read (20,000 / 100 s)
    // would allow 48,000, a prompt the model cannot read in time after a cache miss.
    let clock = 0;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const inner = new FauxProvider([...reads(6), text("done")]);
      const streaming: Provider = {
        async chat(req) {
          clock += 40_000;
          req.onFirstChunk?.();
          clock += 60_000;
          const r = await inner.chat(req);
          return {
            ...r,
            usage: { inputTokens: 20_000, outputTokens: 10, cachedInputTokens: 18_000 },
          };
        },
      };
      const big: AgentTool = {
        ...bigRead,
        execute: async (args) => ({
          content: `${String(args.path)}:${"x".repeat(5000)}`,
          isError: false,
        }),
      };
      const { done, events } = run(
        streaming,
        {
          window: async () => 200_000,
          estimator: chars,
          limit: () => 100_000,
          replyTimeoutMs: 300_000,
        },
        { tools: [big] },
      );
      expect((await done).endedBy).toBe("model");
      const reading = events.filter(
        (e) => e.type === "context_cleared" && e.reason === "reading_time",
      );
      expect(reading[0]).toMatchObject({ limit: 12000 });
    } finally {
      now.mockRestore();
    }
  });

  test("uncachedRead: provider-reported hits, append-only deltas, a fresh first call, else unknown", () => {
    const u = (inputTokens: number, cachedInputTokens?: number) => ({
      inputTokens,
      outputTokens: 1,
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    });
    expect(uncachedRead(u(1000, 900), 500, false, false)).toBe(100);
    expect(uncachedRead(u(5000), undefined, false, true)).toBe(5000);
    expect(uncachedRead(u(5000), undefined, false, false)).toBeUndefined();
    expect(uncachedRead(u(7000), 5000, true, true)).toBe(2000);
    expect(uncachedRead(u(7000), 5000, false, true)).toBeUndefined();
  });

  test("a failing window read keeps the default; the estimator sees each real count", async () => {
    const observe = vi.fn();
    const faux = new FauxProvider([text("done")]);
    const { done } = run(faux, {
      window: async () => {
        throw new Error("down");
      },
      estimator: { ...chars, observe },
    });
    expect((await done).endedBy).toBe("model");
    expect(observe).toHaveBeenCalledWith(expect.any(Number), 0);
  });
});

describe("fitRequest clearing keeps the cached prefix long", () => {
  /** A run: the task, then one read call per size, with a result of that many characters. */
  const runOf = (sizes: number[]): ChatMessage[] => {
    const out: ChatMessage[] = [{ role: "user", content: "task" }];
    sizes.forEach((n, i) => {
      out.push({
        role: "assistant",
        content: "",
        toolCalls: [{ id: `c${i}`, name: "read", arguments: { path: `f${i}` } }],
      });
      out.push({ role: "tool", content: "x".repeat(n), toolCallId: `c${i}` });
    });
    return out;
  };
  const fit = (messages: ChatMessage[], limit: number, window = 1_000_000) =>
    fitRequest({
      system: "",
      messages,
      tools: [],
      from: 0,
      cleared: new Map(),
      agentTools: [bigRead],
      estimate: (s, m) => chars.estimate(s, m),
      limit,
      window,
    });
  const firstChanged = (before: ChatMessage[], after: ChatMessage[]) =>
    after.findIndex((m, i) => m.content !== before[i]?.content);

  test("small results are not stubbed by the limit pass, so the re-read starts later", () => {
    // Limit 20,000: results saving under 5% of it (1,000 chars) are left as they are.
    const messages = runOf([300, 300, 9000, 300, 9000, 6000, 6000, 6000]);
    const r = fit(messages, 20_000);
    expect(r.newly).toBeGreaterThan(0);
    expect(firstChanged(messages, r.messages)).toBe(6);
    expect(r.messages[2]?.content).toBe("x".repeat(300));
    expect(r.messages[4]?.content).toBe("x".repeat(300));
  });

  test("a clearing goes down to half the limit (LOW_WATER_SHARE), so clearings are rarer", () => {
    expect(LOW_WATER_SHARE).toBe(0.5);
    const messages = runOf(Array.from({ length: 12 }, () => 3000));
    const r = fit(messages, 30_000);
    const after = chars.estimate("", r.messages);
    expect(after).toBeLessThanOrEqual(15_000);
    expect(after).toBeGreaterThan(12_000);
  });

  test("the window guarantee still clears small results when it must", () => {
    const messages = runOf(Array.from({ length: 40 }, () => 400));
    const r = fit(messages, 100_000, 10_000);
    expect(chars.estimate("", r.messages)).toBeLessThanOrEqual(8_500);
    expect(r.budget.reason).toBe("window");
  });
});
