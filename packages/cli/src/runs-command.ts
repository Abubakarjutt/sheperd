import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import { mergeCheck, mergeRun, recentRuns, runDiff } from "@rewire/session";
import { sanitize } from "./sanitize.js";

export const RUNS_USAGE = `usage:
  rewire runs [--repo <path>]            recent runs: status, stage and open question
  rewire diff <run-id> [--repo <path>]   a verified run's changes against your branch
  rewire merge <run-id> [--repo <path>]  merge a verified run's branch into yours (asks first;
                                         clean tree only, never forced)
`;

export type RunsIo = {
  stdout: Writable;
  stdin: Readable;
  cwd: string;
  /** A terminal is attached: `merge` asks only then, and refuses otherwise. */
  interactive: boolean;
  /** Test seam: the yes/no answer (default: a readline prompt). */
  confirm?: (question: string) => Promise<boolean>;
};

async function ask(io: RunsIo, question: string): Promise<boolean> {
  if (io.confirm) return io.confirm(question);
  const rl = createInterface({ input: io.stdin, output: io.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

/** `rewire runs|diff|merge`. Returns the exit code; errors throw (RewireError codes). */
export async function runsCommand(
  o: { command: "runs" | "diff" | "merge"; runId?: string; repo?: string | undefined },
  io: RunsIo,
): Promise<number> {
  const repo = resolve(io.cwd, o.repo ?? ".");
  if (o.command === "runs") {
    const list = await recentRuns(repo, 20);
    if (list.length === 0) io.stdout.write("no runs in this repo yet\n");
    for (const r of list) {
      io.stdout.write(
        `${r.runId}  ${r.status}${r.reason ? ` (${r.reason})` : ""}${r.status === "running" ? ` at ${r.stage ?? "start"}` : ""}  ${sanitize(r.task)}\n`,
      );
      if (r.status === "escalated" && r.question) {
        io.stdout.write(`    question: ${sanitize(r.question)}\n`);
      }
    }
    return 0;
  }
  const runId = o.runId as string;
  if (o.command === "diff") {
    const d = await runDiff(repo, runId);
    io.stdout.write(`${sanitize(d.stat)}\n\n${sanitize(d.patch)}`);
    return 0;
  }
  const m = await mergeCheck(repo, runId);
  if (!io.interactive) {
    io.stdout.write(`not merged: run rewire merge ${runId} in a terminal to confirm it\n`);
    return 1;
  }
  if (!(await ask(io, `Merge ${m.branch} into ${m.into}? [y/N] `))) {
    io.stdout.write("not merged\n");
    return 0;
  }
  io.stdout.write(`${await mergeRun(repo, runId)}\n`);
  return 0;
}
