import { expect, test } from "vitest";
import { add } from "@/lib/math";

test("adds through the @/ alias", () => {
  expect(add(1, 2)).toBe(3);
});

test("the project's setup file ran", () => {
  expect((globalThis as { __fixtureSetup?: string }).__fixtureSetup).toBe("ran");
});
