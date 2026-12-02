import { RewireError } from "@rewire/core";
import { trustedGit } from "@rewire/sandbox";
import { RUN_ID_RE, readRunSummary } from "./run-status.js";

/**
 * `/diff` and `/merge` (and `rewire diff|merge`): a verified run's branch against the checked-out
 * branch. Git runs hardened (`trustedGit`: no hooks, no fsmonitor). A merge is never forced: it
 * needs a clean tree, and a conflicted merge is aborted.
 */

const branchOf = (runId: string): string => `rewire/${runId}`;

async function verifiedBranch(repo: string, runId: string): Promise<string> {
  if (!RUN_ID_RE.test(runId)) {
    throw new RewireError("run_not_found", `${runId} is not a run id`, "/runs lists the runs");
  }
  if (!runId.startsWith("plan-")) {
    const s = await readRunSummary(repo, runId);
    if (!s)
      throw new RewireError(
        "run_not_found",
        `no run ${runId} in this repo`,
        "/runs lists the runs",
      );
    if (s.status !== "verified") {
      throw new RewireError(
        "run_not_verified",
        `run ${runId} is ${s.status}: only a verified run's branch can be merged or diffed`,
      );
    }
  }
  const branch = branchOf(runId);
  const r = await trustedGit(repo, [
    "rev-parse",
    "--verify",
    "-q",
    `refs/heads/${branch}^{commit}`,
  ]);
  if (r.code !== 0) throw new RewireError("run_not_found", `the branch ${branch} is gone`);
  return branch;
}

/** The stat and patch of a verified run's branch since it left the checked-out branch. */
export async function runDiff(
  repo: string,
  runId: string,
): Promise<{ stat: string; patch: string }> {
  const branch = await verifiedBranch(repo, runId);
  const range = `HEAD...${branch}`;
  const stat = await trustedGit(repo, ["diff", "--stat", "--no-color", range]);
  const patch = await trustedGit(repo, ["diff", "--no-color", "--no-ext-diff", range]);
  if (stat.code !== 0 || patch.code !== 0) {
    throw new RewireError(
      "git_failed",
      `git diff ${range} failed: ${(stat.stderr || patch.stderr).trim()}`,
    );
  }
  return { stat: stat.stdout.trimEnd(), patch: patch.stdout };
}

/** Checks a merge can run now (verified run, clean tree); returns what it would merge into. */
export async function mergeCheck(
  repo: string,
  runId: string,
): Promise<{ branch: string; into: string }> {
  const branch = await verifiedBranch(repo, runId);
  const head = await trustedGit(repo, ["symbolic-ref", "--short", "-q", "HEAD"]);
  if (head.code !== 0) {
    throw new RewireError(
      "merge_refused",
      "HEAD is detached",
      "check out the branch to merge into",
    );
  }
  const st = await trustedGit(repo, ["status", "--porcelain", "--untracked-files=no"]);
  if (st.code !== 0 || st.stdout.trim() !== "") {
    throw new RewireError(
      "dirty_tree",
      "the working tree has uncommitted changes",
      "commit or stash them, then merge again",
    );
  }
  return { branch, into: head.stdout.trim() };
}

/** Merges a verified run's branch into the checked-out branch (fast-forward when it can). */
export async function mergeRun(repo: string, runId: string): Promise<string> {
  const { branch, into } = await mergeCheck(repo, runId);
  const r = await trustedGit(repo, ["merge", "--no-edit", branch]);
  if (r.code !== 0) {
    await trustedGit(repo, ["merge", "--abort"]);
    throw new RewireError(
      "merge_conflict",
      `merging ${branch} into ${into} failed; the merge was aborted and nothing changed`,
      `merge it yourself: git merge ${branch}`,
    );
  }
  return `merged ${branch} into ${into}`;
}
