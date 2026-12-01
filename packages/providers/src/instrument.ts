import { logEvent } from "@rewire/core";
import type { ChatRequest, ChatResponse, Provider } from "./types.js";

/**
 * A provider that logs every call (design decision #55): `model_call` with the model, how long
 * it took (and, streamed, how long until the first output: the prompt-reading time), the token
 * counts, why it stopped, and the error code when it failed. Sizes only, never content. The
 * request and response pass through unchanged.
 */
export function instrumentProvider(
  inner: Provider,
  ref: { provider: string; model: string },
): Provider {
  return {
    async chat(req: ChatRequest): Promise<ChatResponse> {
      const started = Date.now();
      let firstChunkMs: number | undefined;
      const msgs = Array.isArray(req.messages) ? req.messages : [];
      const promptChars =
        (req.system ?? "").length +
        msgs.reduce((n, m) => n + (typeof m?.content === "string" ? m.content.length : 0), 0);
      const base = {
        provider: ref.provider,
        model: ref.model,
        messages: msgs.length,
        promptChars,
        tools: req.tools?.length ?? 0,
        maxTokens: req.maxTokens,
        streamed: req.onDelta !== undefined,
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      };
      const onFirstChunk = req.onFirstChunk;
      const wrapped: ChatRequest =
        req.onDelta === undefined
          ? req
          : {
              ...req,
              onFirstChunk: () => {
                firstChunkMs = Date.now() - started;
                onFirstChunk?.();
              },
            };
      try {
        const res = await inner.chat(wrapped);
        logEvent("model_call", {
          ...base,
          ok: true,
          ms: Date.now() - started,
          ...(firstChunkMs !== undefined ? { firstChunkMs } : {}),
          inputTokens: res.usage.inputTokens,
          outputTokens: res.usage.outputTokens,
          stopReason: res.stopReason,
          toolCalls: res.message.toolCalls.length,
          replyChars: res.message.text.length,
        });
        return res;
      } catch (e) {
        logEvent("model_call", {
          ...base,
          ok: false,
          ms: Date.now() - started,
          ...(firstChunkMs !== undefined ? { firstChunkMs } : {}),
          aborted: req.signal?.aborted === true,
          error: e,
        });
        throw e;
      }
    },
  };
}
