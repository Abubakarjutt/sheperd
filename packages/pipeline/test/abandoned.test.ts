import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { abandonedLines, markAbandonedRuns, restartWithAnswer } from "../src/index.js";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const repo = (): string => {
  const d = mkdtempSync(join(tmpdir(), "rewire-aband-"));
  dirs.push(d);
  return d;
};
const ts = "2026-12-01T19:49:28.368Z";
function run(
  r: string,
  id: string,
  events: object[],
  proc?: { pid: number; host?: string },
  files: Record<string, string> = {},
): string {
  const dir = join(r, ".rewire", "runs", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "events.jsonl"), events.map((e) => `${JSON.stringify(e)}\n`).join(""));
  if (proc) {
    writeFileSync(
      join(dir, "process.json"),
      JSON.stringify({ pid: proc.pid, host: proc.host ?? hostname() }),
    );
  }
  for (const [n, t] of Object.entries(files)) writeFileSync(join(dir, n), t);
  return dir;
}
const start = (id: string) => ({ type: "run_start", runId: id, ts, task: "do it", repo: "/r" });

describe("markAbandonedRuns", () => {
  test("a run with no end whose process is gone is marked once; live, ended and foreign runs are not", async () => {
    const r = repo();
    const dead = run(
      r,
      "dead",
      [start("dead"), { type: "stage_start", runId: "dead", ts, stage: "spec" }],
      {
        pid: 2 ** 22 + 12345,
      },
    );
    run(r, "live", [start("live")], { pid: process.pid });
    run(
      r,
      "done",
      [start("done"), { type: "run_end", runId: "done", ts, status: "verified", reportPath: "" }],
      {
        pid: 2 ** 22 + 1,
      },
    );
    run(r, "other-host", [start("other-host")], { pid: 2 ** 22 + 2, host: "elsewhere" });
    const found = await markAbandonedRuns(r);
    expect(found.map((f) => f.runId)).toEqual(["dead"]);
    expect(found[0]).toMatchObject({ lastEventTs: ts, branch: "rewire/dead" });
    const last = JSON.parse(
      readFileSync(join(dead, "events.jsonl"), "utf8").trim().split("\n").at(-1) as string,
    );
    expect(last).toMatchObject({ type: "run_abandoned", lastEventTs: ts });
    expect(abandonedLines(found)[0]).toMatch(
      /git worktree remove --force .*dead && git branch -D rewire\/dead/,
    );
    // Reported once.
    expect(await markAbandonedRuns(r)).toEqual([]);
  });

  test("a repo with no runs has none", async () => {
    expect(await markAbandonedRuns(repo())).toEqual([]);
  });
});

describe("restartWithAnswer", () => {
  const esc = (id: string) => [
    start(id),
    {
      type: "escalation",
      runId: id,
      ts,
      reason: "clarification_required",
      question: "Which flag?",
    },
    { type: "run_end", runId: id, ts, status: "escalated", reportPath: "" },
  ];

  test("a run that stopped before its tests were frozen runs again with the question and the answer", async () => {
    const r = repo();
    run(r, "q1", esc("q1"));
    const out = await restartWithAnswer(r, "q1", "  use NEXT_PUBLIC_A2UI_ENABLED  ");
    expect(out?.question).toBe("Which flag?");
    expect(out?.task.startsWith("do it\n\nThis task ran before (run q1).")).toBe(true);
    expect(out?.task).toContain("Which flag?");
    expect(out?.task).toMatch(/requirement:\nuse NEXT_PUBLIC_A2UI_ENABLED$/);
  });

  test("not for a run with frozen tests (a real resume), one that did not escalate, or no run", async () => {
    const r = repo();
    run(r, "frozen", esc("frozen"), undefined, { "manifest.json": "{}" });
    run(r, "ok", [
      start("ok"),
      { type: "run_end", runId: "ok", ts, status: "verified", reportPath: "" },
    ]);
    expect(await restartWithAnswer(r, "frozen", "a")).toBeUndefined();
    expect(await restartWithAnswer(r, "ok", "a")).toBeUndefined();
    expect(await restartWithAnswer(r, "missing", "a")).toBeUndefined();
    expect(await restartWithAnswer(r, "../x", "a")).toBeUndefined();
  });
});
