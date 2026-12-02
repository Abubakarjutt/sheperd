import { expect, test } from "vitest";

// Needs a live model: outside the project's include, so it never runs in the gate.
test("talks to the real model", () => {
  expect((globalThis as { liveModel?: string }).liveModel).toBeDefined();
});
