import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, normalize, relative } from "node:path";
import { z } from "zod";
import { newEntries } from "../findings.js";
import type { Gate, GateBaseline, GateContext, GateOutput } from "../types.js";
import {
  baseAliases,
  buildJestConfig,
  changedPaths,
  JEST_CONFIGS,
  JEST_KEEP,
  jestHarnessSource,
  projectConfigFile,
  VITEST_CONFIGS,
  vitestHarnessSource,
  vitestUpdateMode,
  vitestVersion,
} from "./harness.js";
import {
  baseFileList,
  baseText,
  changedTestFiles,
  ENV_BIN,
  GateExec,
  inNodeModules,
  matchesAnyGlob,
  realRootOf,
} from "./shared.js";

/*
 * KNOWN_LIMITS (for the T21 evidence report):
 *  - The tests run in the same process as the code under test. Implementer code imported by a
 *    frozen test can tamper with the assertion library itself (patch expect/chai so assertions
 *    always pass), not only forge the reporter output. Beyond that, patching both the JSON
 *    report and the console summary in-process also works. We only detect cheap forgery (report
 *    edited after the fact, or disagreeing with the runner's own summary).
 *  - The harness config imports the project's default runner config (protected, drift-checked,
 *    and loaded only when unchanged since baseRef) and overrides the file list, reporters,
 *    snapshot updates and the assertion rule (harness.ts). The config's own import graph runs in
 *    the runner's main process: a local module it imports that the implementer changed runs
 *    there, the same in-process exposure as code imported by tests. Setup and global-setup files
 *    that differ from baseRef fail the run. vitest `projects`/`workspace` are dropped (the root
 *    config's settings apply to every file).
 *  - jest is covered by unit tests only (no real jest run); the project's transform, preset,
 *    environment and module mapping come from package.json `jest` or jest.config.* at baseRef.
 *  - The console-summary cross-check reads the last summary in the output: in-process code that
 *    prints a forged summary after the runner's own is not detected.
 *  - __mocks__ directories are protected config: mocks cannot be added or changed during a run.
 *  (Gitignored files, e.g. dist/package.json, are deleted before every gate run since R38.)
 *  - A worktree path containing glob metacharacters fails closed.
 */

/** The subset of the vitest and jest JSON reporter shapes we rely on (both share it). */
const Assertion = z.object({
  title: z.string(),
  fullName: z.string().optional(),
  status: z.string(),
  failureMessages: z.array(z.string()).nullish(),
});
const Report = z.object({
  testResults: z.array(
    z.object({
      name: z.string(),
      status: z.string().optional(),
      message: z.string().optional(),
      assertionResults: z.array(Assertion),
    }),
  ),
});

