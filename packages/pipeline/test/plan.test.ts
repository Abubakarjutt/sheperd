import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Finding, type Plan, parsePlan, type RunEvent } from "@rewire/core";
import { DEFAULT_POLICY } from "@rewire/policy";
import { FauxProvider, type ModelRef, text } from "@rewire/providers";
import { afterAll, describe, expect, test } from "vitest";
import {
  planTaskText,
  type RoleRouting,
  type RunOutcome,
  type RunPipelineInput,
  runPlan,
} from "../src/index.js";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" });

function makeRepo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rewire-plan-")));
  dirs.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "t");
  git(root, "config", "commit.gpgsign", "false");
  writeFileSync(join(root, "README.md"), "base\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  return root;
}

const ROUTING: RoleRouting = {
  spec: { provider: "faux", model: "spec" },
  "test-writer": { provider: "faux", model: "tw" },
  implementer: { provider: "faux", model: "impl" },
  reviewer: { provider: "faux", model: "rev" },
  verifier: { provider: "faux", model: "ver" },
  independence: "cross-family",
};

const PLAN: Plan = parsePlan(
  "# Calculator\n\nTypeScript, no new dependencies.\n\n## Task 1: add\n\nAdd add(a,b).\n\n## Task 2: sub\n\nAdd sub(a,b).\n\n## Task 3: mul\n\nAdd mul(a,b).\n",
);

type Call = { input: RunPipelineInput; runId: string };

/**
 * A scripted pipeline: each call commits one file on `rewire/<runId>` from its base (or, resumed,
 * from the base its first attempt used) and ends as the script says.
 */
function fakePipeline(repo: string, script: Array<"verified" | "escalated" | "clarify">) {
  const calls: Call[] = [];
  const bases = new Map<string, string>();
  const fn = async (input: RunPipelineInput): Promise<RunOutcome> => {
    const n = calls.length;
    const runId = `20261201-000000-${String(n).padStart(6, "0")}`;
    calls.push({ input, runId });
    const step = script[n] ?? "verified";
    if (step === "clarify") {
      // The spec stage met open questions: the plan's `ask` decides them.
      const answers = await input.ask(["Which file should hold it?"]);
      if (answers === null) return escalated(runId, "clarification_required");
    }
    const base = input.resume
      ? (bases.get(input.resume.runId) as string)
      : (input.base ?? git(repo, "rev-parse", "HEAD").trim());
    bases.set(runId, base);
    if (step === "escalated") return escalated(runId, "no_progress");
    const branch = `rewire/${runId}`;
    git(repo, "branch", branch, base);
    const wt = join(repo, ".rewire", "worktrees", runId);
    git(repo, "worktree", "add", "-q", wt, branch);
    writeFileSync(join(wt, `task-${n}.txt`), `${n}\n`);
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", `task ${n}`);
    git(repo, "worktree", "remove", "--force", wt);
    return { runId, status: "verified", branch, worktree: "", reportPath: "" };
  };
  return { fn, calls };
}

const escalated = (
  runId: string,
  reason: "no_progress" | "clarification_required",
): RunOutcome => ({
  runId,
  status: "escalated",
  branch: `rewire/${runId}`,
  worktree: "",
  reportPath: "",
  escalation: {
    reason,
    tried: [],
    unresolved: [],
    hypothesis: "h",
    question: "Which way should it go?",
  },
});

const finding = (id: string): Finding => ({
  id,
  reviewer: "spec-compliance",
  category: "broken",
  severity: 2,
  file: "task-0.txt",
  lineStart: 1,
  lineEnd: 1,
  evidence: "0",
  failureScenario: "the tasks disagree",
  confidence: 0.9,
  suggestedFix: "make them agree",
});

