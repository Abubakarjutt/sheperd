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
 *
 * A run that stopped after its contract was approved (or accepted, with no contract checkpoint)
 * but before its tests were frozen resumes at the test writer: same contract, the user's answer
 * as a requirement for the tests, then freeze, implement and the rest. A run that ended without
 * a `run_end` because its process died (`run_abandoned`, #55) resumes like an escalated one.
 */

export type Resumable = {
  runId: string;
  task: string;
  contract: Contract;
  /** The frozen tests; absent when the run stopped before the freeze (resume at the test writer). */
  manifest?: FrozenTestManifest;
  /** The old run's frozen-tests commit (the new branch starts here); absent with `manifest`. */
  frozenCommit?: string;
  /** The commit the old run started from: the base of every diff. */
  base: string;
  /** Why the old run escalated, and what it asked. */
  reason: string;
  question: string;
};

const RUN_ID = /^[A-Za-z0-9._-]+$/;
const FROZEN_TITLE = "rewire: frozen acceptance tests";
/** Resumed runs followed back to the run that froze the tests. */
const CHAIN_MAX = 20;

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

/** A run's events, or undefined when its log cannot be read. Bad lines are skipped. */
async function readEvents(repo: string, runId: string): Promise<RunEvent[] | undefined> {
  let text: string;
  try {
    text = await readFile(join(repo, ".rewire", "runs", runId, "events.jsonl"), "utf8");
  } catch {
    return undefined;
  }
  return text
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
}

/** How a run ended: escalated, verified, abandoned (its process died) or not at all. */
function ending(events: RunEvent[]): "escalated" | "verified" | "abandoned" | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as RunEvent;
    if (e.type === "run_end") return e.status;
    if (e.type === "run_abandoned") return "abandoned";
  }
  return undefined;
}

/**
 * The run and the runs it resumed, newest first (`run_resumed.from`): a resumed run reuses its
 * origin's frozen-tests commit, whose trailer names the origin.
 */
async function chain(repo: string, runId: string, events: RunEvent[]): Promise<string[]> {
  const ids = [runId];
  let cur = events;
  while (ids.length < CHAIN_MAX) {
    const from = cur.find((e) => e.type === "run_resumed");
    if (from?.type !== "run_resumed" || !RUN_ID.test(from.from) || ids.includes(from.from)) break;
    ids.push(from.from);
    cur = (await readEvents(repo, from.from)) ?? [];
  }
  return ids;
}

/** The contract was approved at its checkpoint, or accepted with none (the test writer started). */
function contractApproved(events: RunEvent[]): boolean {
  const last = events.findLast((e) => e.type === "checkpoint" && e.kind === "contract");
  if (last !== undefined) return last.type === "checkpoint" && last.decision.action === "approve";
  // No contract checkpoint: the contract was accepted once the test writer started on it (a run
  // stopped while its checkpoint was still open has neither).
  return events.some((e) => e.type === "stage_start" && e.stage === "test-writer");
}

