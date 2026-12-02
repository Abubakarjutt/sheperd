import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunEvent } from "@rewire/core";
import { afterEach, expect, test } from "vitest";
import { loadResumable, restartWithAnswer } from "../src/index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

function repo(): { root: string; base: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rewire-resume-")));
  dirs.push(root);
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "a.ts"), "export {};\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "base");
  return { root, base: git(root, "rev-parse", "HEAD") };
}

const CONTRACT = {
  id: "c",
  title: "sum",
  criteria: [{ id: "AC-1", kind: "change", statement: "adds" }],
  nonGoals: [],
  affectedAreas: [],
  openQuestions: [],
};
const MANIFEST = { files: [{ path: "t.test.ts", sha256: "x" }], criteriaToTests: {} };
const ts = "2026-12-01T00:00:00.000Z";

function writeRun(
  root: string,
  runId: string,
  events: RunEvent[],
  files: { contract?: string; manifest?: string } = {},
): void {
  const dir = join(root, ".rewire", "runs", runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n"));
  if (files.contract !== undefined) writeFileSync(join(dir, "contract.json"), files.contract);
  if (files.manifest !== undefined) writeFileSync(join(dir, "manifest.json"), files.manifest);
}

const start = (runId: string): RunEvent => ({
  type: "run_start",
  runId,
  ts,
  task: "add sum",
  repo: "/r",
});
const escalated = (runId: string, reason = "red_check"): RunEvent[] => [
  { type: "escalation", runId, ts, reason, question: "how?" },
  { type: "run_end", runId, ts, status: "escalated", reportPath: "/r" },
];
const twStarted = (runId: string): RunEvent => ({
  type: "stage_start",
  runId,
  ts,
  stage: "test-writer",
});

/** The branch of `runId` at a frozen-tests commit naming `owner`. */
function frozenBranch(root: string, runId: string, owner = runId): string {
  git(root, "checkout", "-q", "-b", `rewire/${runId}`);
  writeFileSync(join(root, "t.test.ts"), "test\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "rewire: frozen acceptance tests", "-m", `Rewire-Run: ${owner}`);
  const tip = git(root, "rev-parse", "HEAD");
  git(root, "checkout", "-q", "main");
  return tip;
}

test("a run stopped after its contract was accepted resumes at the test writer", async () => {
  const { root, base } = repo();
  git(root, "branch", "rewire/r1");
  writeRun(root, "r1", [start("r1"), twStarted("r1"), ...escalated("r1")], {
    contract: JSON.stringify(CONTRACT),
  });
  const r = await loadResumable(root, "r1");
  expect(r.manifest).toBeUndefined();
  expect(r.frozenCommit).toBeUndefined();
  expect(r.base).toBe(base);
  expect(r.contract.title).toBe("sum");
  expect(await restartWithAnswer(root, "r1", "x")).toBeUndefined();
});

test("a contract stopped at its checkpoint is not resumed: the task runs again with the answer", async () => {
  const { root } = repo();
  git(root, "branch", "rewire/r1");
  writeRun(
    root,
    "r1",
    [
      start("r1"),
      {
        type: "checkpoint",
        runId: "r1",
        ts,
        stage: "spec",
        kind: "contract",
        decision: { action: "stop", note: "no" },
      },
      ...escalated("r1", "stopped_by_user"),
    ],
    { contract: JSON.stringify(CONTRACT) },
  );
  await expect(loadResumable(root, "r1")).rejects.toMatchObject({ code: "run_not_resumable" });
  expect((await restartWithAnswer(root, "r1", "use sqlite"))?.task).toContain("use sqlite");
});

test("a run that stopped at the tests checkpoint (manifest, no freeze) resumes at the test writer", async () => {
  const { root, base } = repo();
  git(root, "branch", "rewire/r1");
  writeRun(root, "r1", [start("r1"), twStarted("r1"), ...escalated("r1", "stopped_by_user")], {
    contract: JSON.stringify(CONTRACT),
    manifest: JSON.stringify(MANIFEST),
  });
  const r = await loadResumable(root, "r1");
  expect(r.frozenCommit).toBeUndefined();
  expect(r.base).toBe(base);
});

test("a resumed run can be resumed again: its frozen commit names the run it resumed", async () => {
  const { root, base } = repo();
  const tip = frozenBranch(root, "r1");
  git(root, "branch", "rewire/r2", tip);
  writeRun(root, "r1", [start("r1"), ...escalated("r1")], {
    contract: JSON.stringify(CONTRACT),
    manifest: JSON.stringify(MANIFEST),
  });
  writeRun(
    root,
    "r2",
    [
      start("r2"),
      { type: "run_resumed", runId: "r2", ts, from: "r1", reason: "budget" },
      ...escalated("r2"),
    ],
    { contract: JSON.stringify(CONTRACT), manifest: JSON.stringify(MANIFEST) },
  );
  const r = await loadResumable(root, "r2");
  expect(r.frozenCommit).toBe(tip);
  expect(r.base).toBe(base);
});

test("an abandoned run (its process died, no run_end) is resumable", async () => {
  const { root } = repo();
  const tip = frozenBranch(root, "r1");
  writeRun(root, "r1", [start("r1"), { type: "run_abandoned", runId: "r1", ts, lastEventTs: ts }], {
    contract: JSON.stringify(CONTRACT),
    manifest: JSON.stringify(MANIFEST),
  });
  const r = await loadResumable(root, "r1");
  expect(r.frozenCommit).toBe(tip);
  expect(r.reason).toBe("interrupted");
});

test("a corrupt event log line never throws from restartWithAnswer", async () => {
  const { root } = repo();
  const dir = join(root, ".rewire", "runs", "r1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "events.jsonl"),
    `${JSON.stringify(start("r1"))}\n{not json\n${escalated("r1")
      .map((e) => JSON.stringify(e))
      .join("\n")}\n`,
  );
  expect((await restartWithAnswer(root, "r1", "yes"))?.task).toContain("yes");
});
