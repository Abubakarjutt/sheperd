import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { detectTsPack } from "@rewire/pack-typescript";
import { DEFAULT_POLICY } from "@rewire/policy";
import { profileFor, SandboxClient } from "@rewire/sandbox";
import { afterAll, describe, expect, test } from "vitest";
import { addedLines, findSuppressions, suppressionsGate } from "../src/index.js";
import type { GateContext } from "../src/types.js";

const here = dirname(fileURLToPath(import.meta.url));
const dirs: string[] = [];
const tmp = (): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "rewire-suppress-")));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd });
const write = (root: string, rel: string, text: string) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};

describe("helpers", () => {
  test("addedLines reads new-file line numbers from -U0 hunks", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -3,0 +4,2 @@ x",
      "+// @ts-ignore",
      "+const y = 1;",
      "@@ -10 +12 @@",
      "-old",
      "+new as any",
    ].join("\n");
    expect(addedLines(diff).get("src/a.ts")).toEqual([
      { line: 4, text: "// @ts-ignore" },
      { line: 5, text: "const y = 1;" },
      { line: 12, text: "new as any" },
    ]);
  });
  test("each directive is caught; prettier-ignore is not", () => {
    const lines = [
      "// @ts-nocheck",
      "// @ts-expect-error no types",
      "/* eslint-disable no-console */",
      "x(); // eslint-disable-line",
      "// biome-ignore lint/suspicious/noExplicitAny: legacy",
      "const a = b as unknown as C;",
      "// prettier-ignore",
      "const anyway = 1; // has any in a word",
    ].map((text, i) => ({ line: i + 1, text }));
    expect(findSuppressions("f.ts", lines).map((h) => [h.line, h.directive])).toEqual([
      [1, "ts-nocheck"],
      [2, "ts-expect-error"],
      [3, "eslint-disable"],
      [4, "eslint-disable"],
      [5, "biome-ignore"],
      [6, "as-unknown-as"],
    ]);
  });
});

test("the gate fails on directives in added lines only, with file:line details", async () => {
  const root = tmp();
  cpSync(join(here, "fixtures", "ts-basic"), root, { recursive: true });
  write(root, "src/old.ts", "// @ts-ignore\nexport const o = 1 as any;\n");
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  const scratch = tmp();
  const ctx: GateContext = {
    worktree: root,
    baseRef: "HEAD",
    client: new SandboxClient(profileFor("verify", root, DEFAULT_POLICY, scratch)),
    pack: await detectTsPack(root),
    policy: DEFAULT_POLICY,
    scratch,
    runId: "r",
    stage: "verify",
  };
  // Pre-existing directives (and an unrelated edit next to them) pass.
  write(root, "src/old.ts", "// @ts-ignore\nexport const o = 1 as any;\nexport const p = 2;\n");
  expect((await suppressionsGate.run(ctx)).status).toBe("pass");
  write(root, "src/math.ts", "// @ts-nocheck\nexport const add = (a: number) => a as any;\n");
  write(root, "src/new.ts", "export const n = 1;\n// eslint-disable-next-line\n");
  const r = await suppressionsGate.run(ctx);
  expect(r.status).toBe("fail");
  expect(r.summary).toContain("src/math.ts:1 ts-nocheck");
  const hits = (r.details as { suppressions: Array<{ file: string; line: number }> }).suppressions;
  expect(hits.map((h) => `${h.file}:${h.line}`)).toEqual([
    "src/math.ts:1",
    "src/math.ts:2",
    "src/new.ts:2",
  ]);
});
