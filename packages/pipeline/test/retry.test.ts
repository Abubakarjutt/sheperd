import { RewireError } from "@rewire/core";
import {
  type ChatRequest,
  type ChatResponse,
  OllamaTimeoutError,
  type Provider,
} from "@rewire/providers";
import { describe, expect, test, vi } from "vitest";
import { type RetryEvent, retrying, tooSlow, transient } from "../src/index.js";

const ok: ChatResponse = {
  message: { text: "fine", toolCalls: [] },
  stopReason: "end",
  usage: { inputTokens: 1, outputTokens: 1 },
};
const req: ChatRequest = { model: "m", system: "s", messages: [{ role: "user", content: "hi" }] };

function flaky(errors: unknown[]): Provider & { calls: number } {
  const p = {
    calls: 0,
    async chat(r: ChatRequest): Promise<ChatResponse> {
      const e = errors[p.calls++];
      if (e !== undefined) throw e;
      r.onDelta?.("fine");
      return ok;
    },
  };
  return p;
}
const noSleep = async () => {};

describe("transient (#43)", () => {
  test.each([
    ["ollama_request_dropped", "dropped", true],
    ["ollama_timeout", "timed out", true],
    ["ollama_unreachable", "down", true],
    ["provider_error", "anthropic request failed: 529 overloaded_error", true],
    ["provider_error", "openai request failed: Rate limit reached", true],
    ["provider_error", "ollama request failed: model runner has unexpectedly stopped", true],
    ["provider_error", "fetch failed: ECONNRESET", true],
    ["provider_error", "openai request failed: invalid tool schema", false],
    ["provider_bad_request", "503 at the proxy", false],
    ["provider_auth_missing", "no key", false],
    ["context_overflow", "not sent", false],
    ["implementer_failed", "network", false],
  ])("%s: %s → %s", (code, message, want) => {
    expect(transient(new RewireError(code, message))).toBe(want);
  });

  test("anything but a RewireError is not retried", () => {
    expect(transient(new Error("ECONNRESET"))).toBe(false);
  });
});

describe("retrying (#43)", () => {
  test("a transient failure is retried after each pause, then succeeds", async () => {
    const p = flaky([
      new RewireError("ollama_request_dropped", "dropped"),
      new RewireError("ollama_timeout", "slow"),
    ]);
    const events: RetryEvent[] = [];
    const sleep = vi.fn(noSleep);
    const r = await retrying(p, { delays: [5, 7], sleep, onRetry: (e) => events.push(e) }).chat(
      req,
    );
    expect(r).toBe(ok);
    expect(p.calls).toBe(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([5, 7]);
    expect(events).toEqual([
      { attempt: 1, code: "ollama_request_dropped", delayMs: 5 },
      { attempt: 2, code: "ollama_timeout", delayMs: 7 },
    ]);
  });

  test("after the last pause the error is thrown as it was", async () => {
    const last = new RewireError("ollama_timeout", "third");
    const p = flaky([new RewireError("ollama_timeout", "a"), last]);
    await expect(retrying(p, { delays: [1], sleep: noSleep }).chat(req)).rejects.toBe(last);
    expect(p.calls).toBe(2);
  });

  test("a timeout before any output is retried once, not on the whole schedule", async () => {
    const first = () => new OllamaTimeoutError("first", "no output within 900s", "h");
    const p = flaky([first(), first(), first(), first()]);
    const events: RetryEvent[] = [];
    await expect(
      retrying(p, { delays: [1, 1, 1], sleep: noSleep, onRetry: (e) => events.push(e) }).chat(req),
    ).rejects.toMatchObject({ code: "ollama_timeout", kind: "first" });
    expect(p.calls).toBe(2);
    expect(events).toHaveLength(1);
    // A plain ollama_timeout (no kind) counts as one too.
    const plain = flaky([1, 2, 3].map(() => new RewireError("ollama_timeout", "t")));
    await expect(
      retrying(plain, { delays: [1, 1, 1], sleep: noSleep }).chat(req),
    ).rejects.toMatchObject({
      code: "ollama_timeout",
    });
    expect(plain.calls).toBe(2);
  });

  test("a reply that stalled mid-way (idle) keeps the full retry schedule", async () => {
    const idle = () => new OllamaTimeoutError("idle", "no output for 120s", "h");
    const p = flaky([idle(), idle(), idle()]);
    const r = await retrying(p, { delays: [1, 1, 1], sleep: noSleep }).chat(req);
    expect(r).toBe(ok);
    expect(p.calls).toBe(4);
    expect(tooSlow(idle())).toBe(false);
    expect(tooSlow(new OllamaTimeoutError("first", "m", "h"))).toBe(true);
    expect(tooSlow(new RewireError("ollama_request_dropped", "d"))).toBe(false);
  });

  test("a non-transient failure is thrown at once", async () => {
    const e = new RewireError("provider_auth_missing", "no key");
    const p = flaky([e]);
    await expect(retrying(p, { delays: [1, 1], sleep: noSleep }).chat(req)).rejects.toBe(e);
    expect(p.calls).toBe(1);
  });

  test("an aborted request is not retried", async () => {
    const ac = new AbortController();
    ac.abort();
    const p = flaky([new RewireError("ollama_timeout", "x")]);
    await expect(
      retrying(p, { delays: [1], sleep: noSleep }).chat({ ...req, signal: ac.signal }),
    ).rejects.toMatchObject({ code: "ollama_timeout" });
    expect(p.calls).toBe(1);
  });

  test("a stream that already showed text is not retried", async () => {
    const e = new RewireError("ollama_timeout", "stalled");
    const p: Provider = {
      async chat(r) {
        r.onDelta?.("partial");
        throw e;
      },
    };
    await expect(
      retrying(p, { delays: [1], sleep: noSleep }).chat({ ...req, onDelta: () => {} }),
    ).rejects.toBe(e);
  });
});
