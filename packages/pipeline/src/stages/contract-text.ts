import type { Contract } from "@rewire/core";

/**
 * The contract's assumptions (its deviations from the task text) as prompt lines, or "" when it
 * has none. Model-written text: callers put it inside the contract's untrusted fence.
 */
export function assumptionsText(c: Contract): string {
  const list = c.assumptions ?? [];
  if (list.length === 0) return "";
  const lines = list.map(
    (a) =>
      `- ${a.what} (why: ${a.why})${a.criteria && a.criteria.length > 0 ? ` [${a.criteria.join(", ")}]` : ""}`,
  );
  return `\nAssumptions (where the contract deviates from or narrows the task):\n${lines.join("\n")}`;
}
