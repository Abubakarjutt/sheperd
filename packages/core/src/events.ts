import { z } from "zod";
import { CheckpointDecision, CheckpointKind, Finding, GateResult, Verdict } from "./schemas.js";

const base = { runId: z.string(), ts: z.iso.datetime() };
const staged = { ...base, stage: z.string() };

export const RunEvent = z.discriminatedUnion("type", [
  z.object({ ...base, type: z.literal("run_start"), task: z.string(), repo: z.string() }),
  /**
   * This run continues escalated run `from` (design decision #45): its contract and frozen tests,
   * re-checked, with the user's answer to `reason`'s question. Right after `run_start`.
   */
  z.object({
    ...base,
    type: z.literal("run_resumed"),
    from: z.string(),
    reason: z.string(),
  }),
  z.object({ ...staged, type: z.literal("stage_start") }),
  z.object({ ...staged, type: z.literal("stage_end"), ok: z.boolean() }),
  z.object({
    ...staged,
    type: z.literal("tool_call"),
    tool: z.string(),
    isError: z.boolean(),
    summary: z.string(),
  }),
  /**
   * An agent stage replaced its oldest tool outputs with stubs before a model call (design
   * decision #42): `cleared` results this time, to fit `limit` tokens, set by the stage's
   * formula limit (`limit`), the usable share of the model's window (`window`), or what the model
   * can read within its reply timeout (`reading_time`, #46).
   */
  z.object({
    ...staged,
    type: z.literal("context_cleared"),
    cleared: z.number().int().positive(),
    limit: z.number().int().positive(),
    reason: z.enum(["limit", "window", "reading_time"]),
  }),
  /**
   * A model call of `role` failed in a way that may pass (a dropped request, a timeout, a rate
   * limit, a 5xx) and is sent again after `delayMs` (design decision #43). `attempt` counts retries.
   */
  z.object({
    ...base,
    type: z.literal("model_retry"),
    role: z.string(),
    attempt: z.number().int().positive(),
    code: z.string(),
    delayMs: z.number().int().nonnegative(),
  }),
  z.object({ ...staged, type: z.literal("gate_result"), result: GateResult }),
  z.object({ ...staged, type: z.literal("finding"), finding: Finding }),
  z.object({ ...staged, type: z.literal("verdict"), verdict: Verdict }),
  z.object({
    ...staged,
    type: z.literal("checkpoint"),
    kind: CheckpointKind,
    decision: CheckpointDecision,
  }),
  z.object({
    ...staged,
    type: z.literal("skill_loaded"),
    name: z.string(),
    source: z.enum(["user", "repo"]),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  /**
   * One web tool call (success or failure), for the audit trail. `query` (web_search) and `url`
   * (web_fetch: host and path, never the query string) are redacted; no API key is ever in it.
   * `bytes` is the UTF-8 size of the text returned to the model; `status` the HTTP status when
   * a page answered.
   */
  z.object({
    ...staged,
    type: z.literal("web_request"),
    tool: z.enum(["web_search", "web_fetch"]),
    backend: z.string().optional(),
    query: z.string().optional(),
    url: z.string().optional(),
    status: z.number().int().optional(),
    results: z.number().int().nonnegative().optional(),
    bytes: z.number().int().nonnegative(),
    ok: z.boolean(),
    error: z.string().optional(),
  }),
  /**
   * What the code navigation tools saved this run (once, before `run_end`, when they answered at
   * least once): per answer, the estimated tokens of a full read of the files it answered from
   * minus the answer's own, never negative; `calls` answers; `stages` the tokens per stage.
   */
  z.object({
    ...base,
    type: z.literal("tokens_saved"),
    tokens: z.number().int().nonnegative(),
    calls: z.number().int().nonnegative(),
    stages: z.record(z.string(), z.number().int().nonnegative()),
  }),
  /**
   * A stage stopped to ask the user (the spec stage's open questions) and is waiting on the
   * answers; `decided` is set when no one was there and the stage decided them itself.
   */
  z.object({
    ...staged,
    type: z.literal("clarification_asked"),
    questions: z.array(z.string()),
    decided: z.boolean().optional(),
  }),
  z.object({ ...base, type: z.literal("fix_round"), round: z.number(), score: z.number() }),
  z.object({
    ...base,
    type: z.literal("escalation"),
    reason: z.string(),
    question: z.string(),
  }),
  /**
   * Written later, by the next rewire to start in the repo (#55): this run never ended, because
   * its process did (a forced quit, a closed terminal, a crash). `lastEventTs` is when it was
   * last heard from; `pid` is the process that ran it, when known.
   */
  z.object({
    ...base,
    type: z.literal("run_abandoned"),
    lastEventTs: z.string(),
    pid: z.number().int().optional(),
  }),
  z.object({
    ...base,
    type: z.literal("run_end"),
    status: z.enum(["verified", "escalated"]),
    reportPath: z.string(),
  }),
  /**
   * Plan events (design decision #52). `runId` is the plan's id; each task's run emits its own
   * run events (with its own runId) between `plan_task_start` and `plan_task_end`.
   */
  z.object({
    ...base,
    type: z.literal("plan_start"),
    title: z.string(),
    tasks: z.array(z.string()),
    /** The task the plan starts (or resumes) at, 0-based. */
    from: z.number().int().nonnegative(),
  }),
  z.object({
    ...base,
    type: z.literal("plan_task_start"),
    index: z.number().int().nonnegative(),
    title: z.string(),
  }),
  z.object({
    ...base,
    type: z.literal("plan_task_end"),
    index: z.number().int().nonnegative(),
    taskRunId: z.string(),
    status: z.enum(["verified", "escalated"]),
  }),
  /** An ambiguity a task's spec stage met, decided by the model instead of asking the user. */
  z.object({
    ...base,
    type: z.literal("plan_ruling"),
    index: z.number().int().nonnegative(),
    question: z.string(),
    ruling: z.string(),
    why: z.string(),
    cost: z.string(),
  }),
  /** The whole-branch review after the last task: `round` 0 is the first review. */
  z.object({
    ...base,
    type: z.literal("plan_review"),
    round: z.number().int().nonnegative(),
    findings: z.number().int().nonnegative(),
  }),
  z.object({
    ...base,
    type: z.literal("plan_end"),
    status: z.enum(["verified", "escalated"]),
    branch: z.string(),
    reportPath: z.string(),
  }),
  /**
   * Auto-publish (design decision #53): a verified branch is being pushed to `remote`. `progress`
   * is a plan's branch pushed after one verified task, before the plan ends.
   */
  z.object({
    ...base,
    type: z.literal("publish_start"),
    branch: z.string(),
    remote: z.string(),
    progress: z.boolean(),
  }),
  /** What the publish did: pushed or not, the pull request, auto-merge, or why it failed. */
  z.object({
    ...base,
    type: z.literal("publish_end"),
    branch: z.string(),
    remote: z.string(),
    progress: z.boolean(),
    pushed: z.boolean(),
    prUrl: z.string().optional(),
    autoMerge: z.string().optional(),
    error: z.string().optional(),
  }),
]);
export type RunEvent = z.infer<typeof RunEvent>;
