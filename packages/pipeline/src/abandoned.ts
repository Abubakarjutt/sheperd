import { appendFile, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { logEvent, type RunEvent } from "@rewire/core";

/**
 * Runs whose process ended without ending them (#55). A run writes `process.json` (its pid and
 * host) when it starts; the next rewire to start in the repo finds runs with no `run_end` whose
 * process is gone, appends a `run_abandoned` event to their log (so each is reported once) and
 * says so, with the worktree and branch left behind. A run from before `process.json` existed
 * counts as abandoned once its log has been silent for `STALE_MS`.
 */

export const PROCESS_FILE = "process.json";
const STALE_MS = 6 * 3600_000;
const RUN_ID = /^[A-Za-z0-9._-]+$/;

export type AbandonedRun = { runId: string; lastEventTs: string; worktree: string; branch: string };

/** Records this process as the one running `runDir`'s run. Never throws. */
export async function writeRunProcess(runDir: string): Promise<void> {
  try {
    await writeFile(
      join(runDir, PROCESS_FILE),
      `${JSON.stringify({ pid: process.pid, host: hostname(), startedAt: new Date().toISOString() })}\n`,
    );
  } catch {}
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * True when the process recorded in `dir/process.json` is gone (this host, pid no longer
 * alive), or, with no such file, when `fallback` has been silent for `STALE_MS`. False when it
 * may still be running or runs on another host. Never throws.
 */
export async function processGone(dir: string, fallback: string): Promise<boolean> {
  try {
    const p = JSON.parse(await readFile(join(dir, PROCESS_FILE), "utf8")) as {
      pid?: unknown;
      host?: unknown;
    };
    if (p.host !== hostname() || typeof p.pid !== "number") return false;
    return !alive(p.pid);
  } catch {
    try {
      return Date.now() - (await stat(fallback)).mtimeMs > STALE_MS;
    } catch {
      return false;
    }
  }
}

/** Finds, marks and returns the repo's abandoned runs. Never throws. */
export async function markAbandonedRuns(repo: string): Promise<AbandonedRun[]> {
  const runs = join(repo, ".rewire", "runs");
  let ids: string[];
  try {
    ids = await readdir(runs);
  } catch {
    return [];
  }
  const out: AbandonedRun[] = [];
  for (const runId of ids) {
    if (!RUN_ID.test(runId)) continue;
    const dir = join(runs, runId);
    const file = join(dir, "events.jsonl");
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    const lines = text.split("\n").filter((l) => l.trim() !== "");
    let ended = false;
    let lastEventTs = "";
    for (const l of lines) {
      try {
        const e = JSON.parse(l) as { type?: unknown; ts?: unknown };
        if (e.type === "run_end" || e.type === "run_abandoned") ended = true;
        if (typeof e.ts === "string") lastEventTs = e.ts;
      } catch {}
    }
    if (ended) continue;
    let pid: number | undefined;
    let gone: boolean;
    try {
      const p = JSON.parse(await readFile(join(dir, PROCESS_FILE), "utf8")) as {
        pid?: unknown;
        host?: unknown;
      };
      pid = typeof p.pid === "number" ? p.pid : undefined;
      // Another machine's run (a shared folder) is not ours to judge.
      if (p.host !== hostname() || pid === undefined) continue;
      gone = !alive(pid);
    } catch {
      try {
        gone = Date.now() - (await stat(file)).mtimeMs > STALE_MS;
      } catch {
        continue;
      }
    }
    if (!gone) continue;
    const e: RunEvent = {
      type: "run_abandoned",
      runId,
      ts: new Date().toISOString(),
      lastEventTs,
      ...(pid !== undefined ? { pid } : {}),
    };
    try {
      await appendFile(file, `${JSON.stringify(e)}\n`);
    } catch {
      continue;
    }
    logEvent("run_abandoned", {
      runId,
      lastEventTs,
      ...(pid !== undefined ? { runPid: pid } : {}),
    });
    out.push({
      runId,
      lastEventTs,
      worktree: join(repo, ".rewire", "worktrees", runId),
      branch: `rewire/${runId}`,
    });
  }
  return out;
}

/** The warning lines for abandoned runs. */
export function abandonedLines(runs: readonly AbandonedRun[]): string[] {
  return runs.map(
    (r) =>
      `run ${r.runId} stopped without finishing (last heard from ${r.lastEventTs || "unknown"}; its rewire process ended: a forced quit, a closed terminal or a crash). Its worktree and branch are kept; remove them with: git worktree remove --force ${r.worktree} && git branch -D ${r.branch}`,
  );
}
