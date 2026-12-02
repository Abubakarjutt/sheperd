import { RewireError } from "@rewire/core";
import {
  type ChatRequest,
  type ChatResponse,
  OllamaTimeoutError,
  type Provider,
} from "@rewire/providers";

/**
 * Retrying a run's model calls (design decision #43). A run is long and unattended, so one model
 * hiccup (a dropped Ollama request, a timeout while the model reloads, a rate limit, a 5xx, a
 * crashed model runner) must not throw away the work: the same request is sent again after a
 * pause. Only failures of the transport or the server are retried, never an answer: a bad reply
 * goes to the stage, which handles it as before, and the gates and review still judge the result.
 */

/** Pauses before each retry; the length is the number of retries. */
export const RETRY_DELAYS_MS: readonly number[] = [10_000, 30_000, 60_000];

/** Codes that never succeed by asking again: configuration, a refusal, a request too big. */
const NEVER = new Set([
  "provider_auth_missing",
  "provider_bad_request",
  "provider_aborted",
  "provider_stream_callback_failed",
  "provider_unknown",
  "model_ref_invalid",
  "model_unfit",
  "ollama_host_invalid",
  "ollama_too_old",
  "ollama_timeout_invalid",
  "context_overflow",
]);

/** A generic provider error is retried only when its message looks like a passing failure. */
const TRANSIENT_MESSAGE =
  /\b(429|500|502|503|504|529)\b|rate.?limit|overloaded|too many requests|temporarily|unavailable|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|socket hang up|fetch failed|network|terminated|unexpectedly stopped|runner process|out of memory|insufficient memory/i;

/** Whether `e` is a failure the same request may get past by being sent again. */
export function transient(e: unknown): boolean {
  if (!(e instanceof RewireError)) return false;
  if (NEVER.has(e.code)) return false;
  switch (e.code) {
    case "ollama_request_dropped":
    case "ollama_timeout":
    case "ollama_unreachable":
      return true;
    case "provider_error":
    case "provider_bad_response":
      return TRANSIENT_MESSAGE.test(e.message);
    default:
      return false;
  }
}

/**
 * Retries of a request that timed out before any output (Ollama's first-chunk timeout, or a
 * total one): sending the identical prompt again costs another whole reply timeout and mostly
 * fails the same way (the model reads it too slowly), so it gets one retry (a model that was
 * still loading), not three. A reply that stalled after it started (`idle`) keeps the full
 * schedule: that is a passing hiccup.
 */
export const MAX_SLOW_RETRIES = 1;

/** Whether `e` is a timeout before any output (see `MAX_SLOW_RETRIES`). */
export function tooSlow(e: unknown): boolean {
  if (!(e instanceof RewireError) || e.code !== "ollama_timeout") return false;
  return !(e instanceof OllamaTimeoutError && e.kind === "idle");
}

export type RetryEvent = { attempt: number; code: string; delayMs: number };

export type RetryOptions = {
  delays?: readonly number[];
  /** Called before each pause; a throw is ignored. */
  onRetry?: (r: RetryEvent) => void;
  /** Test seam. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done(): void {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * `provider` with transient failures retried after the pauses in `delays`. A streamed request
 * (`onDelta`) is not retried once it has streamed text, since the caller has already shown it.
 * An abort ends the pause at once and the last error is thrown.
 */
export function retrying(provider: Provider, o: RetryOptions = {}): Provider {
  const delays = o.delays ?? RETRY_DELAYS_MS;
  const sleep = o.sleep ?? pause;
  return {
    async chat(req: ChatRequest): Promise<ChatResponse> {
      let streamed = false;
      const sent: ChatRequest = req.onDelta
        ? {
            ...req,
            onDelta: (d) => {
              streamed = true;
              req.onDelta?.(d);
            },
          }
        : req;
      let slowRetries = 0;
      for (let attempt = 0; ; attempt++) {
        try {
          return await provider.chat(sent);
        } catch (e) {
          const delay = delays[attempt];
          if (delay === undefined || streamed || req.signal?.aborted || !transient(e)) throw e;
          if (tooSlow(e) && slowRetries++ >= MAX_SLOW_RETRIES) throw e;
          try {
            o.onRetry?.({ attempt: attempt + 1, code: (e as RewireError).code, delayMs: delay });
          } catch {
            // an observer must not break the call
          }
          await sleep(delay, req.signal);
          if (req.signal?.aborted) throw e;
        }
      }
    },
  };
}
