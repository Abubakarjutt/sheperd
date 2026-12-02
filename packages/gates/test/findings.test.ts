import { describe, expect, test } from "vitest";
import { diagKey, newEntries, parseLint, parseTsc } from "../src/findings.js";
import { nextLintArgs } from "../src/gates/lint.js";
import { noInstall, PNPM_NO_INSTALL, PNPM_NO_INSTALL_ENV } from "../src/gates/shared.js";

const ROOT = "/work/tree";

describe("parseTsc", () => {
  test("reads file(line,col) diagnostics, relative to the worktree", () => {
    const d = parseTsc(
      [
        "src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.",
        `${ROOT}/src/b.ts(1,1): error TS2307: Cannot find module '@/lib/x' or its corresponding type declarations.`,
        "error TS18003: No inputs were found in config file 'tsconfig.json'.",
      ].join("\n"),
      [ROOT],
    );
    expect(d.map((x) => [x.file, x.line, x.rule])).toEqual([
      ["src/a.ts", 3, "TS2322"],
      ["src/b.ts", 1, "TS2307"],
      ["(config)", undefined, "TS18003"],
    ]);
  });
});

describe("parseLint", () => {
  test("eslint stylish output with absolute file headers", () => {
    const out = `
${ROOT}/src/a.ts
  3:7   error    'x' is assigned a value but never used  @typescript-eslint/no-unused-vars
  9:1   warning  Unexpected console statement            no-console

✖ 2 problems (1 error, 1 warning)
`;
    const { diagnostics, other } = parseLint(out, [ROOT]);
    expect(diagnostics.map((d) => [d.file, d.line, d.rule, d.severity])).toEqual([
      ["src/a.ts", 3, "@typescript-eslint/no-unused-vars", "error"],
      ["src/a.ts", 9, "no-console", "warning"],
    ]);
    expect(other).toEqual(["✖ N problems (N error, N warning)"]);
  });

  test("next lint output", () => {
    const out = `
./app/page.tsx
12:7  Error: 'unused' is defined but never used.  @typescript-eslint/no-unused-vars

info  - Need to disable some ESLint rules? Learn more here: https://nextjs.org/docs
`;
    const { diagnostics } = parseLint(out, [ROOT]);
    expect(diagnostics).toEqual([
      {
        file: "app/page.tsx",
        line: 12,
        col: 7,
        severity: "error",
        message: "'unused' is defined but never used.",
        rule: "@typescript-eslint/no-unused-vars",
      },
    ]);
  });

  test("biome output", () => {
    const out = `src/a.ts:3:7 lint/style/useConst  FIXABLE  ━━━━━━━━━━━━━━━━━━━━━

  × This let declares a variable that is only assigned once.

  > 3 │ let a = 1;
      │ ^^^

Checked 4 files in 3ms. No fixes applied.
Found 1 error.`;
    const { diagnostics } = parseLint(out, [ROOT]);
    expect(diagnostics.map((d) => [d.file, d.line, d.rule, d.message])).toEqual([
      [
        "src/a.ts",
        3,
        "lint/style/useConst",
        "This let declares a variable that is only assigned once.",
      ],
    ]);
  });

  test("unix format and worktree paths in unparsed lines", () => {
    const { diagnostics, other } = parseLint(
      `src/x.ts:4:2: Missing semicolon. [Error/semi]\n> lint ${ROOT}\n`,
      [ROOT],
    );
    expect(diagnostics[0]).toMatchObject({ file: "src/x.ts", line: 4, rule: "Error/semi" });
    expect(other).toEqual(["> lint <root>"]);
  });
});

test("next lint gets --no-cache (its .next/cache is read-only to the gates)", () => {
  expect(nextLintArgs("npm", "next lint")).toEqual(["--", "--no-cache"]);
  expect(nextLintArgs("pnpm", "next lint --dir src")).toEqual(["--no-cache"]);
  expect(nextLintArgs("pnpm", "eslint .")).toEqual([]);
  expect(nextLintArgs("pnpm", "next lint && tsc")).toEqual([]);
});

test("noInstall reaches pnpm behind an env wrapper (the tests gate sets TMPDIR and CI)", () => {
  expect(noInstall(["/usr/bin/env", "CI=1", "pnpm", "exec", "vitest"])).toEqual([
    "/usr/bin/env",
    "CI=1",
    PNPM_NO_INSTALL_ENV,
    "pnpm",
    PNPM_NO_INSTALL,
    "exec",
    "vitest",
  ]);
  expect(noInstall(["/usr/bin/env", "CI=1", "npm", "exec"])).toEqual([
    "/usr/bin/env",
    "CI=1",
    "npm",
    "exec",
  ]);
});

test("newEntries is a multiset difference that ignores positions", () => {
  const before = [{ file: "a.ts", line: 1, rule: "r", message: "m" }].map(diagKey);
  const now = [
    { file: "a.ts", line: 5, rule: "r", message: "m" },
    { file: "a.ts", line: 6, rule: "r", message: "m" },
  ];
  expect(newEntries(now, before, diagKey)).toEqual([now[1]]);
});
