import type { DiffSummary } from "@rewire/reviewers";
import { expect, test } from "vitest";
import { type RelatedIndex, relatedContext } from "../src/review-context.js";

const rec = (
  path: string,
  defs: Array<[string, number]>,
  refs: string[] = [],
  imports: string[] = [],
) => ({
  path,
  defs: defs.map(([name, start]) => ({
    kind: "function",
    name,
    signature: `function ${name}()`,
    start,
  })),
  refs: refs.map((name, i) => ({ name, line: i + 1 })),
  imports: imports.length > 0 ? [{ names: imports }] : [],
});

const diff = (files: Array<[string, number[]]>): DiffSummary =>
  ({
    files: files.map(([path, addedLines]) => ({ path, addedLines, removed: [] })),
    patch: "",
    truncated: false,
    omitted: [],
    forced: [],
  }) as unknown as DiffSummary;

const index = (recs: ReturnType<typeof rec>[], fail = false): RelatedIndex => ({
  refresh: async () => {
    if (fail) throw new Error("index down");
  },
  file: (p) => recs.find((r) => r.path === p),
  files: () => recs,
});

test("#5: a new definition lists same-named existing ones and whether anything uses it", async () => {
  const idx = index([
    rec("src/new.ts", [
      ["format_bytes", 3],
      ["helperUsed", 9],
      ["old", 20],
    ]),
    rec("src/size.ts", [["formatBytes", 12]]),
    rec("src/main.ts", [], ["helperUsed"]),
  ]);
  const text = await relatedContext(idx, diff([["src/new.ts", [3, 9]]]));
  expect(text).toContain("new function `format_bytes` at src/new.ts:3");
  expect(text).toMatch(/format_bytes.*no caller.*same-named definitions: src\/size.ts:12/);
  expect(text).toMatch(/helperUsed.*1 use\(s\)/);
  expect(text).not.toContain("`old`"); // its name line was not added
});

test("#5: an index that fails gives no context, never an error", async () => {
  expect(await relatedContext(index([], true), diff([["a.ts", [1]]]))).toBe("");
});
