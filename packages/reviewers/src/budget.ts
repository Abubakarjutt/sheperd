import { USABLE_WINDOW_SHARE } from "@rewire/providers";

/**
 * Characters per token assumed when sizing a prompt to a window. Deliberately low (code and JSON
 * tokenize densely), so a prompt sized with it fits the window instead of being cut by the server.
 */
export const CHARS_PER_TOKEN = 3;

/**
 * Characters of prompt (system plus user) a request may carry for a model whose window is
 * `windowTokens`: the usable share of the window, less room for the reply (at most a quarter of
 * the window), at CHARS_PER_TOKEN. Without a window, `cap`. Never more than `cap`.
 */
export function promptCharBudget(
  windowTokens: number | undefined,
  replyTokens: number,
  cap: number,
): number {
  if (windowTokens === undefined || !Number.isFinite(windowTokens) || windowTokens <= 0) return cap;
  const reply = Math.min(replyTokens, Math.floor(windowTokens / 4));
  const tokens = Math.max(0, Math.floor(USABLE_WINDOW_SHARE * windowTokens) - reply);
  return Math.min(cap, tokens * CHARS_PER_TOKEN);
}

/** `~N tokens`, for an omission or skip reason. */
export const approxTokens = (chars: number): string =>
  `~${Math.ceil(chars / CHARS_PER_TOKEN)} tokens`;
