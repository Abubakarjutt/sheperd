import {
  clearToFit as baseClearToFit,
  clearedStub as baseStub,
  type ClearOptions,
} from "@rewire/loop";
import type { ChatMessage } from "@rewire/providers";

// The clearing itself lives in @rewire/loop, shared with the pipeline's agent stages (#42).
export { clearedLabel, IN_TURN_KEEP, LOW_WATER_SHARE, PREFILL_KEEP } from "@rewire/loop";

/** A call whose prompt would take more than this share of the reply timeout to read is trimmed. */
export const PREFILL_GUARD_SHARE = 0.8;

/** The chat's stub: it also points at `recall`, which finds the full result after the turn. */
export function clearedStub(label: string, chars: number): string {
  return baseStub(label, chars, true);
}

/** `clearToFit` with the chat's stubs (see @rewire/loop). */
export function clearToFit(
  messages: readonly ChatMessage[],
  o: Omit<ClearOptions, "recall">,
): { messages: ChatMessage[]; estimate: number; newly: number } {
  return baseClearToFit(messages, { ...o, recall: true });
}
