import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { RunHandle } from "@rewire/session";
import { LiveRuns } from "@rewire/session";
import { afterAll, describe, expect, test } from "vitest";
import { runsCommand } from "../src/runs-command.js";
import { followed } from "../src/tui.js";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" });

function repo(): string {
  const r = realpathSync(mkdtempSync(join(tmpdir(), "rewire-runs-cmd-")));
  dirs.push(r);
  writeFileSync(join(r, "a.txt"), "a\n");
  writeFileSync(join(r, ".gitignore"), ".rewire/\n");
  git(r, "init", "-q", "-b", "main");
  git(r, "config", "user.email", "t@example.com");
  git(r, "config", "user.name", "t");
  git(r, "config", "commit.gpgsign", "false");
  git(r, "add", "-A");
  git(r, "commit", "-qm", "base");
  const id = "20261201-100000-aaaaaa";
  mkdirSync(join(r, ".rewire", "runs", id), { recursive: true });
  writeFileSync(
    join(r, ".rewire", "runs", id, "events.jsonl"),
    `${JSON.stringify({ type: "run_start", runId: id, ts: "2026-12-01T10:00:00.000Z", task: "make b", repo: r })}\n${JSON.stringify({ type: "run_end", runId: id, ts: "2026-12-01T10:01:00.000Z", status: "verified", reportPath: "" })}\n`,
  );
  git(r, "checkout", "-q", "-b", `rewire/${id}`);
  writeFileSync(join(r, "a.txt"), "b\n");
  git(r, "commit", "-qam", "run");
  git(r, "checkout", "-q", "main");
  return r;
}

function io(cwd: string, interactive: boolean, yes: boolean) {
  const out: string[] = [];
  const stdout = new Writable({
    write(c, _e, cb) {
      out.push(String(c));
      cb();
    },
  });
  return {
    out,
    io: { stdout, stdin: new PassThrough(), cwd, interactive, confirm: async () => yes },
  };
}

describe("rewire runs|diff|merge", () => {
  test("lists, diffs, refuses to merge without a terminal, merges after yes", async () => {
    const r = repo();
    const id = "20261201-100000-aaaaaa";
    const a = io(r, false, false);
    expect(await runsCommand({ command: "runs" }, a.io)).toBe(0);
    expect(a.out.join("")).toContain(`${id}  verified  make b`);
    const d = io(r, false, false);
    await runsCommand({ command: "diff", runId: id }, d.io);
    expect(d.out.join("")).toContain("+b");
    const m = io(r, false, true);
    expect(await runsCommand({ command: "merge", runId: id }, m.io)).toBe(1);
    expect(git(r, "show", "HEAD:a.txt")).toBe("a\n");
    const no = io(r, true, false);
    await runsCommand({ command: "merge", runId: id }, no.io);
    expect(git(r, "show", "HEAD:a.txt")).toBe("a\n");
    const yes = io(r, true, true);
    expect(await runsCommand({ command: "merge", runId: id }, yes.io)).toBe(0);
    expect(git(r, "show", "HEAD:a.txt")).toBe("b\n");
  });
});

describe("run_status follows the TUI's runs", () => {
  test("a started run is the active run until it is done", async () => {
    let finish: () => void = () => {};
    const done = new Promise<void>((r) => {
      finish = r;
    });
    const events = [
      { type: "run_start", runId: "20261202-000000-cccccc", ts: new Date().toISOString() },
      {
        type: "stage_start",
        runId: "20261202-000000-cccccc",
        stage: "implement",
        ts: new Date().toISOString(),
      },
    ];
    const handle = {
      events: (async function* () {
        yield* events;
        await done;
      })(),
      pending: () => undefined,
      done: done.then(() => ({})),
    } as unknown as RunHandle;
    const live = new LiveRuns();
    const rc = followed(live, {} as never);
    // The routed controller is bypassed: follow directly with the same handle as `start` would.
    expect(typeof rc.start).toBe("function");
    live.follow(handle, "fix the bug");
    await new Promise((r) => setTimeout(r, 20));
    const text = await live.status(tmpdir());
    expect(text).toContain("Active run 20261202-000000-cccccc: stage implement");
    finish();
    await new Promise((r) => setTimeout(r, 20));
    expect(await live.status(tmpdir())).toContain("No run is active now.");
  });
});