/** Everything a resumed run needs from an escalated one, checked; throws `run_not_resumable`. */
export async function loadResumable(repo: string, runId: string): Promise<Resumable> {
  if (!RUN_ID.test(runId)) throw notResumable(runId, "not a run id");
  const dir = join(repo, ".rewire", "runs", runId);
  const read = async (name: string): Promise<string | undefined> => {
    try {
      return await readFile(join(dir, name), "utf8");
    } catch {
      return undefined;
    }
  };
  const events = await readEvents(repo, runId);
  if (events === undefined) {
    throw notResumable(runId, "its events.jsonl is missing (it is not a run of this repo)");
  }
  const end = ending(events);
  if (end === undefined) throw notResumable(runId, "it has not ended");
  if (end === "verified") throw notResumable(runId, "it was verified");
  const start = events.find((e) => e.type === "run_start");
  const esc = events.findLast((e) => e.type === "escalation");
  const parse = <T>(
    text: string | undefined,
    schema: { safeParse(v: unknown): { success: boolean; data?: T } },
  ): T | undefined => {
    if (text === undefined) return undefined;
    try {
      const r = schema.safeParse(JSON.parse(text));
      return r.success ? r.data : undefined;
    } catch {
      return undefined;
    }
  };
  const contractText = await read("contract.json");
  if (contractText === undefined) {
    throw notResumable(runId, "its contract.json is missing (it stopped before its contract)");
  }
  const contract = parse<Contract>(contractText, Contract);
  if (contract === undefined) throw notResumable(runId, "its contract does not parse");
  const manifestText = await read("manifest.json");
  const manifest = parse<FrozenTestManifest>(manifestText, FrozenTestManifest);
  if (manifestText !== undefined && manifest === undefined) {
    throw notResumable(runId, "its manifest does not parse");
  }
  // The tip of the run's branch is its frozen-tests commit until the final commit, which an
  // escalated run never makes; before the freeze it is the commit the run started from.
  const branch = `refs/heads/rewire/${runId}`;
  const tip = await git(repo, ["rev-parse", "--verify", "-q", `${branch}^{commit}`]);
  if (tip === undefined) throw notResumable(runId, `its branch rewire/${runId} is gone`);
  const message = (await git(repo, ["log", "-1", "--format=%B", tip])) ?? "";
  const frozenTip = message.startsWith(FROZEN_TITLE);
  const reason =
    esc?.type === "escalation" ? esc.reason : end === "abandoned" ? "interrupted" : "unknown";
  const common = {
    runId,
    task: start?.type === "run_start" ? start.task : contract.title,
    contract,
    reason,
    question: esc?.type === "escalation" ? esc.question : "",
  };
  if (manifest !== undefined && frozenTip) {
    const ids = await chain(repo, runId, events);
    if (!ids.some((id) => message.includes(`Rewire-Run: ${id}`))) {
      throw notResumable(runId, "its branch does not end in its frozen-tests commit");
    }
    const base = await git(repo, ["rev-parse", "--verify", "-q", `${tip}^`]);
    if (base === undefined) throw notResumable(runId, "its frozen-tests commit has no parent");
    return { ...common, manifest, frozenCommit: tip, base };
  }
  if (frozenTip) throw notResumable(runId, "its frozen tests have no manifest");
  // Not frozen (or a manifest written before a freeze that never happened): resume at the test
  // writer, when the contract was approved.
  if (!contractApproved(events)) {
    throw notResumable(runId, "its contract was not approved");
  }
  return { ...common, base: tip };
}

/** The first feedback in a resumed run: the old question and the user's answer. */
export function resumeFeedback(r: Resumable, answer: string): string {
  const asked = r.question.trim() === "" ? "" : `It asked: ${r.question.trim()}\n`;
  const what = r.manifest
    ? "these frozen tests and contract"
    : "this contract (its tests were not frozen)";
  return `This run continues run ${r.runId}, which escalated (${r.reason}) with ${what}.\n${asked}The user answered, and this is a requirement:\n${answer.trim()}`;
}

/**
 * A run that escalated before its contract was approved (the spec stage asked a question, or the
 * user stopped at the contract) has nothing to resume: `/continue` on it runs the task again with
 * the user's answer as a requirement, so the new spec stage has what the old one lacked (#54:
 * seen live, re-proposing the same task only met the same question). Returns that task, or
 * undefined when the run is not such a run (it can be resumed, or it did not stop, or it is not a
 * run of this repo).
 */
export async function restartWithAnswer(
  repo: string,
  runId: string,
  answer: string,
): Promise<{ task: string; question: string } | undefined> {
  if (!RUN_ID.test(runId)) return undefined;
  const events = await readEvents(repo, runId);
  if (events === undefined) return undefined;
  // Frozen tests: a real resume (which reports why, if it cannot), never a restart.
  const frozen = await readFile(join(repo, ".rewire", "runs", runId, "manifest.json")).then(
    () => true,
    () => false,
  );
  if (frozen) return undefined;
  const resumable = await loadResumable(repo, runId).then(
    () => true,
    () => false,
  );
  if (resumable) return undefined;
  const end = ending(events);
  if (end !== "escalated" && end !== "abandoned") return undefined;
  const start = events.find((e) => e.type === "run_start");
  if (start?.type !== "run_start") return undefined;
  const esc = events.findLast((e) => e.type === "escalation");
  const question = esc?.type === "escalation" ? esc.question : "";
  const asked = question
    ? `It stopped with this question:\n${question}\n`
    : "It stopped with a question.\n";
  return {
    question,
    task: `${start.task}\n\nThis task ran before (run ${runId}). ${asked}The user answered, and this is a requirement:\n${answer.trim()}`,
  };
}
