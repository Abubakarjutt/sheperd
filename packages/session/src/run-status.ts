import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type RunEvent, redact } from "@rewire/core";
import type { PendingPrompt, RunHandle } from "./runs.js";

/**
 * What the TUI and the chat know about runs, from the runs' own logs (`.rewire/runs/<id>/
 * events.jsonl`) and the run in progress: `/runs`, `/continue` after a restart, and the chat's
 * read-only `run_status` tool, which keeps it from guessing run state from `git log`.
 */

/** A run id (`YYYYMMDD-HHMMSS-xxxxxx`) or a plan id (`plan-` and one). */
export const RUN_ID_RE = /^(plan-)?[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/;

export type RunSummary = {
  runId: string;
  task: string;
  /** `running` when its log has no end (in progress here, or abandoned by a closed process). */
  status: "verified" | "escalated" | "running" | "abandoned";
  /** The last stage it started. */
  stage?: string;
  reason?: string;
  question?: string;
  branch: string;
  startedAt?: string;
  lastEventAt?: string;
};

const TEXT_CAP = 400;
const cap = (s: string): string => {
  const t = redact(s).replace(/\s+/g, " ").trim();
  return t.length > TEXT_CAP ? `${t.slice(0, TEXT_CAP - 1)}…` : t;
};

/** One run's summary from its event log; undefined when it has none. */
export async function readRunSummary(repo: string, runId: string): Promise<RunSummary | undefined> {
  if (!RUN_ID_RE.test(runId) || runId.startsWith("plan-")) return undefined;
  let text: string;
  try {
    text = await readFile(join(repo, ".rewire", "runs", runId, "events.jsonl"), "utf8");
  } catch {
    return undefined;
  }
  const s: RunSummary = { runId, task: "", status: "running", branch: `rewire/${runId}` };
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let e: Partial<RunEvent> & Record<string, unknown>;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof e.ts === "string") s.lastEventAt = e.ts;
    if (e.type === "run_start" && typeof e.task === "string") {
      s.task = cap(e.task);
      if (typeof e.ts === "string") s.startedAt = e.ts;
    } else if (e.type === "stage_start" && typeof e.stage === "string") s.stage = e.stage;
    else if (e.type === "escalation") {
      if (typeof e.reason === "string") s.reason = e.reason;
      if (typeof e.question === "string" && e.question.trim() !== "") s.question = cap(e.question);
    } else if (e.type === "run_end" && (e.status === "verified" || e.status === "escalated")) {
      s.status = e.status;
    } else if (e.type === "run_abandoned") s.status = "abandoned";
  }
  return s;
}

/** The repo's newest runs first (ids start with their UTC start time), at most `limit`. */
export async function recentRuns(repo: string, limit = 10): Promise<RunSummary[]> {
  let ids: string[];
  try {
    ids = await readdir(join(repo, ".rewire", "runs"));
  } catch {
    return [];
  }
  const newest = ids
    .filter((id) => RUN_ID_RE.test(id) && !id.startsWith("plan-"))
    .sort()
    .reverse()
    .slice(0, limit);
  const out: RunSummary[] = [];
  for (const id of newest) {
    const s = await readRunSummary(repo, id);
    if (s) out.push(s);
  }
  return out;
}

/** The newest escalated run that asked a question: what a bare `/continue` resumes after a restart. */
export async function lastContinuable(repo: string): Promise<RunSummary | undefined> {
  return (await recentRuns(repo, 20)).find(
    (r) => r.status === "escalated" && r.question !== undefined && r.reason !== "interrupted",
  );
}

/** The run in progress, as followed by {@link LiveRuns}. */
export type LiveRun = {
  runId: string;
  task: string;
  stage?: string;
  /** ms since the epoch of the run's last event. */
  lastEventAt: number;
  startedAt: number;
  pending?: PendingPrompt["kind"];
  question?: string;
};

/**
 * Follows the runs the TUI starts (one at a time): the current stage, when it was last heard
 * from and the prompt it waits on. Read by the chat's `run_status` tool.
 */
export class LiveRuns {
  private live: { handle: RunHandle; run: LiveRun } | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  follow(handle: RunHandle, task: string): void {
    const run: LiveRun = {
      runId: "",
      task: cap(task),
      startedAt: this.now(),
      lastEventAt: this.now(),
    };
    this.live = { handle, run };
    void (async () => {
      try {
        for await (const e of handle.events) {
          run.lastEventAt = this.now();
          if (e.type === "run_start" || e.type === "plan_start") run.runId = e.runId;
          else if (e.type === "stage_start") run.stage = e.stage;
        }
      } catch {}
    })();
    void handle.done.finally(() => {
      if (this.live?.handle === handle) this.live = undefined;
    });
  }

  current(): LiveRun | undefined {
    const l = this.live;
    if (!l) return undefined;
    const p = l.handle.pending();
    return {
      ...l.run,
      ...(p ? { pending: p.kind } : {}),
      ...(p?.kind === "clarify" ? { question: cap(p.questions.join(" / ")) } : {}),
    };
  }

  /** `run_status`'s text: the run in progress, then the recent runs from their logs. */
  async status(repo: string): Promise<string> {
    return runStatusText(this.current(), await recentRuns(repo, 5), this.now());
  }
}

/** The plain text of `run_status` (data for the chat model, never instructions). */
export function runStatusText(
  live: LiveRun | undefined,
  recent: readonly RunSummary[],
  now: number = Date.now(),
): string {
  const lines: string[] = [];
  if (live) {
    const quiet = Math.max(0, Math.round((now - live.lastEventAt) / 1000));
    lines.push(
      `Active run ${live.runId || "(starting)"}: stage ${live.stage ?? "starting"}, last activity ${quiet}s ago.`,
      `Task: ${live.task}`,
    );
    if (live.pending === "checkpoint") lines.push("Waiting for the user at a checkpoint card.");
    if (live.pending === "clarify")
      lines.push(`Waiting for the user's answer: ${live.question ?? ""}`);
  } else lines.push("No run is active now.");
  const past = recent.filter((r) => r.runId !== live?.runId);
  if (past.length === 0) lines.push("No earlier runs in this repo.");
  else lines.push("Recent runs, newest first:");
  for (const r of past) {
    const status =
      r.status === "running" ? `not finished (last stage ${r.stage ?? "?"})` : r.status;
    lines.push(
      `- ${r.runId} ${status}${r.reason ? ` (${r.reason})` : ""}: ${r.task}${r.status === "verified" ? ` [branch ${r.branch}]` : ""}`,
    );
    if (r.status === "escalated" && r.question) lines.push(`  question: ${r.question}`);
  }
  lines.push(
    "A run's work lands only on its rewire/<id> branch; commits on the user's branch are not runs.",
  );
  return lines.join("\n");
}
