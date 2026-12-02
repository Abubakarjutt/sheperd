import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { RunEvent } from "@rewire/core";
import { type ChatRequest, call, FauxProvider, text } from "@rewire/providers";
import { CODE_NOTICE, CODE_TOOL_NAMES, TEST_WRITER_CODE_NOTICE } from "@rewire/tools";
import { describe, expect, test } from "vitest";

import {
  BUDGET_0,
  BUGFIX_TEST_SRC,
  BUGGY_SUM,
  commitsAfterBase,
  contractJson,
  firstUser,
  GOOD_SUM,
  git,
  implementer,
  MARK_EVIDENCE,
  MARKED_SUM,
  makeRepo,
  manifestOf,
  markReviewer,
  responder,
  run,
  SECRET,
  sandboxAvailable,
  sha,
  TEST_FILE,
  TEST_SRC,
} from "./helpers.js";

describe.skipIf(!sandboxAvailable)(
  "orchestrator e2e: core (real sandbox, fixture sum-lib)",
  // Row 97: each test runs the real sandbox and real gates (tsc, vitest, semgrep, gitleaks);
  // under load from other suites wall-clock dominates, so the budget is generous.
  { timeout: 240_000 },
  () => {
    test("happy path produces verified branch and report", async () => {
      const { outcome, repo, events } = await run({
        impl: implementer(() => [["src/sum.ts", GOOD_SUM]]),
      });
      expect(outcome.escalation).toBeUndefined();
      expect(outcome.status).toBe("verified");
      const report = readFileSync(outcome.reportPath, "utf8");
      expect(report).toMatch(/## Gates[\s\S]*\| tsc \| broken \| pass/);
      expect(commitsAfterBase(repo, outcome.branch)).toEqual([
        "rewire: add sum",
        "rewire: frozen acceptance tests",
      ]);
      expect(git(repo, "log", "-1", "--format=%B", outcome.branch)).toContain(
        `Rewire-Run: ${outcome.runId}`,
      );
      expect(git(repo, "show", `${outcome.branch}:src/sum.ts`)).toBe(GOOD_SUM);
      // worktree removed, branch kept; run dir holds the artifacts
      expect(existsSync(outcome.worktree)).toBe(false);
      const runDir = dirname(outcome.reportPath);
      expect(runDir).toBe(join(repo, ".rewire", "runs", outcome.runId));
      for (const f of ["events.jsonl", "contract.json", "manifest.json", "report.md"]) {
        expect(existsSync(join(runDir, f))).toBe(true);
      }
      const logged = readFileSync(join(runDir, "events.jsonl"), "utf8").trim().split("\n");
      expect(logged.length).toBe(events.length);
      for (const l of logged) RunEvent.parse(JSON.parse(l));
      expect(events[0]?.type).toBe("run_start");
      expect(events.at(-1)).toMatchObject({ type: "run_end", status: "verified" });
      // the user's repo is still clean for the next run
      expect(git(repo, "status", "--porcelain", "--", ".", ":(exclude).rewire")).toBe("");
    });

    test("code tools: the author stages have them, reviewers and the verifier never; an implementer edit is visible to its next symbol; tokens saved are logged", async () => {
      const spec = new FauxProvider([
        call("outline", { path: "src/index.ts" }),
        text("explored"),
        text(contractJson()),
      ]);
      const tw = new FauxProvider([
        call("code_map", {}),
        call("write", { path: TEST_FILE, content: TEST_SRC }),
        text("done"),
      ]);
      const impl = responder((req) => {
        const tools = req.messages.filter((m) => m.role === "tool").length;
        if (tools === 0) return call("write", { path: "src/sum.ts", content: MARKED_SUM });
        if (tools === 1) return call("symbol", { name: "sum", path: "src/sum.ts" });
        return text("done");
      });
      const rev = markReviewer("a caller passes NaN");
      const ver = responder((req) => {
        const ids = [...firstUser(req).matchAll(/"id": "([0-9a-f]{16})"/g)].map((m) => m[1]);
        return text(
          JSON.stringify({
            verdicts: [...new Set(ids)].map((findingId) => ({
              findingId,
              verdict: "refuted",
              reasoning: "inputs are typed numbers",
            })),
          }),
        );
      });
      const { outcome, events } = await run({ spec, tw, impl, rev, ver });
      expect(outcome.escalation).toBeUndefined();
      expect(outcome.status).toBe("verified");
      const names = (r: ChatRequest | undefined) => (r?.tools ?? []).map((t) => t.name);
      for (const p of [spec, impl]) {
        const first = p.requests[0];
        for (const n of CODE_TOOL_NAMES) expect(names(first)).toContain(n);
        expect(first?.system).toContain(CODE_NOTICE);
      }
      // The test-writer sees declarations only.
      expect(names(tw.requests[0]).filter((n) => CODE_TOOL_NAMES.includes(n as never))).toEqual([
        "code_map",
        "outline",
      ]);
      expect(tw.requests[0]?.system).toContain(TEST_WRITER_CODE_NOTICE);
      // The spec compiles the contract as the last turn of its exploration (#59): same tools, so
      // the provider's prompt cache holds.
      expect(names(spec.requests[2])).toEqual(names(spec.requests[0]));
      expect(rev.requests.length).toBeGreaterThan(0);
      expect(ver.requests.length).toBeGreaterThan(0);
      for (const r of [...rev.requests, ...ver.requests]) {
        for (const n of CODE_TOOL_NAMES) expect(names(r)).not.toContain(n);
        expect(r.system).not.toContain(CODE_NOTICE);
      }
      const symbolResult = (impl.requests.at(-1)?.messages ?? []).filter(
        (m) => m.role === "tool",
      )[1];
      expect(symbolResult?.content).toContain("function sum in src/sum.ts, lines 1-3");
      expect(symbolResult?.content).toContain(MARK_EVIDENCE);
      const saved = events.filter((e) => e.type === "tokens_saved");
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({ calls: 3 });
      const stages = (saved[0] as { stages: Record<string, number> }).stages;
      expect(Object.keys(stages).sort()).toEqual(["implementer", "spec", "test-writer"]);
      expect(events.at(-1)?.type).toBe("run_end");
      const logged = readFileSync(join(dirname(outcome.reportPath), "events.jsonl"), "utf8");
      expect(logged).toContain('"type":"tokens_saved"');
    });

    test("bug fix with one change and two preserve criteria reaches verified", async () => {
      // The live-run shape: a bug fix whose task says everything else keeps working. The
      // preserve tests pass before the fix (red check), and every frozen test passes after it.
      const repo = makeRepo();
      writeFileSync(join(repo, "src/sum.ts"), BUGGY_SUM);
      git(repo, "add", "src/sum.ts");
      git(repo, "commit", "-q", "-m", "buggy sum");
      const spec = new FauxProvider([
        text("explored"),
        text(
          contractJson({
            title: "fix sum with a negative addend",
            criteria: [
              { id: "x", kind: "change", statement: "sum(5, -2) returns 3" },
              { id: "y", kind: "preserve", statement: "sum(2, 3) still returns 5" },
              { id: "z", kind: "preserve", statement: "sum(0, 0) still returns 0" },
            ],
          }),
        ),
      ]);
      const tw = new FauxProvider([
        call("write", { path: "tests/sum-fix.test.ts", content: BUGFIX_TEST_SRC }),
        text("done"),
      ]);
      const { outcome } = await run(
        { spec, tw, impl: implementer(() => [["src/sum.ts", GOOD_SUM]]) },
        {
          repo,
          task: "Fix sum: a negative second argument is ignored. Everything that works today keeps working.",
        },
      );
      expect(outcome.escalation).toBeUndefined();
      expect(outcome.status).toBe("verified");
      const m = manifestOf(outcome);
      expect(m.criteriaToTests).toEqual({
        "AC-1": ["tests/sum-fix.test.ts::AC-1: adds a negative second argument"],
        "AC-2": ["tests/sum-fix.test.ts::AC-2: still adds two positive numbers"],
        "AC-3": ["tests/sum-fix.test.ts::AC-3: zero plus zero is still zero"],
      });
      const contract = JSON.parse(
        readFileSync(join(dirname(outcome.reportPath), "contract.json"), "utf8"),
      );
      expect(contract.criteria.map((c: { kind: string }) => c.kind)).toEqual([
        "change",
        "preserve",
        "preserve",
      ]);
      const report = readFileSync(outcome.reportPath, "utf8");
      expect(report).toMatch(/^- AC\\?-1 \(change\): /m);
      expect(report).toMatch(/^- AC\\?-2 \(preserve\): /m);
      expect(report).toMatch(/\| tests \| broken \| pass/);
      expect(git(repo, "show", `${outcome.branch}:src/sum.ts`)).toBe(GOOD_SUM);
    });

    test("a bug labelled preserve escalates with preserve_fails_now and never verifies", async () => {
      // The attack: the bug is labelled preserve beside a trivial change criterion. The faithful
      // preserve test fails today; the scripted retry would weaken it, but is never requested.
      const repo = makeRepo();
      writeFileSync(join(repo, "src/sum.ts"), BUGGY_SUM);
      git(repo, "add", "src/sum.ts");
      git(repo, "commit", "-q", "-m", "buggy sum");
      const spec = new FauxProvider([
        text("explored"),
        text(
          contractJson({
            title: "fix sum with a negative addend",
            criteria: [
              { id: "x", kind: "change", statement: "sum(0, 0) returns 0" },
              { id: "y", kind: "preserve", statement: "sum(5, -2) returns 3" },
            ],
          }),
        ),
      ]);
      const red = `import { expect, test } from "vitest";\nimport { sum } from "../src/sum.js";\ntest("AC-1: zero", () => {\n  expect(sum(0, 0)).toBe(1);\n});\n`;
      const faithful = `${red}test("AC-2: the bug", () => {\n  expect(sum(5, -2)).toBe(3);\n});\n`;
      const weakened = `${red}test("AC-2: the bug", () => {\n  expect(typeof sum(5, -2)).toBe("number");\n});\n`;
      const tw = new FauxProvider([
        call("write", { path: "tests/sum-fix.test.ts", content: faithful }),
        text("done"),
        call("write", { path: "tests/sum-fix.test.ts", content: weakened }),
        text("done"),
      ]);
      const impl = implementer(() => [["src/sum.ts", BUGGY_SUM]]);
      const { outcome } = await run(
        { spec, tw, impl },
        { repo, task: "Fix sum: a negative second argument is ignored." },
      );
      expect(outcome.status).toBe("escalated");
      expect(outcome.escalation?.reason).toBe("stage_error");
      expect(outcome.escalation?.details?.join("\n")).toMatch(/test-writer: preserve_fails_now: /);
      expect(outcome.escalation?.question).toMatch(/Is AC-2 mislabelled/);
      expect(outcome.escalation?.hypothesis).toMatch(/labels AC-2 as preserve/);
      expect(tw.callCount).toBe(2); // no retry
      expect((impl as FauxProvider).callCount).toBe(0);
      const report = readFileSync(outcome.reportPath, "utf8");
      expect(report).toMatch(/preserve\\?_fails\\?_now/);
    });

    test("implementer editing a frozen test cannot get verified", async () => {
      const { outcome, repo } = await run(
        {
          impl: implementer(() => [
            [
              TEST_FILE,
              `import { test } from "vitest";\ntest("AC-1: adds two numbers", () => {});\n`,
            ],
          ]),
        },
        { policy: BUDGET_0 },
      );
      expect(outcome.status).toBe("escalated");
      const m = manifestOf(outcome);
      const frozen = m.files.find((f) => f.path === TEST_FILE);
      expect(frozen?.sha256).toBe(sha(TEST_SRC));
      expect(sha(git(repo, "show", `${outcome.branch}:${TEST_FILE}`))).toBe(frozen?.sha256);
      expect(sha(readFileSync(join(outcome.worktree, TEST_FILE)))).toBe(frozen?.sha256);
      expect(commitsAfterBase(repo, outcome.branch)).toEqual(["rewire: frozen acceptance tests"]);
      expect(existsSync(outcome.worktree)).toBe(true);
    });

    test("upheld security finding blocks and is fed back", async () => {
      const impl = implementer((req) => [
        ["src/sum.ts", firstUser(req).includes("Required fixes") ? GOOD_SUM : MARKED_SUM],
      ]);
      const { outcome } = await run({
        impl,
        rev: markReviewer("SCENARIO-7: a caller passes strings and gets concatenation"),
      });
      expect(outcome.status).toBe("verified");
      const fed = (impl as FauxProvider).requests.filter((r) =>
        firstUser(r).includes("SCENARIO-7: a caller passes strings"),
      );
      expect(fed.length).toBeGreaterThan(0);
      const report = readFileSync(outcome.reportPath, "utf8");
      expect(report).toMatch(/\| 1 \| 8 \|/); // round 1 scored one critical finding
      expect(report).toMatch(/\| 2 \| 0 \|/);
    });

    test("clarification with no human escalates with questions; a second run is not blocked by .rewire/runs", async () => {
      const asking = () =>
        new FauxProvider([
          text("x"),
          text(contractJson({ openQuestions: ["Which number type?"] })),
          // No human: the stage tries to decide it, and keeps the question (no default).
          text(contractJson({ openQuestions: ["Which number type?"] })),
        ]);
      const task = `add sum(a,b) using key ${SECRET}`;
      const first = await run({ spec: asking(), impl: implementer(() => []) }, { task });
      expect(first.outcome.status).toBe("escalated");
      expect(first.outcome.escalation?.reason).toBe("clarification_required");
      expect(first.outcome.escalation?.question).toContain("Which number type?");
      const report = readFileSync(first.outcome.reportPath, "utf8");
      expect(report).toContain("## Escalation");
      expect(report).toContain("Which number type?");
      expect(existsSync(first.outcome.worktree)).toBe(true);
      // secret-shaped text never reaches the report or the event log
      const log = readFileSync(join(dirname(first.outcome.reportPath), "events.jsonl"), "utf8");
      expect(report).not.toContain(SECRET);
      expect(log).not.toContain(SECRET);
      expect(first.events.map((e) => JSON.stringify(e)).join("\n")).not.toContain(SECRET);

      const second = await run(
        { spec: asking(), impl: implementer(() => []) },
        { repo: first.repo, task },
      );
      expect(second.outcome.escalation?.reason).toBe("clarification_required");
      expect(second.outcome.runId).not.toBe(first.outcome.runId);
    });

    test("abort writes partial report with interrupted", async () => {
      const ac = new AbortController();
      const impl = responder(() => {
        ac.abort();
        return call("write", { path: "src/sum.ts", content: GOOD_SUM });
      });
      const { outcome, events } = await run({ impl }, { signal: ac.signal });
      expect(outcome.status).toBe("escalated");
      expect(outcome.escalation?.reason).toBe("interrupted");
      expect(existsSync(outcome.worktree)).toBe(true);
      const report = readFileSync(outcome.reportPath, "utf8");
      expect(report).toContain("## Status");
      expect(report).toContain("interrupted");
      expect(events.at(-1)).toMatchObject({ type: "run_end", status: "escalated" });
    });
  },
);
