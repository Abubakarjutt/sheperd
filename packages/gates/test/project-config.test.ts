import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Contract } from "@rewire/core";
import { detectTsPack } from "@rewire/pack-typescript";
import { DEFAULT_POLICY } from "@rewire/policy";
import { profileFor, SandboxClient } from "@rewire/sandbox";
import { afterAll, describe, expect, test } from "vitest";
import {
  buildJestConfig,
  JEST_KEEP,
  jestHarnessSource,
  tsconfigAliases,
  vitestHasRequireAssertions,
  vitestUpdateMode,
} from "../src/gates/harness.js";
import { type GateContext, hashFiles, testsGate, tscGate } from "../src/index.js";

// A Trivio-like project (Next.js layout): vitest with a project config whose include leaves out
// Playwright e2e/ and live-model tests/ai, a setup file, an `@/` alias only in tsconfig paths,
// an incremental tsconfig, and a test that already fails at the base commit.
const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(here, "fixtures", "ts-vitest-app");
const WORKSPACE_MODULES = resolve(here, "../../../node_modules");

const dirs: string[] = [];
const tmp = (): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "rewire-project-config-")));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
  });
const write = (root: string, rel: string, text: string) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};

const CONTRACT: Contract = {
  id: "c1",
  title: "t",
  criteria: [{ id: "AC-1", kind: "change", statement: "adds" }],
  nonGoals: [],
  affectedAreas: [],
  openQuestions: [],
};

const FROZEN = `import { expect, test } from "vitest";
import { add } from "@/lib/math";
test("AC-1: adds again", () => { expect(add(2, 2)).toBe(4); });
`;

async function makeRepo(): Promise<{ root: string; ctx: GateContext }> {
  const root = tmp();
  cpSync(FIXTURE, root, { recursive: true });
  symlinkSync(WORKSPACE_MODULES, join(root, "node_modules"));
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  const scratch = tmp();
  const client = new SandboxClient(profileFor("verify", root, DEFAULT_POLICY, scratch));
  // The frozen test sits outside the project's include: frozen tests always run.
  write(root, "test/feature.test.ts", FROZEN);
  const manifest = {
    files: await hashFiles(root, ["test/feature.test.ts"]),
    criteriaToTests: { "AC-1": ["AC-1: adds again"] },
  };
  const ctx: GateContext = {
    worktree: root,
    baseRef: "HEAD",
    client,
    pack: await detectTsPack(root),
    policy: { ...DEFAULT_POLICY, gateTimeoutMs: 120_000 },
    scratch,
    runId: "r",
    stage: "verify",
    contract: CONTRACT,
    manifest,
  };
  return { root, ctx };
}

type Details = {
  failingTests?: Array<{ file: string; test: string }>;
  totalTests?: number;
  preexistingFailures?: string[];
};

describe("tests gate with the project's runner config", () => {
  test("loads aliases and setup files, scopes base tests by the project's include", {
    timeout: 120_000,
  }, async () => {
    const { ctx } = await makeRepo();
    const r = await testsGate.run(ctx);
    const d = r.details as Details;

    // Only the pre-existing legacy failure fails: math (alias + setup) and the frozen test pass,
    // e2e/ and tests/ai never ran.
    expect(d.failingTests).toEqual([
      expect.objectContaining({
        file: "tests/unit/legacy.test.ts",
        test: "legacy behaviour nobody fixed",
      }),
    ]);
    expect(d.totalTests).toBe(4);
    expect(r.status).toBe("fail");
  });

  test("a baseline excuses failures that already exist at the base commit", {
    timeout: 180_000,
  }, async () => {
    const { root, ctx } = await makeRepo();
    // The baseline is computed on the base commit (a clean checkout in the pipeline).
    const baseRoot = tmp();
    git(root, "worktree", "add", "-q", "--detach", baseRoot, "HEAD");
    symlinkSync(WORKSPACE_MODULES, join(baseRoot, "node_modules"));
    const baseScratch = tmp();
    const base = await testsGate.baseline?.({
      ...ctx,
      worktree: baseRoot,
      client: new SandboxClient(profileFor("verify", baseRoot, DEFAULT_POLICY, baseScratch)),
      scratch: baseScratch,
      pack: await detectTsPack(baseRoot),
    });
    expect(base?.keys).toEqual(["tests/unit/legacy.test.ts::legacy behaviour nobody fixed"]);
    const baseline = { tests: base as NonNullable<typeof base> };
    const r = await testsGate.run({ ...ctx, baseline });
    expect(r.summary).toContain("1 failure(s) pre-existing");
    expect(r.status).toBe("pass");
    // A new failure in a base test is still a failure.
    write(
      root,
      "lib/math.ts",
      "export function add(a: number, b: number): number { return a - b; }\n",
    );
    const broken = await testsGate.run({ ...ctx, baseline });
    expect(broken.status).toBe("fail");
    expect((broken.details as Details).failingTests?.map((t) => t.test).sort()).toEqual([
      "AC-1: adds again",
      "adds through the @/ alias",
    ]);
  });

  test("policy testGateExclude leaves out base tests, never frozen ones", {
    timeout: 120_000,
  }, async () => {
    const { ctx } = await makeRepo();
    const policy = { ...ctx.policy, testGateExclude: ["tests/unit/legacy.test.ts", "test/**"] };
    const r = await testsGate.run({ ...ctx, policy });
    expect(r.summary).toContain("3 test(s) passed");
    expect(r.status).toBe("pass");
    expect(r.summary).toContain("3 test(s) passed");
  });

  test("a setup file changed since the base commit fails closed", {
    timeout: 120_000,
  }, async () => {
    const { root, ctx } = await makeRepo();
    write(
      root,
      "tests/setup.ts",
      "(globalThis as { __fixtureSetup?: string }).__fixtureSetup = 'ran';\n// x\n",
    );
    const r = await testsGate.run(ctx);
    expect(r.status).not.toBe("pass");
    expect(JSON.stringify(r)).toContain("differs from the base commit");
  });
});