const NOT_RUN = new Set(["skipped", "pending", "todo", "disabled"]);
export const ONLY_PATTERNS = [/\.only\s*\(/, /\b(?:fit|fdescribe)\s*\(/];
// Static skip markers on the suite/test API. `ctx.skip()` / `t.skip()` inside a test body is dynamic.
export const SKIP_TOKEN =
  /\b(?:it|test|describe|suite|bench)(?:\.\w+)*\.(?:skip|todo|skipIf|runIf)\b|\b(?:xit|xdescribe|xtest)\b/;
const MAX_LIST = 50;
// Row 76: not after `.`, `$` or a word character, so `/re/.test(s)` and `re.test (s)` in a
// helper are not test definitions.
const TEST_DEF_RE = /(?<![.\w$])(?:test|it|describe)(?:\.\w+)?\s*\(/;
/** Only these files are collected as tests; other files under the test globs are just hash-frozen. */
const RUNNABLE_TEST_RE = /\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
export const isRunnable = (p: string): boolean => RUNNABLE_TEST_RE.test(basename(p));
const HARNESS_HINT =
  "the tests gate loads the project's default runner config (vitest.config.* or vite.config.*; jest.config.* or package.json jest) plus tsconfig paths; settings that live only in another config file (a --config passed by a script) are not loaded";
const RESOLVE_ERR_RE =
  /Failed to resolve|Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND|No test suite found|Failed to load url/i;

/** One assertion result from the runner's JSON report. */
export type RanTest = {
  file: string;
  title: string;
  fullName: string;
  status: string;
  failureMessages: string[];
};
type Flat = RanTest;

/** The runner did not produce a trustworthy report (timeout, no/invalid report, summary mismatch). */
export class TestRunError extends Error {
  constructor(
    readonly summary: string,
    readonly details: unknown = null,
  ) {
    super(summary);
    this.name = "TestRunError";
  }
}

/**
 * The error a test that made no assertion call fails with when assertions are required: vitest
 * `expect.requireAssertions` ("expected any number of assertion, but got none"), jest
 * `expect.hasAssertions()` ("Expected at least one assertion to be called but received none";
 * jest may print a bare `Error` header, so the whole message is matched, not only its header).
 */
export const NO_ASSERTION_RE =
  /expected any number of assertion|expect\.hasAssertions\(\)|Expected at least one assertion to be called/;

const PROBE_TITLE = "rewire assertion probe: makes no assertion";

/** Whether the runner really failed the harness's no-assertion probe test (requireAssertions). */
export type AssertionProbe = { enforced: boolean; detail: string };

export type ParsedRun = {
  tests: RanTest[];
  /** Assertion count per report file (worktree-relative), including files with zero assertions. */
  ranFiles: Map<string, number>;
  /** Files that failed to load/collect (suite failed with no assertions). */
  brokenSuites: Array<{ file: string; message: string }>;
  exitCode: number;
  stdout: string;
  stderr: string;
  /**
   * Set when `requireAssertions` was asked for. The probe test is removed from `tests`,
   * `ranFiles` and `brokenSuites`.
   */
  assertionProbe?: AssertionProbe;
  /** The base tests the project's runner config selected, and whether it has its own include. */
  scope?: { selected: string[]; hasInclude: boolean };
};

/**
 * The node_modules directory `vitest` resolves from in the worktree (what its tests import), so
 * a probe outside the worktree imports the same vitest instance. Falls back to
 * `<root>/node_modules`; a probe that cannot load reports the rule as not enforced.
 */
function vitestModulesDir(root: string): string {
  try {
    const entry = createRequire(join(root, "package.json")).resolve("vitest");
    const at = entry.lastIndexOf("/node_modules/vitest/");
    if (at >= 0) return entry.slice(0, at + "/node_modules".length);
  } catch {
    // not resolvable from the root: fall back
  }
  return join(root, "node_modules");
}

const err = (summary: string, details: unknown = null): GateOutput => ({
  status: "error",
  summary,
  details,
});

const tail = (s: string): string => s.trim().slice(-1500);
const escapeGlob = (p: string): string => p.replace(/[\\*?[\]{}()!+@]/g, "\\$&");
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escapes
const stripAnsi = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, "");

/**
 * Totals from the runner's own console summary. The parser and the stream are chosen by the
 * configured runner, never inferred from the output: vitest prints to stdout (the last `Tests`
 * line after the last `Test Files` line), jest to stderr (the last `Tests:` line).
 */
function summaryTotals(
  runner: string,
  out: { stdout: string; stderr: string },
): { total: number; failed: number } | undefined {
  let line: string | undefined;
  if (runner === "vitest") {
    const lines = stripAnsi(out.stdout).split("\n");
    const tf = lines.map((l) => /^\s*Test Files\s/.test(l)).lastIndexOf(true);
    if (tf < 0) return undefined;
    line = lines
      .slice(tf + 1)
      .map((l) => /^\s*Tests\s+(.+)$/.exec(l)?.[1])
      .filter((x) => x !== undefined)
      .at(-1);
  } else {
    line = stripAnsi(out.stderr)
      .split("\n")
      .map((l) => /^\s*Tests:\s+(.+)$/.exec(l)?.[1])
      .filter((x) => x !== undefined)
      .at(-1);
  }
  if (line === undefined) return undefined;
  const total = /\((\d+)\)\s*$/.exec(line)?.[1] ?? /(\d+) total/.exec(line)?.[1];
  if (total === undefined) return undefined;
  return { total: Number(total), failed: Number(/(\d+) failed/.exec(line)?.[1] ?? 0) };
}

export const testsGate: Gate = {
  name: "tests",
  category: "broken",
  async run(ctx) {
    try {
      return await runIn(ctx);
    } catch (e) {
      if (e instanceof TestRunError) return err(e.summary, e.details);
      throw e;
    }
  },
  /** The base tests that do not pass at the base commit (same scoping and assertion rule). */
  async baseline(ctx): Promise<GateBaseline | undefined> {
    const g = new GateExec(ctx);
    let scoped: string[];
    try {
      scoped = scopedBaseTests(ctx, await baseFileList(ctx, g), new Set());
    } catch {
      return undefined;
    }
    try {
      const run = await runTestFiles(ctx, [], { exec: g, scoped, requireAssertions: true });
      return {
        keys: [
          ...run.tests.filter(notPassing).map(testKey),
          ...run.brokenSuites.map((b) => suiteKey(b.file)),
        ],
        failed: run.exitCode !== 0,
      };
    } catch (e) {
      if (e instanceof TestRunError) return undefined;
      throw e;
    }
  },
};

const notPassing = (t: RanTest): boolean =>
  t.status === "failed" || !(t.status === "passed" || NOT_RUN.has(t.status));
const testKey = (t: RanTest): string => `${t.file}::${t.fullName}`;
const suiteKey = (file: string): string => `suite::${file}`;

/**
 * The base tests the gate offers the project's config: every file under the test globs at
 * baseRef (outside node_modules), minus the policy's `testGateExclude`, minus the frozen files
 * (which always run).
 */
function scopedBaseTests(ctx: GateContext, baseList: string[], frozen: Set<string>): string[] {
  const exclude = ctx.policy.testGateExclude ?? [];
  return baseList
    .filter((p) => !inNodeModules(p) && matchesAnyGlob(p, ctx.policy.testGlobs))
    .map((p) => normalize(p))
    .filter((p) => !frozen.has(p) && !(exclude.length > 0 && matchesAnyGlob(p, exclude)))
    .sort();
}

/**
 * Run exactly `files` (worktree-relative, runnable test files) under the harness-owned runner
 * config in the caller's (verify-profile) client, and return the parsed per-assertion results.
 * Throws TestRunError when the run produced no trustworthy report: timeout, missing or
 * unparseable report, or a report that disagrees with the runner's own console summary.
 * Shared by the tests gate and the test-writer red check, so there is one runner invocation.
 */
export async function runTestFiles(
  ctx: GateContext,
  files: string[],
  opts: {
    exec?: GateExec;
    hint?: (text: string) => string;
    /**
     * Make a test that calls no assertion fail (vitest `expect.requireAssertions`; jest
     * `expect.hasAssertions()` in a harness-owned setup file). Used by the red check, where a
     * test that must pass now would otherwise pass with no assertion at all. A runner can
     * silently ignore the setting (an older vitest drops the unknown config key), so a
     * harness-owned probe test with no assertion runs in the same invocation, from the private
     * gate dir, and the result says whether it failed with the no-assertion error.
     */
    requireAssertions?: boolean;
    /**
     * Worktree-relative tests that existed at baseRef. Unlike `files` (which always run), these
     * run only when the project's own runner config selects them (vitest `test.include` /
     * `test.exclude`, jest `testMatch` / `testRegex` / `testPathIgnorePatterns` / `roots`;
     * without an include, only `*.test.*` / `*.spec.*` names).
     */
    scoped?: string[];
  } = {},
): Promise<ParsedRun> {
  const g = opts.exec ?? new GateExec(ctx);
  const runFiles = files;
  const root = await realRootOf(ctx);
  // Private dir for the harness config and the report; always removed.
  const gateDir = await mkdtemp(join(ctx.scratch, "gate-"));
  try {
    await chmod(gateDir, 0o700);
    const outFile = join(gateDir, `tests-${randomUUID()}.json`);
    // macOS: a TMPDIR the runner may write. The sandbox drops one outside its write space, and
    // os.tmpdir()'s /tmp fallback is not writable under the macOS profile (vitest keeps its
    // module transform cache there, so runs failed with EPERM depending on cache state). Linux
    // needs none: bwrap gives every command a private, writable /tmp.
    let tmpEnv: string[] = [];
    if (process.platform === "darwin") {
      const runnerTmp = join(gateDir, "tmp");
      await mkdir(runnerTmp, { mode: 0o700 });
      tmpEnv = [ENV_BIN, `TMPDIR=${runnerTmp}`];
    }
    const argv = [
      ...tmpEnv,
      ...[...ctx.pack.testCommand, ...ctx.pack.testJsonArgs].map((a) =>
        a.replaceAll("<path>", outFile),
      ),
    ];
    let probe: string | undefined;
    if (opts.requireAssertions) {
      const name = `rewire-assertion-probe-${randomUUID()}.test.${ctx.pack.testRunner === "vitest" ? "mjs" : "js"}`;
      // Its own subdirectory: vite writes its bundled config into the node_modules nearest the
      // config file, so the link must not sit beside the config in gateDir.
      const probeDir = join(gateDir, "probe");
      await mkdir(probeDir, { mode: 0o700 });
      probe = join(probeDir, name);
      await writeFile(
        probe,
        ctx.pack.testRunner === "vitest"
          ? `import { test } from "vitest";\ntest(${JSON.stringify(PROBE_TITLE)}, () => {});\n`
          : `test(${JSON.stringify(PROBE_TITLE)}, () => {});\n`,
      );
      if (ctx.pack.testRunner === "vitest") {
        await symlink(vitestModulesDir(root), join(probeDir, "node_modules"));
      }
      probe = await realpath(probe);
    }
    // The project's own config (plugins, aliases, environment, setup files) and its scoping of
    // the base tests, under harness-owned file list, reporters, snapshot and assertion rules.
    let baseList: string[];
    let changed: string[];
    try {
      baseList = await baseFileList(ctx, g);
      changed = await changedPaths(ctx, g);
    } catch (e) {
      throw new TestRunError(
        `cannot compare the runner config against ${ctx.baseRef}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    const scopeOut = join(gateDir, "scope.json");
    const common = {
      root,
      scoped: opts.scoped ?? [],
      changed,
      aliases: await baseAliases(ctx, g, baseList, root),
      requireAssertions: opts.requireAssertions === true,
      scopeOut,
    };
    if (ctx.pack.testRunner === "vitest") {
      const cfg = join(gateDir, "vitest.harness.config.mjs");
      // vite writes the bundled config into the node_modules nearest the config file: give it
      // a private, writable one here (never the worktree's, which is read-only to the gates).
      await mkdir(join(gateDir, "node_modules"), { mode: 0o700 });
      const pc = projectConfigFile(VITEST_CONFIGS, baseList, changed);
      if (pc.changed) {
        throw new TestRunError(`${pc.changed} differs from ${ctx.baseRef}; the tests cannot run`);
      }
      const version = vitestVersion(root);
      await writeFile(
        cfg,
        vitestHarnessSource({
          ...common,
          always: [...runFiles, ...(probe ? [probe] : [])].map(escapeGlob),
          cacheDir: join(gateDir, "cache"),
          update: vitestUpdateMode(version),
          ...(pc.file ? { projectConfig: join(root, pc.file) } : {}),
        }),
      );
      // Snapshots are never written (update mode in the config; CI=1 for vitest < 5, which
      // reads `--update=none` as a file filter). The verify profile is read-only too.
      argv.splice(0, tmpEnv.length, ENV_BIN, ...tmpEnv.slice(1), "CI=1");
      argv.push("--reporter=default", `--config=${cfg}`, `--root=${root}`);
    } else {
      // jest: the project's transform/environment/setup settings (package.json `jest` or a
      // jest.config file at baseRef, unchanged), harness-owned file list and roots.

      const testMatch = runFiles.map((f) => `<rootDir>/${escapeGlob(f)}`);
      // roots = the (frozen) directories of the run files, so jest's automatic `__mocks__`
      // substitution cannot pick up implementer-written mocks from elsewhere.
      const roots = [...new Set(runFiles.map((f) => `<rootDir>/${dirname(f)}`))].sort();
      if (probe) {
        testMatch.push(escapeGlob(probe));
        roots.push(dirname(probe));
      }
      const harnessSetup: string[] = [];
      if (opts.requireAssertions) {
        const file = join(gateDir, "jest.harness.setup.cjs");
        await writeFile(file, "beforeEach(() => {\n  expect.hasAssertions();\n});\n");
        harnessSetup.push(file);
      }
      const pc = projectConfigFile(JEST_CONFIGS, baseList, changed);
      if (pc.changed) {
        throw new TestRunError(`${pc.changed} differs from ${ctx.baseRef}; the tests cannot run`);
      }
      let projectJson: unknown;
      if (!pc.file && baseList.includes("package.json")) {
        try {
          projectJson = (JSON.parse(await baseText(ctx, g, "package.json")) as { jest?: unknown })
            .jest;
        } catch {
          projectJson = undefined;
        }
      }
      const jp = {
        ...common,
        always: testMatch,
        roots,
        harnessSetup,
        keep: JEST_KEEP,
        cacheDir: join(gateDir, "jest-cache"),
      };
      let cfg: string;
      if (pc.file) {
        // A jest.config file is loaded (imported) inside the runner, by a generated module.
        cfg = join(gateDir, "jest.harness.config.mjs");
        await writeFile(cfg, jestHarnessSource({ ...jp, projectConfig: join(root, pc.file) }));
      } else {
        // package.json `jest` (or none): the whole config is decided here, as plain JSON.
        cfg = join(gateDir, "jest.harness.config.json");
        let built: Record<string, unknown>;
        try {
          built = buildJestConfig(jp, projectJson ?? {});
        } catch (e) {
          throw new TestRunError(
            `tests not run: ${(e instanceof Error ? e.message : String(e)).replace(/^rewire harness: /, "")}`,
          );
        }
        await writeFile(cfg, JSON.stringify(built));
      }
      argv.push(`--config=${cfg}`, "--ci");
    }
    const r = await g.exec(argv);
    if (r.timedOut) throw new TestRunError("tests timed out");

    let raw: string;
    try {
      raw = await readFile(outFile, "utf8");
    } catch {
      // The harness config refused to run (a setup file changed since baseRef, ...).
      const refused = /rewire harness: ([^\n]+)/.exec(stripAnsi(`${r.stdout}\n${r.stderr}`))?.[1];
      throw new TestRunError(
        refused !== undefined
          ? `tests not run: ${refused.slice(0, 300)}`
          : `test runner wrote no JSON report (exit ${r.exitCode})${opts.hint?.(`${r.stdout}\n${r.stderr}`) ?? ""}`,
        {
          exitCode: r.exitCode,
          output: tail(`${r.stdout}\n${r.stderr}`),
        },
      );
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new TestRunError(`test runner JSON report is not valid JSON (exit ${r.exitCode})`, {
        exitCode: r.exitCode,
      });
    }
    const parsed = Report.safeParse(json);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new TestRunError(
        `test runner JSON report has an unexpected shape: ${issue?.path.join(".") || "(root)"}: ${issue?.message}`,
        { exitCode: r.exitCode },
      );
    }

    const tests: Flat[] = [];
    const brokenSuites: Array<{ file: string; message: string }> = [];
    const ranFiles = new Map<string, number>();
    const probeFile = probe ? normalize(relative(root, probe)) : undefined;
    for (const tr of parsed.data.testResults) {
      let file = normalize(relative(root, tr.name));
      if (probe && file !== probeFile) {
        // The report may name the probe by a non-canonical spelling (/var vs /private/var).
        try {
          if ((await realpath(tr.name)) === probe) file = probeFile ?? file;
        } catch {
          // not a real path: not the probe
        }
      }
      ranFiles.set(file, (ranFiles.get(file) ?? 0) + tr.assertionResults.length);
      for (const a of tr.assertionResults) {
        tests.push({
          file,
          title: a.title,
          fullName: a.fullName ?? a.title,
          status: a.status,
          failureMessages: a.failureMessages ?? [],
        });
      }
      if (tr.status === "failed" && tr.assertionResults.length === 0) {
        brokenSuites.push({ file, message: (tr.message ?? "").slice(0, 500) });
      }
    }

    // Cross-check the report against the runner's own console summary.
    const summary = summaryTotals(ctx.pack.testRunner, r);
    const reportFailed = tests.filter((t) => t.status === "failed").length;
    const disagrees =
      summary === undefined
        ? tests.length > 0
        : summary.total !== tests.length || summary.failed !== reportFailed;
    if (disagrees) {
      throw new TestRunError("test report disagrees with the runner's console summary", {
        report: { total: tests.length, failed: reportFailed },
        summary: summary ?? null,
      });
    }
    let assertionProbe: AssertionProbe | undefined;
    if (probeFile !== undefined) {
      const ran = tests.filter((t) => t.file === probeFile);
      const broken = brokenSuites.find((b) => b.file === probeFile);
      const enforced =
        ran.length === 1 &&
        ran[0]?.status === "failed" &&
        ran[0].failureMessages.some((m) => NO_ASSERTION_RE.test(stripAnsi(m)));
      assertionProbe = {
        enforced,
        detail: enforced
          ? "the probe test failed with the no-assertion error"
          : ran.length === 0
            ? `the probe test did not run${broken ? `: ${broken.message.slice(0, 300)}` : ""}`
            : `the probe test ended ${ran.map((t) => t.status).join(", ")}${ran[0]?.failureMessages[0] ? `: ${stripAnsi(ran[0].failureMessages[0]).split("\n")[0]?.slice(0, 200)}` : ""}`,
      };
    }
    // Which base tests the project's config selected (written by the harness config).
    let scope: ParsedRun["scope"];
    try {
      const s = JSON.parse(await readFile(scopeOut, "utf8")) as {
        selected?: unknown;
        hasInclude?: unknown;
      };
      if (Array.isArray(s.selected)) {
        scope = {
          selected: s.selected.filter((x): x is string => typeof x === "string"),
          hasInclude: s.hasInclude === true,
        };
      }
    } catch {
      scope = undefined;
    }
    const own = (f: string) => f !== probeFile;
    // The probe fails by design, so the runner exits 1 even when everything else passed. When
    // the probe is the only failure (no other failing test, broken suite or unhandled error),
    // the exit code is the one the project's own tests would give: 0.
    const onlyProbeFailed =
      assertionProbe?.enforced === true &&
      r.exitCode === 1 &&
      !tests.some((t) => own(t.file) && t.status === "failed") &&
      !brokenSuites.some((b) => own(b.file)) &&
      !/Unhandled (?:Errors?|Rejection)/i.test(stripAnsi(`${r.stdout}\n${r.stderr}`));
    return {
      tests: tests.filter((t) => own(t.file)),
      ranFiles: new Map([...ranFiles].filter(([f]) => own(f))),
      brokenSuites: brokenSuites.filter((b) => own(b.file)),
      exitCode: onlyProbeFailed ? 0 : r.exitCode,
      stdout: r.stdout,
      stderr: r.stderr,
      ...(assertionProbe ? { assertionProbe } : {}),
      ...(scope ? { scope } : {}),
    };
  } finally {
    await rm(gateDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runIn(ctx: GateContext): Promise<GateOutput> {
  {
    const g = new GateExec(ctx);
    const contract = ctx.contract;
    if (!contract) return err("no contract");
    const manifest = ctx.manifest;
    if (!manifest) return err("no frozen test manifest — coverage cannot be attributed");

    const root = await realRootOf(ctx);
    let changed: string[];
    let baseList: string[];
    try {
      changed = await changedTestFiles(ctx, g);
      baseList = await baseFileList(ctx, g);
    } catch (e) {
      return err(
        `cannot compare tests against ${ctx.baseRef}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    let baseHasRunnerConfig = baseList.some(
      (p) =>
        !inNodeModules(p) &&
        /^(?:vitest|vite|vitest\.workspace|jest)\.config\.|^vitest\.workspace\./.test(basename(p)),
    );
    const hint = (text: string): string =>
      baseHasRunnerConfig && RESOLVE_ERR_RE.test(text) ? ` — ${HARNESS_HINT}` : "";
    const frozenFiles = new Set(manifest.files.map((f) => normalize(f.path)));
    // Skip/only rules cover every file changed vs baseRef, including frozen ones.
    const changedSet = new Set([...changed.map((p) => normalize(p)), ...frozenFiles]);
    // The harness runs the frozen files always, plus the tests that existed at baseRef which the
    // project's own runner config selects (minus the policy's testGateExclude).
    const scoped = scopedBaseTests(ctx, baseList, frozenFiles);
    const runFiles = [...frozenFiles].filter(isRunnable).sort();

    // The runner must be one the project declared at baseRef (not one the worktree added).
    if (baseList.includes("package.json")) {
      try {
        const pj = JSON.parse(await baseText(ctx, g, "package.json")) as Record<string, unknown>;
        const deps = { ...(pj.dependencies as object), ...(pj.devDependencies as object) };
        if ("jest" in pj || "vitest" in pj) baseHasRunnerConfig = true;
        if (!(ctx.pack.testRunner in deps)) {
          return err(`${ctx.pack.testRunner} is not a dependency at ${ctx.baseRef}`);
        }
      } catch {
        return err(`package.json at ${ctx.baseRef} is not valid JSON`);
      }
    }

    const {
      tests,
      brokenSuites: allBroken,
      ranFiles,
      exitCode,
      stdout,
      stderr,
      assertionProbe,
      scope,
    } = await runTestFiles(ctx, runFiles, { exec: g, hint, scoped, requireAssertions: true });

    // A base test file that defines tests but that neither the runnable naming nor the project's
    // own include selects cannot run under the harness: it would silently stop being checked.
    const unrunnableTests: string[] = [];
    if (scope?.hasInclude !== true) {
      const selected = new Set(scope?.selected ?? []);
      for (const p of scoped.filter((x) => !isRunnable(x) && !selected.has(x))) {
        try {
          if (TEST_DEF_RE.test(await baseText(ctx, g, p))) unrunnableTests.push(p);
        } catch {
          // unreadable at baseRef: not a test definition we can see
        }
      }
    }

    const frozenTests = tests.filter((t) => frozenFiles.has(t.file));
    const passingFrozen = frozenTests.filter((t) => t.status === "passed");
    // Baseline: a base test that already failed at the base commit (same file and full name) is
    // pre-existing; frozen tests never are.
    const base = ctx.baseline?.tests;
    const allNotPassed = tests.filter(notPassing);
    const notPassed = base
      ? newEntries(allNotPassed, base.keys, (t) =>
          frozenFiles.has(t.file) ? `frozen::${testKey(t)}` : testKey(t),
        )
      : allNotPassed;
    const brokenSuites = base
      ? newEntries(allBroken, base.keys, (b) =>
          frozenFiles.has(b.file) ? `frozen::${b.file}` : suiteKey(b.file),
        )
      : allBroken;
    const preexisting = [
      ...allNotPassed.filter((t) => !notPassed.includes(t)).map((t) => `${t.file} > ${t.fullName}`),
      ...allBroken.filter((b) => !brokenSuites.includes(b)).map((b) => `${b.file} (suite)`),
    ];

    // C2: every frozen file must have run, with every assertion passing.
    const frozenNotRun: Array<{ file: string; reason: string }> = [];
    for (const f of [...frozenFiles].filter(isRunnable)) {
      const n = ranFiles.get(f);
      if (n === undefined) frozenNotRun.push({ file: f, reason: "not in the test report" });
      else if (n === 0) frozenNotRun.push({ file: f, reason: "no tests ran" });
      else if (tests.some((t) => t.file === f && t.status !== "passed")) {
        frozenNotRun.push({ file: f, reason: "not all tests passed" });
      }
    }

    // C1: coverage comes only from frozen files.
    const uncovered = contract.criteria
      // A criterion verified by the type checker or a reviewer has no test to cover it.
      .filter((c) => (c.verification ?? "test") === "test")
      .map((c) => c.id)
      .filter((id) => !passingFrozen.some((t) => t.title.startsWith(`${id}:`)));
    const criterionIds = new Set(contract.criteria.map((c) => c.id));
    const mapping = manifest.criteriaToTests;
    const manifestProblems: Array<{ criterion: string; test: string; problem: string }> = [];
    for (const id of criterionIds) {
      if (!mapping[id] || mapping[id].length === 0) {
        manifestProblems.push({ criterion: id, test: "", problem: "no criteriaToTests entry" });
      }
    }
    for (const [crit, names] of Object.entries(mapping)) {
      if (!criterionIds.has(crit)) {
        manifestProblems.push({ criterion: crit, test: "", problem: "not a contract criterion" });
        continue;
      }
      for (const name of names) {
        const sep = name.indexOf("::");
        const wantFile = sep > 0 ? normalize(name.slice(0, sep)) : undefined;
        const want = sep > 0 ? name.slice(sep + 2) : name;
        const hits = frozenTests.filter(
          (t) =>
            (wantFile === undefined || t.file === wantFile) &&
            (t.fullName === want || t.title === want),
        );
        if (hits.length === 0) {
          manifestProblems.push({ criterion: crit, test: name, problem: "not found" });
        } else if (!hits.some((t) => t.status === "passed")) {
          manifestProblems.push({
            criterion: crit,
            test: name,
            problem: `status ${hits[0]?.status}`,
          });
        }
      }
    }

    const skipped = tests
      .filter((t) => changedSet.has(t.file) && NOT_RUN.has(t.status))
      .map((t) => ({ file: t.file, test: t.fullName, status: t.status }));

    // I3: a skip with no skip token in the file's source is dynamic (ctx.skip, runtime gate).
    const sourceCache = new Map<string, string>();
    const sourceOf = async (file: string): Promise<string> => {
      const hit = sourceCache.get(file);
      if (hit !== undefined) return hit;
      let text = "";
      try {
        if (!frozenFiles.has(file) && baseList.includes(file)) text = await baseText(ctx, g, file);
        else text = await readFile(join(root, file), "utf8");
      } catch {
        text = "";
      }
      sourceCache.set(file, text);
      return text;
    };
    const dynamicSkips: Array<{ file: string; test: string; status: string }> = [];
    for (const t of tests.filter((x) => NOT_RUN.has(x.status))) {
      if (!SKIP_TOKEN.test(await sourceOf(t.file))) {
        dynamicSkips.push({ file: t.file, test: t.fullName, status: t.status });
      }
    }

    const only: string[] = [];
    for (const f of changedSet) {
      let src: string;
      try {
        src = await readFile(join(root, f), "utf8");
      } catch {
        continue; // deleted; reported by frozen-tests
      }
      if (ONLY_PATTERNS.some((p) => p.test(src))) only.push(f);
    }

    const reasons: string[] = [];
    const details: Record<string, unknown> = { exitCode: exitCode, totalTests: tests.length };
    if (tests.length === 0) reasons.push("zero tests ran");
    if (notPassed.length > 0) {
      reasons.push(`${notPassed.length} test(s) failed`);
      details.failingTests = notPassed.slice(0, MAX_LIST).map((t) => ({
        file: t.file,
        test: t.fullName,
        status: t.status,
        ...(t.failureMessages[0]
          ? {
              message: stripAnsi(t.failureMessages[0])
                .split("\n")
                .slice(0, 3)
                .join(" ")
                .slice(0, 300),
            }
          : {}),
      }));
    }
    if (preexisting.length > 0) {
      details.preexistingFailures = preexisting.slice(0, MAX_LIST);
      details.preexistingCount = preexisting.length;
    }
    if (assertionProbe && !assertionProbe.enforced) {
      reasons.push(`the runner does not enforce assertions: ${assertionProbe.detail}`);
    }
    if (brokenSuites.length > 0) {
      reasons.push(`${brokenSuites.length} test file(s) failed to run`);
      details.failedSuites = brokenSuites.slice(0, MAX_LIST);
    }
    if (unrunnableTests.length > 0) {
      reasons.unshift(`test file not runnable under harness config: ${unrunnableTests.join(", ")}`);
      details.unrunnableTests = unrunnableTests;
    }
    if (frozenNotRun.length > 0) {
      reasons.push(`${frozenNotRun.length} frozen test file(s) did not run cleanly`);
      details.frozenNotRun = frozenNotRun;
    }
    if (uncovered.length > 0) {
      reasons.push(`uncovered criteria: ${uncovered.join(", ")}`);
      details.uncoveredCriteria = uncovered;
    }
    if (manifestProblems.length > 0) {
      reasons.push(`${manifestProblems.length} criteriaToTests problem(s)`);
      details.manifestTests = manifestProblems.slice(0, MAX_LIST);
    }
    if (skipped.length > 0) {
      reasons.push(`${skipped.length} skipped/todo test(s) in changed files`);
      details.skippedTests = skipped.slice(0, MAX_LIST);
    }
    if (dynamicSkips.length > 0) {
      reasons.push(`${dynamicSkips.length} dynamic skip(s)`);
      details.dynamicSkips = dynamicSkips.slice(0, MAX_LIST);
    }
    if (only.length > 0) {
      reasons.push(`.only in changed test file(s): ${only.join(", ")}`);
      details.onlyFiles = only;
    }
    // With a baseline whose run also failed, the non-zero exit is explained by the pre-existing
    // failures; new ones are listed above.
    if (exitCode !== 0 && !(base?.failed && preexisting.length > 0)) {
      reasons.push(`test command exited ${exitCode}`);
      if (reasons.length === 1) details.output = tail(stripAnsi(`${stdout}\n${stderr}`));
    }

    if (reasons.length > 0) {
      const all = `${stdout}\n${stderr}\n${brokenSuites.map((b) => b.message).join("\n")}`;
      return { status: "fail", summary: reasons.join("; ") + hint(all), details };
    }
    return {
      status: "pass",
      summary: `${tests.filter((t) => t.status === "passed").length} test(s) passed; ${contract.criteria.length} criteria covered${preexisting.length > 0 ? `; ${preexisting.length} failure(s) pre-existing at ${ctx.baseRef.slice(0, 12)}` : ""}`,
      details: preexisting.length > 0 ? details : null,
    };
  }
}
