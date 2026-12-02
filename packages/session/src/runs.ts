import {
  type CheckpointDecision,
  type CheckpointKind,
  logEvent,
  type Plan,
  RewireError,
  type RunEvent,
  redact,
} from "@rewire/core";
import {
  type Checkpoint,
  type OutputConfig,
  type PipelineSeams,
  type PlanInput,
  type RoleRouting,
  type RunOutcome,
  type RunPipelineInput,
  restartWithAnswer,
  runPipeline,
  runPlan,
} from "@rewire/pipeline";
import type { Policy } from "@rewire/policy";
import type { ModelRef, OllamaTimeout, Provider } from "@rewire/providers";
import type { SkillSet } from "@rewire/skills";
import type { WebAccess } from "@rewire/tools";

export type PendingPrompt =
  | { kind: "checkpoint"; checkpoint: Checkpoint }
  | { kind: "clarify"; questions: string[] };

export type RunHandle = {
  /** Every event of the run, buffered from the start. Completes when `done` settles. */
  events: AsyncIterable<RunEvent>;
  /** The prompt waiting for the user, if any. Undefined once `done` has settled. */
  pending(): PendingPrompt | undefined;
  /**
   * Answer `p`. A checkpoint takes a `CheckpointDecision` (passed to the pipeline as given: it
   * validates and escalates `stage_error` on an invalid one). A clarification takes the answers,
   * or `null` to decline. Answering a prompt that is not the current one (stale, already
   * answered, or after the run ended) is a no-op that returns `false`. So is a value whose type
   * does not match the prompt kind (`null` or an array for a checkpoint; anything but a string
   * array or `null` for a clarification): the prompt stays pending and the run continues.
   * Returns `true` when the answer was accepted.
   */
  answer(p: PendingPrompt, value: CheckpointDecision | string[] | null): boolean;
  /** Abort the run (idempotent). `done` then resolves escalated/interrupted. */
  abort(): void;
  /** Never rejects: a thrown pipeline error becomes an escalated outcome. */
  done: Promise<RunOutcome>;
};

export type RunControllerOptions = {
  repo: string;
  routing: RoleRouting;
  providers: (ref: ModelRef) => Provider;
  /** Passed to the pipeline as `output` (models.toml `[output]`). */
  output?: OutputConfig;
  /** Passed to the pipeline as `ollamaTimeout` (its preflight smoke test). */
  ollamaTimeout?: OllamaTimeout;
  policy: Policy;
  /** For the author stages. The caller owns the set; the controller never disposes it. */
  skills?: SkillSet;
  /** Web access for the spec and implementer stages (policy still decides). */
  web?: WebAccess;
  /**
   * The AGENTS.md notes (`renderNotes` from @rewire/memory, design decision #50) as they are when
   * a run starts, for its author stages.
   */
  agentsNotes?: () => string;
  faux?: boolean;
  seams?: PipelineSeams;
  /** Test seam; defaults to `runPipeline`. */
  pipeline?: (input: RunPipelineInput) => Promise<RunOutcome>;
  /** Test seam; defaults to `runPlan`. */
  planner?: (input: PlanInput) => Promise<RunOutcome>;
  /** Auto-publish (design decision #53); the CLI's `autoPublisher`. */
  publish?: Publisher;
};

/**
 * Auto-publish (design decision #53). `outcome` pushes a verified run's or plan's branch (maybe
 * opening a pull request) and returns the outcome with `published` set; `progress` pushes a
 * plan's branch after each verified task. Both emit `publish_start`/`publish_end` and never throw.
 */
export type Publisher = {
  outcome(o: RunOutcome, emit: (e: RunEvent) => void): Promise<RunOutcome>;
  progress(planId: string, branch: string, emit: (e: RunEvent) => void): Promise<void>;
};

/**
 * Escalations a `/continue` answer resumes (the user's answer is what the run lacked): from its
 * frozen tests, or before the freeze as a restart with the answer (#54). The one set: the TUI's
 * `/continue` hint and the chat note both use {@link continuable}.
 */
export const RESUMABLE_REASONS: ReadonlySet<string> = new Set([
  "clarification_required",
  "no_progress",
  "oscillation",
  "budget",
  "dispute",
  "review_incomplete",
  "implementer_truncated",
  "stopped_by_user",
  "stage_error",
]);