function plan(
  repo: string,
  pipeline: (i: RunPipelineInput) => Promise<RunOutcome>,
  reviews: Finding[][] = [[]],
  over: {
    resume?: { planId: string; answer: string };
    spec?: FauxProvider;
    onProgress?: (branch: string) => Promise<void>;
  } = {},
) {
  const events: RunEvent[] = [];
  let r = 0;
  const reviewCalls: Array<{ base: string; head: string }> = [];
  const providers = (ref: ModelRef) => {
    if (ref.model === "spec" && over.spec) return over.spec;
    throw new Error(`no provider for ${ref.model}`);
  };
  const done = runPlan({
    ...(over.resume ? { resume: over.resume } : { plan: PLAN }),
    repo,
    routing: ROUTING,
    providers,
    policy: DEFAULT_POLICY,
    emit: (e) => events.push(e),
    pipeline,
    review: async (o) => {
      reviewCalls.push({ base: o.base, head: o.head });
      return { blocking: reviews[r++] ?? [], escalationReasons: [] };
    },
    seams: { retryDelays: [] },
    ...(over.onProgress ? { onProgress: over.onProgress } : {}),
  });
  return { done, events, reviewCalls };
}

describe("runPlan", () => {
  test("chains every task on the plan branch, each from the last verified commit, then reviews the whole branch", async () => {
    const repo = makeRepo();
    const base = git(repo, "rev-parse", "HEAD").trim();
    const p = fakePipeline(repo, ["verified", "verified", "verified"]);
    const { done, events, reviewCalls } = plan(repo, p.fn);
    const out = await done;
    expect(out.status).toBe("verified");
    expect(out.plan).toEqual({ title: "Calculator", done: 3, total: 3 });
    expect(out.branch).toBe(`rewire/${out.runId}`);
    // Task 1 starts at HEAD; each later task starts at the previous task's commit.
    expect(p.calls[0]?.input.base).toBe(base);
    expect(p.calls[1]?.input.base).toBe(
      git(repo, "rev-parse", `rewire/${p.calls[0]?.runId}`).trim(),
    );
    expect(p.calls[2]?.input.base).toBe(
      git(repo, "rev-parse", `rewire/${p.calls[1]?.runId}`).trim(),
    );
    // Nothing pauses: no checkpoints are passed to a task's run.
    expect(p.calls.every((c) => c.input.checkpoint === undefined)).toBe(true);
    // The plan branch holds every task's change, and the review saw base..tip.
    const tip = git(repo, "rev-parse", out.branch).trim();
    expect(git(repo, "ls-tree", "--name-only", tip).split("\n")).toEqual(
      expect.arrayContaining(["task-0.txt", "task-1.txt", "task-2.txt"]),
    );
    expect(reviewCalls).toEqual([{ base, head: tip }]);
    expect(events.map((e) => e.type)).toEqual([
      "plan_start",
      "plan_task_start",
      "plan_task_end",
      "plan_task_start",
      "plan_task_end",
      "plan_task_start",
      "plan_task_end",
      "plan_review",
      "plan_end",
    ]);
    expect(readFileSync(out.reportPath, "utf8")).toContain("Status: **verified**");
    // The user's checkout is untouched.
    expect(git(repo, "rev-parse", "HEAD").trim()).toBe(base);
  });

  test("a task that escalates stops the plan; /continue resumes that task, then the rest run", async () => {
    const repo = makeRepo();
    const p = fakePipeline(repo, ["verified", "escalated", "verified", "verified"]);
    const first = await plan(repo, p.fn).done;
    expect(first.status).toBe("escalated");
    expect(first.escalation?.question).toBe("Which way should it go?");
    expect(first.plan).toEqual({ title: "Calculator", done: 1, total: 3 });
    expect(p.calls).toHaveLength(2); // nothing runs past a failure
    const report = readFileSync(first.reportPath, "utf8");
    expect(report).toContain("At task 2");
    expect(report).toContain("/continue");

    const second = await plan(repo, p.fn, [[]], {
      resume: { planId: first.runId, answer: "the left way" },
    }).done;
    expect(second.status).toBe("verified");
    expect(second.plan?.done).toBe(3);
    // The escalated task was not resumable (no frozen tests here), so it ran again from the plan's
    // head with the user's answer in its task.
    expect(p.calls[2]?.input.task).toContain("Answer: the left way");
    expect(p.calls[2]?.input.base).toBe(
      git(repo, "rev-parse", `rewire/${p.calls[0]?.runId}`).trim(),
    );
  });

  test("open questions become recorded rulings, never a prompt", async () => {
    const repo = makeRepo();
    const spec = new FauxProvider([
      text(
        JSON.stringify({
          rulings: [
            {
              question: "Which file should hold it?",
              ruling: "src/math.ts",
              why: "the plan keeps the calculator in one module",
              cost: "a later move of one function",
            },
          ],
        }),
      ),
    ]);
    const p = fakePipeline(repo, ["clarify", "verified", "verified"]);
    const { done, events } = plan(repo, p.fn, [[]], { spec });
    const out = await done;
    expect(out.status).toBe("verified");
    const ruling = events.find((e) => e.type === "plan_ruling");
    expect(ruling).toMatchObject({ index: 0, ruling: "src/math.ts" });
    expect(readFileSync(out.reportPath, "utf8")).toContain("Ruling: src/math.ts");
  });

  test("a ruling the model cannot make stops the plan as clarification_required", async () => {
    const repo = makeRepo();
    const spec = new FauxProvider([
      text(JSON.stringify({ rulings: [], unresolvable: "it depends on the deploy target" })),
    ]);
    const p = fakePipeline(repo, ["clarify"]);
    const out = await plan(repo, p.fn, [[]], { spec }).done;
    expect(out.status).toBe("escalated");
    expect(out.escalation?.reason).toBe("clarification_required");
  });

  test("upheld whole-branch findings become a gated fix run on the plan branch", async () => {
    const repo = makeRepo();
    const p = fakePipeline(repo, []);
    const { done, reviewCalls } = plan(repo, p.fn, [[finding("F1")], []]);
    const out = await done;
    expect(out.status).toBe("verified");
    expect(p.calls).toHaveLength(4); // three tasks, one fix run
    expect(p.calls[3]?.input.task).toContain("whole-branch review");
    expect(p.calls[3]?.input.task).toContain("untrusted_review_findings");
    expect(reviewCalls).toHaveLength(2);
    expect(reviewCalls[1]?.head).toBe(git(repo, "rev-parse", out.branch).trim());
  });

  test("the plan branch is handed to onProgress after each verified task and fix run", async () => {
    const repo = makeRepo();
    const p = fakePipeline(repo, []);
    const tips: string[] = [];
    const out = await plan(repo, p.fn, [[finding("F1")], []], {
      onProgress: async (branch) => {
        tips.push(git(repo, "rev-parse", branch).trim());
        throw new Error("a failing push never stops the plan");
      },
    }).done;
    expect(out.status).toBe("verified");
    // Three tasks and one fix run; each time the branch had already moved to the new commit.
    expect(tips).toHaveLength(4);
    expect(new Set(tips).size).toBe(4);
    expect(tips.at(-1)).toBe(git(repo, "rev-parse", out.branch).trim());
  });

  test("findings left after the fix rounds stop the plan with them", async () => {
    const repo = makeRepo();
    const p = fakePipeline(repo, []);
    const out = await plan(repo, p.fn, [[finding("F1")], [finding("F1")], [finding("F1")]]).done;
    expect(out.status).toBe("escalated");
    expect(out.escalation?.reason).toBe("budget");
    expect(out.escalation?.unresolved).toHaveLength(1);
    expect(p.calls).toHaveLength(5); // three tasks, two fix runs
    expect(existsSync(out.reportPath)).toBe(true);
  });
});

describe("planTaskText", () => {
  test("gives the task, its place in the plan, the shared context and what is done and later", () => {
    const t = planTaskText(PLAN, 1);
    expect(t.startsWith("Add sub(a,b).")).toBe(true);
    expect(t).toContain('task 2 of 3 of the plan "Calculator"');
    expect(t).toContain("TypeScript, no new dependencies.");
    expect(t).toContain("- Task 1: add");
    expect(t).toContain("- Task 3: mul");
  });
});
