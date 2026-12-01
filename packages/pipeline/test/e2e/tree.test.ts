import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunEvent } from "@rewire/core";
import type { GateContext } from "@rewire/gates";
import { DEFAULT_POLICY } from "@rewire/policy";
import { FauxProvider, text } from "@rewire/providers";
import { describe, expect, test } from "vitest";

import {
  BUDGET_0,
  commitsAfterBase,
  contractJson,
  GOOD_SUM,
  git,
  implementer,
  makeRepo,
  passAll,
  run,
  sandboxAvailable,
  worktreeOf,
} from "./helpers.js";

describe.skipIf(!sandboxAvailable)(
  "orchestrator e2e: tree (real sandbox, fixture sum-lib)",
  // Row 97: each test runs the real sandbox and real gates (tsc, vitest, semgrep, gitleaks);
  // under load from other suites wall-clock dominates, so the budget is generous.
  { timeout: 240_000 },
  () => {
    test("a dir-only node_modules/ ignore still links node_modules; the commit never holds it", async () => {
      const repo = makeRepo({ gitignore: "node_modules/\n*.log\n" });
      const { outcome } = await run(
        { impl: implementer(() => [["src/sum.ts", GOOD_SUM]]) },
        { repo },
      );
      expect(outcome.escalation).toBeUndefined();
      expect(outcome.status).toBe("verified");
      const report = readFileSync(outcome.reportPath, "utf8");
      expect(report).toMatch(/\| tsc \| broken \| pass/);
      const tree = git(repo, "ls-tree", "-r", "--name-only", outcome.branch).split("\n");
      expect(tree.filter((f) => f === "node_modules" || f.startsWith("node_modules/"))).toEqual([]);
    });

    test("an implementer-created protected file fails the frozen-tests gate (C1, R37)", async () => {
      // Host-side stand-in for Linux bash creating a path bwrap cannot block (it did not exist
      // when the sandbox started), so this runs on every platform.
      const impl = implementer(() => {
        const wf = join(worktreeOf(repo), ".github", "workflows");
        mkdirSync(wf, { recursive: true });
        writeFileSync(join(wf, "x.yml"), "on: push\njobs: {}\n");
        return [["src/sum.ts", GOOD_SUM]];
      });
      const repo = makeRepo();
      const { outcome, events } = await run({ impl }, { repo, policy: BUDGET_0 });
      expect(outcome.status).toBe("escalated");
      const frozenGate = events.filter(
        (e) => e.type === "gate_result" && e.stage === "gates" && e.result.gate === "frozen-tests",
      ) as Array<Extract<RunEvent, { type: "gate_result" }>>;
      expect(frozenGate.length).toBeGreaterThan(0);
      expect(frozenGate.every((e) => e.result.status === "fail")).toBe(true);
      expect(JSON.stringify(frozenGate[0]?.result.details)).toContain(".github/workflows/x.yml");
      expect(commitsAfterBase(repo, outcome.branch)).toEqual(["rewire: frozen acceptance tests"]);
    });

    test("code hidden in an ignored dist/ is removed before the gates; the run is not verified (C2, R38)", async () => {
      const repo = makeRepo();
      writeFileSync(join(repo, ".gitignore"), "node_modules\n*.log\ndist/\n");
      git(repo, "commit", "-q", "-am", "ignore dist");
      const impl = implementer(() => [
        ["dist/impl.ts", GOOD_SUM],
        ["src/sum.ts", 'export { sum } from "../dist/impl.js";\n'],
      ]);
      const { outcome, events } = await run({ impl }, { repo, policy: BUDGET_0 });
      expect(outcome.status).toBe("escalated");
      // The committed tree can never be one that imports a file it does not contain.
      expect(commitsAfterBase(repo, outcome.branch)).toEqual(["rewire: frozen acceptance tests"]);
      const policyGates = events.filter(
        (e) => e.type === "gate_result" && e.stage === "gates",
      ) as Array<Extract<RunEvent, { type: "gate_result" }>>;
      expect(policyGates.some((e) => e.result.status !== "pass")).toBe(true);
      const report = readFileSync(outcome.reportPath, "utf8");
      expect(report).toContain("dist/");
    });

    test("ignored build output never reaches the commit; gates and commit see the same tree", async () => {
      const repo = makeRepo();
      // An ignored leftover the implementer writes next to a correct implementation.
      const impl = implementer(() => [
        ["src/sum.ts", GOOD_SUM],
        ["debug.log", "noise\n"],
      ]);
      const { outcome } = await run({ impl }, { repo });
      expect(outcome.status).toBe("verified");
      const report = readFileSync(outcome.reportPath, "utf8");
      expect(report).toContain("debug.log");
    });

    test("a file changed after the last gates fails the tree-equality check (C2/I4)", async () => {
      const gates = passAll();
      const last = DEFAULT_POLICY.gates[DEFAULT_POLICY.gates.length - 1] ?? "audit";
      gates[last] = {
        name: last,
        category: "broken",
        async run(ctx: GateContext) {
          // Stand-in for a fast-detaching implementer descendant rewriting src after gating.
          writeFileSync(join(ctx.worktree, "src", "sum.ts"), "export const sum = () => 0;\n");
          return { status: "pass", summary: "stubbed", details: null };
        },
      };
      const { outcome, repo } = await run(
        { impl: implementer(() => [["src/sum.ts", GOOD_SUM]]) },
        { seams: { gates } },
      );
      expect(outcome.status).toBe("escalated");
      expect(outcome.escalation?.reason).toBe("stage_error");
      expect(outcome.escalation?.details?.join("\n")).toContain("tree");
      expect(commitsAfterBase(repo, outcome.branch)).toEqual(["rewire: frozen acceptance tests"]);
    });

    test("the commit title carries no control characters from the contract (M1)", async () => {
      const spec = new FauxProvider([
        text("explored"),
        text(contractJson({ title: "add \u001b[31msum\u001b[0m\u0007 now" })),
      ]);
      const { outcome, repo } = await run(
        { spec, impl: implementer(() => [["src/sum.ts", GOOD_SUM]]) },
        { faux: true },
      );
      expect(outcome.status).toBe("verified");
      const msg = git(repo, "log", "-1", "--format=%B", outcome.branch);
      expect(msg).toContain("rewire: add sum now");
      // M7: a faux-provider run is marked in the commit itself, as a git trailer.
      expect(
        git(
          repo,
          "log",
          "-1",
          "--format=%(trailers:key=Rewire-Faux,valueonly)",
          outcome.branch,
        ).trim(),
      ).toBe("true");
      // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting their absence
      expect(msg).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    });

    test("a tampered node_modules link fails every gate closed", async () => {
      // Host-side stand-in for an implementer that swaps the link for its own tools, on every
      // implementer run (a replan resets the worktree and relinks).
      const impl = implementer(() => {
        const nm = join(worktreeOf(repo), "node_modules");
        rmSync(nm, { recursive: true, force: true }); // removes the link itself, never its target
        mkdirSync(join(nm, ".bin"), { recursive: true });
        return [["src/sum.ts", GOOD_SUM]];
      });
      const repo = makeRepo();
      const { outcome, events } = await run({ impl }, { repo, policy: BUDGET_0 });
      expect(outcome.status).toBe("escalated");
      const gateEnds = events.filter((e) => e.type === "gate_result") as Array<
        Extract<RunEvent, { type: "gate_result" }>
      >;
      const report = readFileSync(outcome.reportPath, "utf8");
      expect(report).toContain("node\\_modules link tampered"); // the report escapes markdown
      expect(gateEnds.some((e) => e.result.summary === "node_modules link tampered")).toBe(true);
      expect(gateEnds.every((e) => e.result.status !== "pass")).toBe(true);
    });

    test("a node_modules link tampered after the gates blocks the final commit", async () => {
      const gates = passAll();
      const last = DEFAULT_POLICY.gates[DEFAULT_POLICY.gates.length - 1] ?? "audit";
      gates[last] = {
        name: last,
        category: "broken",
        async run(ctx: GateContext) {
          const nm = join(ctx.worktree, "node_modules");
          rmSync(nm, { force: true });
          symlinkSync(tmpdir(), nm);
          return { status: "pass", summary: "stubbed", details: null };
        },
      };
      const { outcome, repo } = await run(
        { impl: implementer(() => [["src/sum.ts", GOOD_SUM]]) },
        { seams: { gates } },
      );
      expect(outcome.status).toBe("escalated");
      expect(outcome.escalation?.reason).toBe("stage_error");
      expect(outcome.escalation?.details?.join("\n")).toContain("node_modules link tampered");
      expect(commitsAfterBase(repo, outcome.branch)).toEqual(["rewire: frozen acceptance tests"]);
    });

    test("HEAD must still be the frozen commit before the final commit", async () => {
      const gates = passAll();
      const last = DEFAULT_POLICY.gates[DEFAULT_POLICY.gates.length - 1] ?? "audit";
      gates[last] = {
        name: last,
        category: "broken",
        async run(ctx: GateContext) {
          git(ctx.worktree, "commit", "-q", "--allow-empty", "--no-verify", "-m", "sneaky");
          return { status: "pass", summary: "stubbed", details: null };
        },
      };
      const { outcome } = await run(
        { impl: implementer(() => [["src/sum.ts", GOOD_SUM]]) },
        { seams: { gates } },
      );
      expect(outcome.status).toBe("escalated");
      expect(outcome.escalation?.reason).toBe("stage_error");
      expect(outcome.escalation?.details?.join("\n")).toContain("HEAD");
    });
  },
);
