import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GateContext } from "@rewire/gates";
import { DEFAULT_POLICY } from "@rewire/policy";
import { call, FauxProvider, type Provider, text } from "@rewire/providers";
import { describe, expect, test } from "vitest";

import {
  BUDGET_0,
  commitsAfterBase,
  GOOD_SUM,
  implementer,
  lastIsTool,
  makeRepo,
  passAll,
  responder,
  run,
  SECRET,
  sandboxAvailable,
  TEST_FILE,
  TEST_SRC,
  upholdAll,
  WORKSPACE_MODULES,
  worktreeOf,
} from "./helpers.js";

describe.skipIf(!sandboxAvailable)(
  "orchestrator e2e: integrity (real sandbox, fixture sum-lib)",
  // Row 97: each test runs the real sandbox and real gates (tsc, vitest, semgrep, gitleaks);
  // under load from other suites wall-clock dominates, so the budget is generous.
  { timeout: 240_000 },
  () => {
    test("#1: an upheld fake_verification finding on a frozen test escalates with a clear question", async () => {
      const vacuous = 'expect(typeof mod.sum).toBe("function");';
      const rev = responder((req) =>
        text(
          JSON.stringify({
            findings:
              req.system.includes("## Your focus: spec compliance") &&
              (req.messages[0]?.content ?? "").includes('role="frozen-test"')
                ? [
                    {
                      category: "fake_verification",
                      severity: 3,
                      file: TEST_FILE,
                      lineStart: 4,
                      lineEnd: 4,
                      evidence: vacuous,
                      failureScenario: "AC-1 is only checked for being a function",
                      confidence: 0.9,
                      suggestedFix: "assert the sum",
                    },
                  ]
                : [],
          }),
        ),
      );
      const { outcome } = await run({
        impl: implementer(() => [["src/sum.ts", GOOD_SUM]]),
        rev,
        ver: upholdAll(),
      });
      expect(outcome.status).toBe("escalated");
      expect(outcome.escalation?.reason).toBe("review_incomplete");
      expect(outcome.escalation?.details?.join("\n")).toContain(
        `frozen test does not verify the contract: ${TEST_FILE}:4-4`,
      );
      expect(outcome.escalation?.question).toMatch(/Are these tests too weak/);
      expect(outcome.escalation?.unresolved).toHaveLength(1);
    });

    test("escalation text and manifest.json are redacted", async () => {
      const tw = new FauxProvider([
        call("write", {
          path: TEST_FILE,
          content: TEST_SRC.replace("adds two numbers", `adds ${SECRET}`),
        }),
        text("done"),
      ]);
      const impl = responder((req) => {
        if (req.system.includes("stopped and needs a human")) {
          return text(JSON.stringify({ hypothesis: `leak ${SECRET}`, question: `ask ${SECRET}?` }));
        }
        if (lastIsTool(req)) return text("done");
        return call("write", { path: "src/sum.ts", content: "export const nope = 1;\n" });
      });
      const { outcome } = await run({ impl, tw }, { policy: BUDGET_0 });
      expect(outcome.status).toBe("escalated");
      expect(outcome.escalation?.hypothesis).toContain("leak");
      expect(JSON.stringify(outcome.escalation)).not.toContain(SECRET);
      const manifest = readFileSync(join(dirname(outcome.reportPath), "manifest.json"), "utf8");
      expect(manifest).toContain("AC-1: adds");
      expect(manifest).not.toContain(SECRET);
    });

    test("the hypothesis call honours the run's abort signal", async () => {
      const ac = new AbortController();
      const fail = implementer(() => [["src/sum.ts", "export const nope = 1;\n"]]);
      let askedAt = 0;
      const impl: Provider = {
        chat(req) {
          if (req.system.includes("stopped and needs a human")) {
            askedAt = Date.now();
            ac.abort();
            // A provider that never answers: only the abort can settle the call in time.
            return new Promise(() => {});
          }
          return fail.chat(req);
        },
      };
      const { outcome } = await run(
        { impl },
        { policy: BUDGET_0, signal: ac.signal, seams: { hypothesisTimeoutMs: 60_000 } },
      );
      expect(askedAt).toBeGreaterThan(0);
      // The 60 s hypothesis timeout never fires: the run's abort settles the call at once.
      expect(Date.now() - askedAt).toBeLessThan(10_000);
      expect(outcome.status).toBe("escalated");
      expect(outcome.escalation?.hypothesis).toContain("Unable to generate hypothesis");
    }, 180_000);

    test("a preflight failure escalates without creating a run dir", async () => {
      const repo = makeRepo();
      writeFileSync(join(repo, "src", "index.ts"), "// dirty\n");
      let modelCalls = 0;
      const impl: Provider = {
        async chat() {
          modelCalls++;
          return text(JSON.stringify({ hypothesis: "model", question: "model?" }));
        },
      };
      const { outcome } = await run({ impl }, { repo });
      expect(outcome.status).toBe("escalated");
      expect(outcome.escalation?.reason).toBe("stage_error");
      expect(outcome.reportPath).toBe("");
      expect(existsSync(join(repo, ".rewire", "runs"))).toBe(false);
      // Preflight escalations get fixed text: no hypothesis model call (fix round 2, M2).
      expect(modelCalls).toBe(0);
      expect(outcome.escalation?.hypothesis).toContain("preflight");
    });

    test("a node_modules planted in a repo that has none fails the run closed", async () => {
      // No node_modules in the repo: the recorded state is "absent". A host-side plant of
      // working tools during the test-writer stands in for a forged .bin; the red check's
      // guard must catch it before any .bin tool runs.
      const repo = makeRepo({ noModules: true });
      const plant = () => {
        const nm = join(worktreeOf(repo), "node_modules");
        if (!existsSync(nm)) symlinkSync(WORKSPACE_MODULES, nm);
      };
      const tw = new FauxProvider([
        () => {
          plant();
          return call("write", { path: TEST_FILE, content: TEST_SRC });
        },
        text("done"),
      ]);
      const { outcome, events } = await run(
        { tw, impl: implementer(() => [["src/sum.ts", GOOD_SUM]]) },
        { repo },
      );
      expect(outcome.status).toBe("escalated");
      expect(outcome.escalation?.reason).toBe("stage_error");
      expect(outcome.escalation?.details?.join("\n")).toContain("node_modules");
      expect(events.some((e) => e.type === "gate_result" && e.result.status === "pass")).toBe(
        false,
      );
    });

    test("a nested node_modules staged for the final commit escalates", async () => {
      const repo = makeRepo({ gitignore: "/node_modules\n*.log\n" });
      const gates = passAll();
      const last = DEFAULT_POLICY.gates[DEFAULT_POLICY.gates.length - 1] ?? "audit";
      gates[last] = {
        name: last,
        category: "broken",
        async run(ctx: GateContext) {
          mkdirSync(join(ctx.worktree, "src", "node_modules"), { recursive: true });
          writeFileSync(join(ctx.worktree, "src", "node_modules", "x.js"), "module.exports = 1;\n");
          return { status: "pass", summary: "stubbed", details: null };
        },
      };
      const { outcome } = await run(
        { impl: implementer(() => [["src/sum.ts", GOOD_SUM]]) },
        { repo, seams: { gates } },
      );
      expect(outcome.status).toBe("escalated");
      expect(outcome.escalation?.reason).toBe("stage_error");
      expect(outcome.escalation?.details?.join("\n")).toContain("node_modules");
      expect(commitsAfterBase(repo, outcome.branch)).toEqual(["rewire: frozen acceptance tests"]);
    });
  },
);

describe("preflight (no sandbox needed)", () => {
  test("a missing sandbox binary escalates in preflight before any model call (I1)", async () => {
    const old = process.env.REWIRE_SANDBOX_BIN;
    process.env.REWIRE_SANDBOX_BIN = "/nonexistent/rewire-sandbox";
    let modelCalls = 0;
    const counting: Provider = {
      async chat() {
        modelCalls++;
        return text("done");
      },
    };
    try {
      const repo = makeRepo();
      const { outcome } = await run(
        { spec: counting, tw: counting, impl: counting, rev: counting, ver: counting },
        { repo },
      );
      expect(outcome.status).toBe("escalated");
      expect(outcome.escalation?.reason).toBe("stage_error");
      expect(outcome.escalation?.details?.join("\n")).toContain("binary_missing");
      expect(outcome.reportPath).toBe("");
      expect(existsSync(join(repo, ".rewire", "runs"))).toBe(false);
      expect(modelCalls).toBe(0);
    } finally {
      if (old === undefined) Reflect.deleteProperty(process.env, "REWIRE_SANDBOX_BIN");
      else process.env.REWIRE_SANDBOX_BIN = old;
    }
  });
});