/** True when `/continue <answer>` can resume this outcome: an escalated run (or plan) with a question. */
export function continuable(o: RunOutcome): boolean {
  if (o.status !== "escalated" || o.runId === "") return false;
  if (o.plan) return true;
  const esc = o.escalation;
  return esc !== undefined && esc.question.trim() !== "" && RESUMABLE_REASONS.has(esc.reason);
}

/** A plan's id (design decision #52): `/continue` on one resumes the plan, not a single run. */
export const isPlanId = (id: string): boolean => id.startsWith("plan-");

const ERROR_TEXT_CAP = 500;
const OVERLAP_TEXT = "a prompt is already pending for this run";

/**
 * A buffered event stream: every iterator sees every event from the start, then ends.
 * Lifetime: one stream per run (one `start`). The buffer holds only that run's events and is
 * freed with its handle; never share a stream across runs, or it grows without bound.
 */
class EventStream implements AsyncIterable<RunEvent> {
  private readonly buf: RunEvent[] = [];
  private ended = false;
  private waiters: Array<() => void> = [];

  push(e: RunEvent): void {
    if (this.ended) return;
    this.buf.push(e);
    this.wake();
  }

  end(): void {
    this.ended = true;
    this.wake();
  }

  private wake(): void {
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) w();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<RunEvent> {
    let i = 0;
    for (;;) {
      if (i < this.buf.length) {
        yield this.buf[i++] as RunEvent;
        continue;
      }
      if (this.ended) return;
      await new Promise<void>((r) => this.waiters.push(r));
    }
  }
}

type Slot = { prompt: PendingPrompt; settle: (v: unknown) => void };

/**
 * Starts one gated pipeline run at a time for the TUI. The pipeline's `checkpoint` and `ask`
 * callbacks become a `PendingPrompt` the UI shows and answers with `answer`; each pending prompt
 * has exactly one deferred, settled at most once. `abort()` ends the run as interrupted: the
 * pipeline races a pending checkpoint against the signal, and a pending clarification is
 * declined (`null`) so the spec stage returns and the pipeline sees the abort.
 *
 * Checkpoint payloads are passed through unchanged (unredacted, may contain NUL): the UI
 * sanitizes them before rendering.
 */
export class RunController {
  private active = false;

  constructor(private readonly opts: RunControllerOptions) {}

  /** True while a run's `done` has not settled. */
  running(): boolean {
    return this.active;
  }