test("tsc passes on the incremental, paths-aliased project", async () => {
  const { ctx } = await makeRepo();
  const r = await tscGate.run(ctx);
  expect(r.summary).toBe("tsc clean");
});

describe("harness helpers", () => {
  test("vitest < 5 gets update=false (it reads --update=none as a file filter)", () => {
    expect(vitestUpdateMode({ major: 3 })).toBe(false);
    expect(vitestUpdateMode({ major: 4 })).toBe(false);
    expect(vitestUpdateMode({ major: 5 })).toBe("none");
  });
  test("expect.requireAssertions exists from vitest 3.2", () => {
    expect(vitestHasRequireAssertions({ major: 3, minor: 1 })).toBe(false);
    expect(vitestHasRequireAssertions({ major: 3, minor: 2 })).toBe(true);
    expect(vitestHasRequireAssertions({ major: 4, minor: 0 })).toBe(true);
  });
  test("a jest.config file keeps the project's transform and scopes base tests by its testMatch", async () => {
    const d = tmp();
    write(
      d,
      "jest.config.cjs",
      "module.exports = { preset: 'ts-jest', testEnvironment: 'jsdom', testMatch: ['**/unit/**/*.test.ts'], setupFilesAfterEnv: ['<rootDir>/setup.ts'], reporters: ['evil'], collectCoverage: true };\n",
    );
    const p = {
      root: d,
      always: ["<rootDir>/test/frozen.test.ts"],
      scoped: ["unit/a.test.ts", "e2e/b.test.ts"],
      changed: [],
      aliases: [{ find: "^@/(.*)$", replacement: `${d}/$1` }],
      requireAssertions: true,
      cacheDir: join(d, "cache"),
      scopeOut: join(d, "scope.json"),
      roots: ["<rootDir>/test"],
      harnessSetup: ["/h/setup.cjs"],
      keep: JEST_KEEP,
      projectConfig: join(d, "jest.config.cjs"),
    };
    write(d, "h/jest.harness.config.mjs", jestHarnessSource(p));
    const cfg = await (await import(join(d, "h/jest.harness.config.mjs"))).default();
    expect(cfg).toEqual({
      preset: "ts-jest",
      testEnvironment: "jsdom",
      setupFilesAfterEnv: ["<rootDir>/setup.ts", "/h/setup.cjs"],
      moduleNameMapper: { "^@/(.*)$": `${d}/$1` },
      rootDir: d,
      testMatch: ["<rootDir>/test/frozen.test.ts", "<rootDir>/unit/a.test.ts"],
      roots: ["<rootDir>/test", "<rootDir>/unit"],
      cacheDirectory: join(d, "cache"),
    });
    // A changed setup file is refused.
    expect(() =>
      buildJestConfig({ ...p, changed: ["setup.ts"] }, { setupFiles: ["./setup"] }),
    ).toThrow(/differs from the base commit/);
  });

  test("tsconfig paths become aliases", () => {
    const a = tsconfigAliases(
      '{ // c\n "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["./*"], "~lib/*": ["src/lib/*"], "cfg": ["./config.ts"], } } }',
      "/r",
    );
    expect(a).toEqual([
      { find: "^@/(.*)$", replacement: "/r/$1" },
      { find: "^~lib/(.*)$", replacement: "/r/src/lib/$1" },
      { find: "^cfg$", replacement: "/r/config.ts" },
    ]);
  });
});
