import { expect, test } from "vitest";
import { PLAN_TASK_LIMIT, parsePlan, renderPlan } from "../src/plan.js";

test("reads the title, the shared context and each task section", () => {
  const p = parsePlan(
    "# Auth\n\nUse the existing session store.\n\n## Task 1: Login\n\nAdd POST /login.\n\n### Task 2. Logout\nAdd POST /logout.\n",
  );
  expect(p).toEqual({
    title: "Auth",
    context: "Use the existing session store.",
    tasks: [
      { title: "Login", body: "Add POST /login." },
      { title: "Logout", body: "Add POST /logout." },
    ],
  });
});

test("headings inside a fenced code block are task text, not tasks", () => {
  const p = parsePlan("## Task 1: Docs\n\nWrite:\n\n```md\n## Task 2: not a task\n```\n");
  expect(p.tasks).toHaveLength(1);
  expect(p.tasks[0]?.body).toContain("## Task 2: not a task");
});

test("no title uses the fallback; a plan round-trips through renderPlan", () => {
  const p = parsePlan("## Task: One\n\nDo one.\n", "from-file");
  expect(p.title).toBe("from-file");
  expect(parsePlan(renderPlan(p))).toEqual(p);
});

test("a plan without tasks, an empty task or too many tasks is plan_invalid", () => {
  expect(() => parsePlan("# Just notes\n\nNothing to do.\n")).toThrow(
    expect.objectContaining({ code: "plan_invalid" }),
  );
  expect(() => parsePlan("## Task 1: Empty\n\n## Task 2: Full\n\nx\n")).toThrow(/task 1 \(Empty\)/);
  const many = Array.from({ length: PLAN_TASK_LIMIT + 1 }, (_, i) => `## Task ${i + 1}: t\n\nx\n`);
  expect(() => parsePlan(many.join("\n"))).toThrow(/at most/);
});
