// Shared by the orchestrator e2e files: each runs real rewire runs (sandbox, gates), so they
// are split across files for CI shards (design decision #49).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { FrozenTestManifest, RunEvent } from "@rewire/core";
import type { Gate } from "@rewire/gates";
import { DEFAULT_POLICY, type Policy } from "@rewire/policy";
import {
  type ChatRequest,
  call,
  FauxProvider,
  type ModelRef,
  type Provider,
  type ScriptedTurn,
  text,
} from "@rewire/providers";
import { sandboxAvailable as sandboxIsAvailable } from "@rewire/sandbox";
import { afterAll } from "vitest";
import { type RoleRouting, type RunOutcome, runPipeline } from "../../src/index.js";

export const here = dirname(fileURLToPath(import.meta.url));
export const FIXTURE = resolve(here, "../fixtures/sum-lib");
export const WORKSPACE_MODULES = resolve(here, "../../../../node_modules");
export const SECRET = `sk-${"A".repeat(30)}`;
export const EVIL = `[x](http://evil) | ## Status ${SECRET}`;

// Throws (failing the file) instead of skipping when REWIRE_REQUIRE_SANDBOX=1 (CI, R40).
export const sandboxAvailable = sandboxIsAvailable();

export const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" });

export function makeRepo(opts: { gitignore?: string; noModules?: boolean } = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rewire-e2e-")));
  dirs.push(root);
  cpSync(FIXTURE, root, { recursive: true });
  if (opts.gitignore !== undefined) {
    writeFileSync(join(root, ".gitignore"), opts.gitignore);
    // A real node_modules directory (what a dir-only `node_modules/` rule matches).
    mkdirSync(join(root, "node_modules"));
    for (const entry of readdirSync(WORKSPACE_MODULES)) {
      symlinkSync(join(WORKSPACE_MODULES, entry), join(root, "node_modules", entry));
    }
  } else if (!opts.noModules) {
    symlinkSync(WORKSPACE_MODULES, join(root, "node_modules"));
  }
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "t");
  git(root, "config", "commit.gpgsign", "false");
  // Never commit the shared node_modules link (a dir-only ignore does not match a symlink).
  git(root, "add", "-A");
  git(root, "rm", "-r", "-q", "--cached", "--ignore-unmatch", "node_modules");
  git(root, "commit", "-q", "-m", "base");
  return root;
}

export const contractJson = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    id: "c1",
    title: "add sum",
    criteria: [{ id: "x", kind: "change", statement: "sum(a, b) returns a + b" }],
    nonGoals: [],
    affectedAreas: ["src/sum.ts"],
    openQuestions: [],
    ...over,
  });

export const TEST_FILE = "tests/sum.test.ts";
// Greenfield red test: the module does not exist yet, so it fails on the assertion.
export const TEST_SRC = `import { expect, test } from "vitest";\ntest("AC-1: adds two numbers", async () => {\n  const mod = await import("../src/sum.js").catch(() => ({}) as Record<string, any>);\n  expect(typeof mod.sum).toBe("function");\n  expect(mod.sum?.(2, 3)).toBe(5);\n});\n`;
// A bug for the bug-fix run: a negative second argument is ignored.
export const BUGGY_SUM =
  "export function sum(a: number, b: number): number {\n  return b < 0 ? a : a + b;\n}\n";
// One red test (change) and two that pass against BUGGY_SUM already (preserve).
export const BUGFIX_TEST_SRC = `import { expect, test } from "vitest";\nimport { sum } from "../src/sum.js";\ntest("AC-1: adds a negative second argument", () => {\n  expect(sum(5, -2)).toBe(3);\n});\ntest("AC-2: still adds two positive numbers", () => {\n  expect(sum(2, 3)).toBe(5);\n});\ntest("AC-3: zero plus zero is still zero", () => {\n  expect(sum(0, 0)).toBe(0);\n});\n`;
export const GOOD_SUM = "export function sum(a: number, b: number): number {\n  return a + b;\n}\n";
export const MARKED_SUM =
  "export function sum(a: number, b: number): number {\n  return a + b; // trusts caller input\n}\n";
export const MARK_EVIDENCE = "return a + b; // trusts caller input";

/** A provider that answers every request with `f` (many turns). */
export const responder = (f: (req: ChatRequest) => ScriptedTurn): FauxProvider =>
  new FauxProvider(Array.from({ length: 500 }, () => f));

export const lastIsTool = (req: ChatRequest): boolean =>
  req.messages[req.messages.length - 1]?.role === "tool";
export const firstUser = (req: ChatRequest): string => req.messages[0]?.content ?? "";

