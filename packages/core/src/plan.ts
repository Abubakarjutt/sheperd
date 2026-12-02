import { z } from "zod";
import { RewireError } from "./errors.js";

/** At most this many tasks in one plan. */
export const PLAN_TASK_LIMIT = 30;

/**
 * A plan (design decision #52): an ordered list of tasks, each one gated rewire run, chained on
 * one branch. The user approves the plan once; the tasks then run without pausing.
 */
export const PlanTask = z.object({
  title: z.string().min(1).max(200),
  /** The task text the task's run gets (after the plan's context). */
  body: z.string().min(1).max(16_000),
});
export type PlanTask = z.infer<typeof PlanTask>;

export const Plan = z.object({
  title: z.string().min(1).max(200),
  /** What every task shares: the goal, constraints, conventions. May be empty. */
  context: z.string().max(16_000),
  tasks: z.array(PlanTask).min(1).max(PLAN_TASK_LIMIT),
});
export type Plan = z.infer<typeof Plan>;

/** `## Task 3: Title`, `### Task 3. Title` (the Superpowers plan format) or `## Task: Title`. */
const TASK_HEADING = /^#{2,3}[ \t]+Task(?:[ \t]+\d+)?[ \t]*[:.][ \t]*(.+?)[ \t]*#*[ \t]*$/i;
const TITLE_HEADING = /^#[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})/;

const planInvalid = (why: string): RewireError =>
  new RewireError(
    "plan_invalid",
    `the plan cannot be read: ${why}`,
    "a plan is Markdown: an optional `# Title`, optional shared context, then one `## Task N: <title>` section per task",
  );

/**
 * Reads a Markdown plan: an optional `# Title`, the text before the first task (the shared
 * context), then one `## Task N: Title` (or `###`) section per task, whose body is that task's
 * text. Headings inside fenced code blocks are text. Throws `plan_invalid`.
 */
export function parsePlan(markdown: string, fallbackTitle = "Plan"): Plan {
  let title: string | undefined;
  const context: string[] = [];
  const tasks: Array<{ title: string; body: string[] }> = [];
  let fence: string | undefined;
  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const f = FENCE.exec(line)?.[1];
    if (f !== undefined) {
      if (fence === undefined) fence = f;
      else if (f[0] === fence[0] && f.length >= fence.length) fence = undefined;
    } else if (fence === undefined) {
      const task = TASK_HEADING.exec(line);
      if (task) {
        tasks.push({ title: (task[1] as string).trim(), body: [] });
        continue;
      }
      const top = TITLE_HEADING.exec(line);
      if (top && title === undefined && tasks.length === 0 && context.join("").trim() === "") {
        title = (top[1] as string).trim();
        continue;
      }
    }
    const current = tasks.at(-1);
    if (current) current.body.push(line);
    else context.push(line);
  }
  if (tasks.length === 0) throw planInvalid("it has no `## Task N: <title>` sections");
  if (tasks.length > PLAN_TASK_LIMIT) {
    throw planInvalid(`it has ${tasks.length} tasks; at most ${PLAN_TASK_LIMIT} are supported`);
  }
  const plan = {
    title: (title ?? fallbackTitle).slice(0, 200),
    context: context.join("\n").trim(),
    tasks: tasks.map((t, i) => {
      const body = t.body.join("\n").trim();
      if (body === "") throw planInvalid(`task ${i + 1} (${t.title}) has no text`);
      return { title: t.title.slice(0, 200), body };
    }),
  };
  const parsed = Plan.safeParse(plan);
  if (!parsed.success) {
    throw planInvalid(parsed.error.issues[0]?.message ?? "it does not match the plan format");
  }
  return parsed.data;
}

/** The plan as Markdown, in the format `parsePlan` reads. */
export function renderPlan(plan: Plan): string {
  const parts = [`# ${plan.title}`];
  if (plan.context !== "") parts.push(plan.context);
  plan.tasks.forEach((t, i) => {
    parts.push(`## Task ${i + 1}: ${t.title}\n\n${t.body}`);
  });
  return `${parts.join("\n\n")}\n`;
}
