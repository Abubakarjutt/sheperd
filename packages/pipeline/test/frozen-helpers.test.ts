import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_POLICY } from "@rewire/policy";
import { afterEach, expect, test } from "vitest";
import { frozenHelpers, hashFiles, verifyFrozen } from "../src/index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "rewire-helpers-"));
  dirs.push(root);
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  return root;
}

const TEST = [
  'import { sum } from "../src/sum.js";',
  'import { check } from "../src/test-utils.js";',
  'import data from "../src/__fixtures__/data";',
  'test("AC-1: x", () => check(sum(1, 2)));',
].join("\n");

test("test-support modules a frozen test imports are frozen; the code under test is not", () => {
  const root = repo({
    "tests/a.test.ts": TEST,
    "src/sum.ts": "export const sum = (a: number, b: number) => a + b;",
    "src/test-utils.ts": 'import { deep } from "./testing/deep";\nexport const check = deep;',
    "src/testing/deep.ts": "export const deep = (x: unknown) => expect(x).toBe(3);",
    "src/__fixtures__/data.ts": "export default [1, 2];",
  });
  expect(frozenHelpers(root, ["tests/a.test.ts"], DEFAULT_POLICY.testGlobs)).toEqual([
    "src/__fixtures__/data.ts",
    "src/test-utils.ts",
    "src/testing/deep.ts",
  ]);
});

test("an edited frozen helper fails the frozen-tests integrity check", async () => {
  const root = repo({
    "tests/a.test.ts": TEST,
    "src/test-utils.ts": "export const check = (x: unknown) => expect(x).toBe(3);",
  });
  const manifest = {
    files: await hashFiles(root, ["tests/a.test.ts"]),
    criteriaToTests: {},
    helpers: await hashFiles(root, ["src/test-utils.ts"]),
  };
  expect((await verifyFrozen(root, manifest)).ok).toBe(true);
  writeFileSync(join(root, "src/test-utils.ts"), "export const check = () => {};");
  expect((await verifyFrozen(root, manifest)).mismatches).toEqual([
    { path: "src/test-utils.ts", reason: "modified" },
  ]);
});
