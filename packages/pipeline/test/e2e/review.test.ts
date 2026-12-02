import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { RewireError } from "@rewire/core";
import type { Gate, GateContext } from "@rewire/gates";
import { DEFAULT_POLICY } from "@rewire/policy";
import { type CapabilityProfile, SandboxClient } from "@rewire/sandbox";
import { describe, expect, test } from "vitest";

import {
  BUDGET_0,
  commitsAfterBase,
  EVIL,
  firstUser,
  GOOD_SUM,
  git,
  implementer,
  MARKED_SUM,
  makeRepo,
  manifestOf,
  markReviewer,
  passAll,
  responder,
  run,
  SECRET,
  sandboxAvailable,
  sha,
  TEST_FILE,
  TEST_SRC,
  worktreeOf,
} from "./helpers.js";

describe.skipIf(!sandboxAvailable)(
  "orchestrator e2e: review (real sandbox, fixture sum-lib)",
  // Row 97: each test runs the real sandbox and real gates (tsc, vitest, semgrep, gitleaks);
  // under load from other suites wall-clock dominates, so the budget is generous.
  { timeout: 240_000 },
  () => {
    test("a verifier error is never done: kept findings stay upheld and the review is incomplete", async () => {
      const ver = responder(() => {
        throw new RewireError("verifier_down", "boom");
      });
      const { outcome } = await run(
        { impl: implementer(() => [["src/sum.ts", MARKED_SUM]]), rev: markReviewer(EVIL), ver },
        { policy: BUDGET_0 },
      );
      expect(outcome.status).toBe("escalated");
      expect(outcome.escalation?.details?.join("\n")).toContain("verifier error:");
      const report = readFileSync(outcome.reportPath, "utf8");
      expect(report).toContain("verifier error:");
      // #3: each kept finding says it was never verified, and why.
      expect(report).toContain("verdict: upheld by harness");
      expect(report).toMatch(
        /not verified \(verifier error: verifier_down: boom\); counted as upheld/,
      );
      // the finding's scenario is in the report, inert and redacted
      expect(report).toContain("failure scenario: [x](http://evil)");
      expect(report).not.toContain(SECRET);
      const outside = report.replace(/^(`{3,})text\n[\s\S]*?\n\1$/gm, "");
      expect(outside).not.toContain("](http");
      expect([...outside.matchAll(/^## Status$/gm)].length).toBe(1);
      const log = readFileSync(join(dirname(outcome.reportPath), "events.jsonl"), "utf8");
      expect(log).not.toContain(SECRET);
    });

    test("panel escalation (binary asset) with a clean score escalates review_incomplete", async () => {
      const { outcome } = await run({
        impl: implementer(() => [
          ["src/sum.ts", GOOD_SUM],
          // R23(b): an asset needs its magic number AND a NUL byte.
          ["docs/spec.pdf", "%PDF-1.4\n\u0000binary asset by magic number\n"],
        ]),
      });
      expect(outcome.status).toBe("escalated");
      expect(outcome.escalation?.reason).toBe("review_incomplete");
      expect(outcome.escalation?.details?.join("\n")).toContain("spec.pdf");
    });

    test("a panel rejection is never done", async () => {
      const rev = responder(() => {
        throw new RewireError("reviewer_down", "boom");
      });
      const { outcome } = await run({ impl: implementer(() => [["src/sum.ts", GOOD_SUM]]), rev });
      expect(outcome.status).toBe("escalated");
      expect(outcome.escalation?.reason).toBe("review_incomplete");
      expect(outcome.escalation?.details?.join("\n")).toMatch(
        /review panel error: reviewer_down: [^\n]*boom/,
      );
    });

    test("replan resets to the frozen commit: implementer leftovers are gone, frozen tests identical", async () => {
      const seen: Array<{ junk: boolean; log: boolean }> = [];
      let repoDir = "";
      const wrong = "export function sum(a: number, b: number): number {\n  return a - b;\n}\n";
      const impl = implementer((req) => {
        if (firstUser(req).includes("Previous approach failed")) {
          const wt = worktreeOf(repoDir);
          seen.push({
            junk: existsSync(join(wt, "src/junk.ts")),
            log: existsSync(join(wt, "debug.log")),
          });
          return [["src/sum.ts", GOOD_SUM]];
        }
        // Round 1 is the best so far; round 2 is no better, so the replan resets (a replan at
        // the best round would keep its work).
        if (!firstUser(req).includes("Required fixes")) return [["src/sum.ts", wrong]];
        return [
          ["src/sum.ts", wrong],
          ["src/junk.ts", "export const junk = 1;\n"],
          ["debug.log", "ignored leftover\n"],
        ];
      });
      repoDir = makeRepo();
      // Three rounds: only the gates the rounds differ on run for real.
      const gates = passAll();
      for (const real of ["frozen-tests", "tsc", "tests"]) delete gates[real];
      const { outcome, repo } = await run(
        { impl },
        {
          repo: repoDir,
          policy: { ...DEFAULT_POLICY, maxFixRounds: 5, noProgressRounds: 1 },
          // One turn per round: the write, then the gates (no fast-gate runs in between).
          seams: { implementerMaxTurns: 1, gates },
        },
      );
      expect(seen).toEqual([{ junk: false, log: false }]);
      expect(outcome.status).toBe("verified");
      const frozen = manifestOf(outcome).files.find((f) => f.path === TEST_FILE);
      expect(sha(git(repo, "show", `${outcome.branch}:${TEST_FILE}`))).toBe(frozen?.sha256);
      expect(git(repo, "show", `${outcome.branch}:src/sum.ts`)).toBe(GOOD_SUM);
      expect(git(repo, "ls-tree", "-r", "--name-only", outcome.branch)).not.toContain("junk.ts");
    });

    test("frozen tests are re-verified before the final commit", async () => {
      // A sandbox hole for the test only: the implementer may write test paths, and every gate
      // passes, so only the pre-commit re-check stands between the edit and a verified branch.
      const clientFactory = (p: CapabilityProfile): SandboxClient =>
        new SandboxClient(
          p.write.includes("**")
            ? { ...p, writeDeny: p.writeDeny.filter((g) => !DEFAULT_POLICY.testGlobs.includes(g)) }
            : p,
        );
      const pass: Gate = {
        name: "stub",
        category: "broken",
        run: async () => ({ status: "pass", summary: "stubbed", details: null }),
      };
      const gates = Object.fromEntries(DEFAULT_POLICY.gates.map((n) => [n, { ...pass, name: n }]));
      const edited = `import { test } from "vitest";\ntest("AC-1: adds two numbers", () => {});\n`;
      const { outcome, repo } = await run(
        {
          impl: implementer(() => [
            ["src/sum.ts", GOOD_SUM],
            [TEST_FILE, edited],
          ]),
        },
        { seams: { clientFactory, gates } },
      );
      expect(readFileSync(join(outcome.worktree, TEST_FILE), "utf8")).toBe(edited);
      expect(outcome.status).toBe("escalated");
      expect(outcome.escalation?.reason).toBe("stage_error");
      expect(outcome.escalation?.details?.join("\n")).toContain(
        `frozen test ${TEST_FILE}: modified`,
      );
      expect(commitsAfterBase(repo, outcome.branch)).toEqual(["rewire: frozen acceptance tests"]);
      expect(sha(git(repo, "show", `${outcome.branch}:${TEST_FILE}`))).toBe(sha(TEST_SRC));
    });

    test("the audit gate gets a registry-profile client, the other gates a network-deny one", async () => {
      const seen: Array<{ client: string; registry: string | undefined }> = [];
      const network = (c: SandboxClient | undefined): string | undefined =>
        c
          ? (JSON.parse(readFileSync(c.profilePath, "utf8")) as CapabilityProfile).network
          : undefined;
      const audit: Gate = {
        name: "audit",
        category: "security",
        async run(ctx: GateContext) {
          seen.push({ client: network(ctx.client) ?? "", registry: network(ctx.registryClient) });
          return { status: "pass", summary: "stubbed", details: null };
        },
      };
      const { outcome } = await run(
        { impl: implementer(() => [["src/sum.ts", GOOD_SUM]]) },
        { seams: { gates: { audit } } },
      );
      expect(outcome.status).toBe("verified");
      expect(seen).toEqual([{ client: "deny", registry: "registry" }]);
    });

    test("every gate gets its own fresh scratch dir; nothing an earlier gate wrote is visible (C1)", async () => {
      const seen: Array<{ gate: string; scratch: string; entries: string[]; write: string[] }> = [];
      const extraWrite = (c: SandboxClient): string[] =>
        (JSON.parse(readFileSync(c.profilePath, "utf8")) as CapabilityProfile).extraWrite;
      const gates = Object.fromEntries(
        DEFAULT_POLICY.gates.map((n) => [
          n,
          {
            name: n,
            category: "broken" as const,
            async run(ctx: GateContext) {
              seen.push({
                gate: n,
                scratch: ctx.scratch,
                entries: readdirSync(ctx.scratch),
                write: extraWrite(ctx.client),
              });
              // What code under test can do: plant files in the (writable) scratch.
              await ctx.client.exec(
                [
                  "/bin/sh",
                  "-c",
                  'mkdir -p "$0/semgrep-home" && echo x > "$0/planted"',
                  ctx.scratch,
                ],
                { timeoutMs: 20_000, cwd: ctx.worktree },
              );
              return { status: "pass" as const, summary: "stubbed", details: null };
            },
          },
        ]),
      );
      const { outcome } = await run(
        { impl: implementer(() => [["src/sum.ts", GOOD_SUM]]) },
        { seams: { gates } },
      );
      expect(outcome.status).toBe("verified");
      const ran = seen.filter((s) => DEFAULT_POLICY.gates.includes(s.gate));
      expect(ran.length).toBeGreaterThanOrEqual(DEFAULT_POLICY.gates.length);
      for (const s of ran) {
        expect(s.entries, `${s.gate} saw an earlier gate's files`).toEqual([]);
        expect(s.write).toEqual([s.scratch]);
        expect(existsSync(s.scratch), `${s.gate} scratch was not removed`).toBe(false);
      }
      expect(new Set(ran.map((s) => s.scratch)).size).toBe(ran.length);
    });
  },
);
