import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { RewireError } from "@rewire/core";
import { call, FauxProvider, type Provider, text } from "@rewire/providers";
import { describe, expect, test } from "vitest";
import { preflight } from "../../src/index.js";

import {
  BUDGET_0,
  commitsAfterBase,
  defaultSpec,
  firstUser,
  GOOD_SUM,
  git,
  implementer,
  lastIsTool,
  makeRepo,
  ROUTING,
  responder,
  run,
  sandboxAvailable,
  TEST_FILE,
  TEST_SRC,
} from "./helpers.js";

describe.skipIf(!sandboxAvailable)(
  "orchestrator e2e: resume-retry (real sandbox, fixture sum-lib)",
  // Row 97: each test runs the real sandbox and real gates (tsc, vitest, semgrep, gitleaks);
  // under load from other suites wall-clock dominates, so the budget is generous.
  { timeout: 240_000 },
  () => {
    test("an escalated run resumes from its frozen tests with the user's answer (#45)", {
      timeout: 600_000,
    }, async () => {
      const BAD = "export function sum(a: number, b: number): number {\n  return a - b;\n}\n";
      const first = await run(
        { impl: implementer(() => [["src/sum.ts", BAD]]) },
        { policy: BUDGET_0 },
      );
      expect(first.outcome.status).toBe("escalated");
      // A fix-loop escalation is a failure: its report is written, without the task (#47).
      const fr = readFileSync(first.outcome.failureReport ?? "", "utf8");
      expect(fr).toMatch(/^# \[run failure\] budget in /);
      expect(fr).not.toContain("add sum(a,b)");
      const frozenOld = git(first.repo, "rev-parse", first.outcome.branch).trim();
      const never: Provider = {
        async chat() {
          throw new Error("a resumed run must not run the spec or the test writer");
        },
      };
      let answered = 0;
      const impl = implementer((req) => {
        if (firstUser(req).includes("plain addition, no subtraction")) answered++;
        return [["src/sum.ts", GOOD_SUM]];
      });
      const { outcome, events } = await run(
        { spec: never, tw: never, impl },
        {
          repo: first.repo,
          resume: { runId: first.outcome.runId, answer: "plain addition, no subtraction" },
        },
      );
      expect(outcome.status).toBe("verified");
      expect(answered).toBeGreaterThan(0);
      expect(events.find((e) => e.type === "run_resumed")).toMatchObject({
        from: first.outcome.runId,
        reason: "budget",
      });
      // The same frozen-tests commit, then the new run's own commit.
      expect(git(first.repo, "rev-parse", `${outcome.branch}^`).trim()).toBe(frozenOld);
      expect(commitsAfterBase(first.repo, outcome.branch)).toEqual([
        "rewire: add sum",
        "rewire: frozen acceptance tests",
      ]);
      expect(git(first.repo, "show", `${outcome.branch}:src/sum.ts`)).toBe(GOOD_SUM);
    });

    test("a run that failed in the test writer resumes there with its contract and the answer", {
      timeout: 600_000,
    }, async () => {
      // Tests that pass today: the red check fails twice, the run escalates before any freeze.
      const PASSING = `import { expect, test } from "vitest";\ntest("AC-1: adds two numbers", () => {\n  expect(1 + 1).toBe(2);\n});\n`;
      const badTw = new FauxProvider([
        call("write", { path: TEST_FILE, content: PASSING }),
        text("done"),
        call("write", { path: TEST_FILE, content: PASSING }),
        text("done"),
      ]);
      const first = await run({ tw: badTw, impl: implementer(() => []) });
      expect(first.outcome.status).toBe("escalated");
      expect(existsSync(join(dirname(first.outcome.reportPath), "manifest.json"))).toBe(false);
      expect(first.outcome.escalation?.question).toMatch(/\/continue/);
      const never: Provider = {
        async chat() {
          throw new Error("a run resumed at the test writer must not run the spec");
        },
      };
      let noted = false;
      const tw = responder((req) => {
        if (firstUser(req).includes("import the real sum")) noted = true;
        if (lastIsTool(req)) return text("done");
        return call("write", { path: TEST_FILE, content: TEST_SRC });
      });
      const { outcome, events } = await run(
        { spec: never, tw, impl: implementer(() => [["src/sum.ts", GOOD_SUM]]) },
        { repo: first.repo, resume: { runId: first.outcome.runId, answer: "import the real sum" } },
      );
      expect(outcome.status).toBe("verified");
      expect(noted).toBe(true);
      expect(events.find((e) => e.type === "run_resumed")).toMatchObject({
        from: first.outcome.runId,
      });
    });

    test("a verified run is not resumed (#45)", { timeout: 600_000 }, async () => {
      const ok = await run({ impl: implementer(() => [["src/sum.ts", GOOD_SUM]]) });
      expect(ok.outcome.status).toBe("verified");
      const again = await run(
        { impl: implementer(() => [["src/sum.ts", GOOD_SUM]]) },
        { repo: ok.repo, resume: { runId: ok.outcome.runId, answer: "x" } },
      );
      expect(again.outcome.status).toBe("escalated");
      expect(again.outcome.escalation?.details?.join(" ")).toContain("run_not_resumable");
      expect(again.outcome.escalation?.details?.join(" ")).toContain("it was verified");
    });

    test("a resumed run with a tampered manifest escalates before any stage (#45)", {
      timeout: 600_000,
    }, async () => {
      const BAD = "export function sum(a: number, b: number): number {\n  return 0;\n}\n";
      const esc = await run(
        { impl: implementer(() => [["src/sum.ts", BAD]]) },
        { policy: BUDGET_0 },
      );
      expect(esc.outcome.failureReport).toBeDefined();
      const mf = join(dirname(esc.outcome.reportPath), "manifest.json");
      const m = JSON.parse(readFileSync(mf, "utf8"));
      m.files[0].sha256 = "0".repeat(64);
      writeFileSync(mf, JSON.stringify(m));
      const tampered = await run(
        { impl: implementer(() => [["src/sum.ts", GOOD_SUM]]) },
        { repo: esc.repo, resume: { runId: esc.outcome.runId, answer: "x" } },
      );
      expect(tampered.outcome.status).toBe("escalated");
      expect(tampered.outcome.escalation?.details?.join(" ")).toContain("frozen tests");
    });

    test("preflight runs a run's checks without a run: clean passes, dirty names its files (#44)", async () => {
      const repo = makeRepo();
      await expect(preflight({ repo, routing: ROUTING })).resolves.toBeUndefined();
      writeFileSync(join(repo, "src", "extra.ts"), "export {};\n");
      await expect(preflight({ repo, routing: ROUTING })).rejects.toMatchObject({
        code: "dirty_tree",
        message: "working tree has uncommitted or untracked changes: src/extra.ts (untracked)",
      });
      // Nothing was created: no run directory, no worktree.
      expect(existsSync(join(repo, ".rewire", "runs"))).toBe(false);
      expect(existsSync(join(repo, ".rewire", "worktrees"))).toBe(false);
    });

    test("a dropped model request is retried and the run still verifies (#43)", async () => {
      const spec = defaultSpec();
      let dropped = false;
      const flakySpec: Provider = {
        async chat(req) {
          if (!dropped) {
            dropped = true;
            throw new RewireError("ollama_request_dropped", "dropped the chat request after 3s");
          }
          return spec.chat(req);
        },
      };
      const { outcome, events } = await run(
        { spec: flakySpec, impl: implementer(() => [["src/sum.ts", GOOD_SUM]]) },
        { seams: { retryDelays: [0] } },
      );
      expect(outcome.status).toBe("verified");
      expect(events.find((e) => e.type === "model_retry")).toMatchObject({
        role: "spec",
        attempt: 1,
        code: "ollama_request_dropped",
        delayMs: 0,
      });
    });
  },
);