  start(
    task: string,
    opts: {
      checkpoints: Set<CheckpointKind>;
      /**
       * Continue this escalated run with the user's answer (#45); a plan's id (`isPlanId`)
       * continues the stopped plan.
       */
      resume?: { runId: string; answer: string };
      /**
       * Run this plan (design decision #52), approved by the user: its tasks run without
       * checkpoints, and their open questions become rulings instead of prompts.
       */
      plan?: Plan;
    },
  ): RunHandle {
    if (this.active) {
      throw new RewireError(
        "run_in_progress",
        "a gated run is already in progress",
        "answer its prompt or abort it (Ctrl-C) before starting another",
      );
    }
    this.active = true;

    const ac = new AbortController();
    const stream = new EventStream();
    // Snapshot: a later /checkpoints change applies to the next run, not this one.
    const kinds: CheckpointKind[] = [...opts.checkpoints];
    let slot: Slot | undefined;
    let runId = "";

    const wait = <T>(prompt: PendingPrompt, onAbort: T): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        if (ac.signal.aborted) return resolve(onAbort);
        // The pipeline asks one thing at a time. If it ever overlapped, the new request fails
        // (fixed text) and the existing prompt stays pending and answerable: nothing is orphaned.
        if (slot !== undefined) return reject(new Error(OVERLAP_TEXT));
        slot = { prompt, settle: (v) => resolve(v as T) };
      });
    // Settle the current deferred once and clear it.
    const settle = (v: unknown): void => {
      const s = slot;
      slot = undefined;
      s?.settle(v);
    };
    const release = (): void => {
      // On abort a pending checkpoint has already lost the pipeline's race; `stop` only frees
      // the deferred. A pending clarification gets `null` (declined).
      settle(slot?.prompt.kind === "clarify" ? null : { action: "stop" });
    };

    const notes = this.opts.agentsNotes?.() ?? "";
    const input: RunPipelineInput = {
      task,
      repo: this.opts.repo,
      routing: this.opts.routing,
      providers: this.opts.providers,
      policy: this.opts.policy,
      signal: ac.signal,
      emit: (e) => {
        if (e.type === "run_start") runId = e.runId;
        stream.push(e);
      },
      ask: (questions) => wait<string[] | null>({ kind: "clarify", questions }, null),
      checkpoint: (checkpoint) =>
        wait<CheckpointDecision>({ kind: "checkpoint", checkpoint }, { action: "stop" }),
      checkpointKinds: kinds,
      ...(opts.resume ? { resume: opts.resume } : {}),
      ...(this.opts.skills ? { skills: this.opts.skills } : {}),
      ...(notes ? { agentsNotes: notes } : {}),
      ...(this.opts.web ? { web: this.opts.web } : {}),
      ...(this.opts.faux ? { faux: true } : {}),
      ...(this.opts.ollamaTimeout ? { ollamaTimeout: this.opts.ollamaTimeout } : {}),
      ...(this.opts.output ? { output: this.opts.output } : {}),
      ...(this.opts.seams ? { seams: this.opts.seams } : {}),
    };
    const pipeline = this.opts.pipeline ?? runPipeline;
    const planner = this.opts.planner ?? runPlan;
    const resumePlan = opts.resume && isPlanId(opts.resume.runId) ? opts.resume : undefined;
    const asPlan = (): Promise<RunOutcome> => {
      const {
        task: _task,
        ask: _ask,
        checkpoint: _checkpoint,
        checkpointKinds: _kinds,
        resume: _resume,
        ...rest
      } = input;
      return planner({
        ...rest,
        ...(resumePlan ? { resume: { planId: resumePlan.runId, answer: resumePlan.answer } } : {}),
        ...(opts.plan ? { plan: opts.plan } : {}),
        // The plan's own events carry the plan id; its tasks' runs carry theirs.
        emit: (e) => {
          if (e.type === "plan_start") runId = e.runId;
          stream.push(e);
        },
        ...(this.opts.pipeline ? { pipeline: this.opts.pipeline } : {}),
        ...(this.opts.publish
          ? {
              onProgress: (branch: string) =>
                (this.opts.publish as Publisher).progress(runId, branch, (e) => stream.push(e)),
            }
          : {}),
      });
    };

    const done = (async (): Promise<RunOutcome> => {
      try {
        const outcome = await Promise.resolve().then(async () => {
          if (opts.plan || resumePlan) return asPlan();
          // A run that stopped before its tests were frozen runs again with the answer (#54).
          const restart = opts.resume
            ? await restartWithAnswer(this.opts.repo, opts.resume.runId, opts.resume.answer)
            : undefined;
          if (restart) {
            const { resume: _resume, ...fresh } = input;
            return pipeline({ ...fresh, task: restart.task });
          }
          return pipeline(input);
        });
        if (outcome.status !== "verified" || !this.opts.publish || ac.signal.aborted) {
          return outcome;
        }
        return await this.opts.publish.outcome(outcome, (e) => stream.push(e));
      } catch (e) {
        return thrownOutcome(e, runId, ac.signal.aborted);
      } finally {
        release();
        stream.end();
        this.active = false;
      }
    })();

    return {
      events: stream,
      pending: () => slot?.prompt,
      answer: (p, value) => {
        if (slot === undefined || slot.prompt !== p) return false;
        // The user's decision at a pause (#55): which prompt, and what they chose (never text).
        logEvent("run_prompt_answer", {
          runId,
          prompt: p.kind === "checkpoint" ? p.checkpoint.kind : "clarify",
          answer:
            p.kind === "clarify"
              ? value === null
                ? "skipped"
                : "answered"
              : ((value as CheckpointDecision | null)?.action ?? "none"),
        });
        const fits =
          p.kind === "clarify"
            ? value === null || (Array.isArray(value) && value.every((a) => typeof a === "string"))
            : typeof value === "object" && value !== null && !Array.isArray(value);
        if (!fits) return false;
        settle(value);
        return true;
      },
      abort: () => {
        if (ac.signal.aborted) return;
        ac.abort();
        release();
      },
      done,
    };
  }
}