/** Writes `files` on the first turn of each implementer run, then says done. */
export const implementer = (files: (req: ChatRequest) => Array<[string, string]>) =>
  responder((req) => {
    if (lastIsTool(req)) return text("done");
    const writes = files(req);
    if (writes.length === 0) return text("done");
    return {
      toolCalls: writes.map(([path, content]) => ({
        id: "",
        name: "write",
        arguments: { path, content },
      })),
    };
  });

export const noFindings = () => responder(() => text(JSON.stringify({ findings: [] })));

/** The security reviewer reports the marked line; other reviewers report nothing. */
export const markReviewer = (scenario: string) =>
  responder((req) => {
    const user = firstUser(req);
    if (req.system.includes("## Your focus: security") && user.includes(MARK_EVIDENCE)) {
      return text(
        JSON.stringify({
          findings: [
            {
              category: "security",
              severity: 3,
              file: "src/sum.ts",
              lineStart: 2,
              lineEnd: 2,
              evidence: MARK_EVIDENCE,
              failureScenario: scenario,
              confidence: 0.9,
              suggestedFix: "validate the inputs",
            },
          ],
        }),
      );
    }
    return text(JSON.stringify({ findings: [] }));
  });

export const upholdAll = () =>
  responder((req) => {
    const ids = [...firstUser(req).matchAll(/"id": "([0-9a-f]{16})"/g)].map((m) => m[1]);
    return text(
      JSON.stringify({
        verdicts: [...new Set(ids)].map((findingId) => ({
          findingId,
          verdict: "upheld",
          reasoning: `reproduced ${EVIL}`,
        })),
      }),
    );
  });

export const ROUTING: RoleRouting = {
  spec: { provider: "faux", model: "spec" },
  "test-writer": { provider: "faux", model: "tw" },
  implementer: { provider: "faux", model: "impl" },
  reviewer: { provider: "faux", model: "rev" },
  verifier: { provider: "faux", model: "ver" },
  independence: "cross-family",
};

export type Script = {
  spec?: Provider;
  tw?: Provider;
  impl: Provider;
  rev?: Provider;
  ver?: Provider;
};

export const defaultSpec = () => new FauxProvider([text("explored"), text(contractJson())]);
export const defaultTw = () =>
  new FauxProvider([call("write", { path: TEST_FILE, content: TEST_SRC }), text("done")]);

export async function run(
  s: Script,
  over: {
    repo?: string;
    task?: string;
    policy?: Policy;
    ask?: (q: string[]) => Promise<string[] | null>;
    signal?: AbortSignal;
    seams?: Parameters<typeof runPipeline>[0]["seams"];
    faux?: boolean;
    resume?: { runId: string; answer: string };
  } = {},
): Promise<{ outcome: RunOutcome; repo: string; events: RunEvent[] }> {
  const repo = over.repo ?? makeRepo();
  const byModel: Record<string, Provider> = {
    spec: s.spec ?? defaultSpec(),
    tw: s.tw ?? defaultTw(),
    impl: s.impl,
    rev: s.rev ?? noFindings(),
    ver: s.ver ?? upholdAll(),
  };
  const events: RunEvent[] = [];
  const outcome = await runPipeline({
    task: over.task ?? "add sum(a,b)",
    repo,
    routing: ROUTING,
    providers: (ref: ModelRef) => {
      const p = byModel[ref.model];
      if (!p) throw new Error(`no provider for ${ref.model}`);
      return p;
    },
    policy: over.policy ?? DEFAULT_POLICY,
    ask: over.ask ?? (async () => null),
    emit: (e) => events.push(e),
    ...(over.signal ? { signal: over.signal } : {}),
    ...(over.faux ? { faux: true } : {}),
    ...(over.resume ? { resume: over.resume } : {}),
    seams: { implementerMaxTurns: 6, hypothesisTimeoutMs: 5000, ...over.seams },
  });
  return { outcome, repo, events };
}

export const sha = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");
export const manifestOf = (o: RunOutcome): FrozenTestManifest =>
  JSON.parse(readFileSync(join(dirname(o.reportPath), "manifest.json"), "utf8"));
export const commitsAfterBase = (repo: string, branch: string): string[] =>
  git(repo, "log", "--format=%s", `main..${branch}`).trim().split("\n").filter(Boolean);
export const worktreeOf = (repo: string): string => {
  const base = join(repo, ".rewire", "worktrees");
  const [id] = readdirSync(base);
  return join(base, id ?? "");
};
export const BUDGET_0: Policy = { ...DEFAULT_POLICY, maxFixRounds: 0 };

/** Every default gate stubbed to pass, for tests that replace one gate. */
export const passAll = (): Record<string, Gate> =>
  Object.fromEntries(
    DEFAULT_POLICY.gates.map((n) => [
      n,
      {
        name: n,
        category: "broken" as const,
        run: async () => ({ status: "pass" as const, summary: "stubbed", details: null }),
      },
    ]),
  );
