import type { ContextBudget } from "@rewire/loop";
import { type ModelRef, refreshContextWindow, TokenEstimator } from "@rewire/providers";

/**
 * The context budget of one agent stage (design decision #42): the model's window as the server
 * reports it now (Ollama's loaded context once the model is loaded, else the model's or the
 * table's), and an estimator that learns from each call's real token count.
 */
export function stageContext(ref: ModelRef, replyTimeoutMs?: number): ContextBudget {
  return {
    window: async () => (await refreshContextWindow(ref)).window,
    estimator: new TokenEstimator(),
    // Only Ollama has a reply timeout that bounds reading the prompt (#46).
    ...(ref.provider === "ollama" && replyTimeoutMs !== undefined ? { replyTimeoutMs } : {}),
  };
}