function thrownOutcome(e: unknown, runId: string, aborted: boolean): RunOutcome {
  const raw =
    e instanceof RewireError
      ? `${e.code}: ${e.message}`
      : e instanceof Error
        ? `internal_error: ${e.message}`
        : `internal_error: ${String(e)}`;
  const detail = redact(raw).slice(0, ERROR_TEXT_CAP);
  return {
    runId,
    status: "escalated",
    branch: "",
    worktree: "",
    reportPath: "",
    escalation: {
      reason: aborted ? "interrupted" : "stage_error",
      tried: [],
      unresolved: [],
      hypothesis: "The run stopped on an unexpected error; no report was written.",
      // No question: nothing for the user to answer, so no `/continue` is offered (it would only
      // meet the same error), and the chat is not told to ask one.
      question: "",
      details: [detail],
    },
  };
}

/**
 * The chat-history note added after a run: status, branch or escalation reason, the question,
 * and the report path. Not sanitized: the UI does that before rendering.
 */
export function outcomeMessage(o: RunOutcome): string {
  if (o.plan) return planMessage(o, o.plan);
  const id = o.runId ? ` ${o.runId}` : "";
  const report = o.reportPath ? `Report: ${o.reportPath}` : "Report: none (no report was written)";
  if (o.status === "verified") {
    return [
      `Run${id} verified.`,
      `The task is done: committed to ${o.branch} (your checkout is unchanged; merge it when you have read the report).`,
      `Branch: ${o.branch}`,
      ...publishLines(o),
      report,
    ].join("\n");
  }
  const esc = o.escalation;
  const lines = [
    `Run${id} escalated (${esc?.reason ?? "unknown"}).`,
    `The task is NOT done: the run stopped${esc?.reason === "interrupted" ? " because you interrupted it" : " before a verified result"}, and nothing reached your branch.`,
  ];
  if (esc?.question) lines.push(`Question: ${esc.question}`);
  // The run keeps its work and its question (#45): an answer resumes it; re-running the same task
  // starts over and meets the same question (#54, seen live).
  if (continuable(o)) {
    lines.push(
      `Answer it with /continue ${o.runId} <your answer>; running the same task again would ask the same question.`,
    );
  }
  // With no report, the error text (already redacted and capped) exists only here.
  const detail = esc?.details?.[0];
  if (!o.reportPath && detail) lines.push(`Error: ${detail}`);
  lines.push(report);
  return lines.join("\n");
}

function planMessage(o: RunOutcome, p: NonNullable<RunOutcome["plan"]>): string {
  const report = o.reportPath ? `Report: ${o.reportPath}` : "Report: none";
  if (o.status === "verified") {
    return [
      `Plan ${o.runId} verified: ${p.total} of ${p.total} tasks and the whole-branch review.`,
      `Branch: ${o.branch}`,
      ...publishLines(o),
      report,
    ].join("\n");
  }
  const esc = o.escalation;
  const lines = [
    `Plan ${o.runId} stopped (${esc?.reason ?? "unknown"}) after ${p.done} of ${p.total} verified tasks.`,
  ];
  if (esc?.question) lines.push(`Question: ${esc.question}`);
  lines.push(`Branch so far: ${o.branch}`, report);
  return lines.join("\n");
}

/** What auto-publish (#53) did with a verified branch, one fact per line; none when it was off. */
export function publishLines(o: RunOutcome): string[] {
  const p = o.published;
  if (!p) return [];
  const lines: string[] = [];
  if (p.pushed) lines.push(`Pushed: ${o.branch} to ${p.remote}`);
  if (p.prUrl) lines.push(`Pull request: ${p.prUrl}`);
  if (p.autoMerge === "on") lines.push("Auto-merge: on (merges when the required checks pass)");
  else if (p.autoMerge) lines.push(`Auto-merge: ${p.autoMerge}`);
  if (p.error) {
    lines.push(`Not published: ${p.error}`);
    if (!p.pushed && p.remote) lines.push(`Push it yourself: git push ${p.remote} ${o.branch}`);
  }
  return lines;
}
