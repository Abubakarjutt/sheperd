import { expect, test } from "vitest";

// A failure that already exists at the base commit (the baseline must excuse it).
test("legacy behaviour nobody fixed", () => {
  expect(1 + 1).toBe(3);
});
