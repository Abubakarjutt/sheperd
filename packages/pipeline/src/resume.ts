import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Contract, FrozenTestManifest, RewireError, RunEvent } from "@rewire/core";
import { trustedGit } from "@rewire/sandbox";

/**
 * Resuming an escalated run (design decision #45). What a run is worth keeping is what the user
 * already approved and what was frozen: the contract and the acceptance tests. A resumed run is a
 * new run that starts its worktree at the old run's frozen-tests commit, re-checks every frozen
 * file against the old manifest, skips the spec, the test writer and both checkpoints, and gives
 * the implementer the user's answer to the escalation question. Gates, review, the fix-loop
 * budget and the final commit checks are the same as for any run.
 */

export type Resumable = {
  runId: string;
  task: string;
  contract: Contract;
  manifest: FrozenTestManifest;
  /** The old run's frozen-tests commit: the new branch starts here. */
  frozenCommit: string;
  /** Its parent, the commit the old run started from: the base of every diff. */
  base: string;
  /** Why the old run escalated, and what it asked. */
  reason: string;
  question: string;
};

const RUN_ID = /^[A-Za-z0-9._-]+$/;
const FROZEN_TITLE = "rewire: frozen acceptance tests";

const notResumable = (id: string, why: string): RewireError =>
  new RewireError(
    "run_not_resumable",
    `run ${id} cannot be resumed: ${why}`,
    "start a new run with the task instead",
  );

async function git(repo: string, args: string[]): Promise<string | undefined> {
  const r = await trustedGit(repo, args);
  return r.code === 0 ? r.stdout.trim() : undefined;
}

/** Everything a resumed run needs from an escalated one, checked; throws `run_not_resumable`. */
export async function loadResumable(repo: string, runId: string): Promise<Resumable> {
  if (!RUN_ID.test(runId)) throw notResumable(runId, "not a run id");
  const dir = join(repo, ".rewire", "runs", runId);
  const read = async (name: string): Promise<string> => {
    try {
      return await readFile(join(dir, name), "utf8");
    } catch {
      throw notResumable(
        runId,
        `its ${name} is missing (it escalated before its tests were frozen, or it is not a run of this repo)`,
      );
    }
  };
  const events = (await read("events.jsonl"))
    .split("\n")
    .filter((l) => l.trim() !== "")
    .flatMap((l) => {
      try {
        const e = RunEvent.safeParse(JSON.parse(l));
        return e.success ? [e.data] : [];
      } catch {
        return [];
      }
    });
  const end = events.findLast((e) => e.type === "run_end");
  if (end?.type !== "run_end") throw notResumable(runId, "it has not ended");
  if (end.status !== "escalated") throw notResumable(runId, "it was verified");
  const start = events.find((e) => e.type === "run_start");
  const esc = events.findLast((e) => e.type === "escalation");
  const contract = Contract.safeParse(JSON.parse(await read("contract.json")));
  const manifest = FrozenTestManifest.safeParse(JSON.parse(await read("manifest.json")));
  if (!contract.success || !manifest.success) {
    throw notResumable(runId, "its contract or manifest does not parse");
  }
  // The tip of the run's branch is its frozen-tests commit until the final commit, which an
  // escalated run never makes.
  const branch = `refs/heads/rewire/${runId}`;
  const tip = await git(repo, ["rev-parse", "--verify", "-q", `${branch}^{commit}`]);
  if (tip === undefined) throw notResumable(runId, `its branch rewire/${runId} is gone`);
  const message = (await git(repo, ["log", "-1", "--format=%B", tip])) ?? "";
  if (!message.startsWith(FROZEN_TITLE) || !message.includes(`Rewire-Run: ${runId}`)) {
    throw notResumable(runId, "its branch does not end in its frozen-tests commit");
  }
  const base = await git(repo, ["rev-parse", "--verify", "-q", `${tip}^`]);
  if (base === undefined) throw notResumable(runId, "its frozen-tests commit has no parent");
  return {
    runId,
    task: start?.type === "run_start" ? start.task : contract.data.title,
    contract: contract.data,
    manifest: manifest.data,
    frozenCommit: tip,
    base,
    reason: esc?.type === "escalation" ? esc.reason : "unknown",
    question: esc?.type === "escalation" ? esc.question : "",
  };
}

/** The implementer's first feedback in a resumed run: the old question and the user's answer. */
export function resumeFeedback(r: Resumable, answer: string): string {
  const asked = r.question.trim() === "" ? "" : `It asked: ${r.question.trim()}\n`;
  return `This run continues run ${r.runId}, which escalated (${r.reason}) with these frozen tests and contract.\n${asked}The user answered, and this is a requirement:\n${answer.trim()}`;
}
