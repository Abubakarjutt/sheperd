import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RewireError } from "@rewire/core";
import { DEFAULT_POLICY } from "@rewire/policy";
import { type ChatRequest, call, FauxProvider, type Provider, text } from "@rewire/providers";
import { sandboxAvailable } from "@rewire/sandbox";
import { createSkillSet, disposeSkillSet, type SkillSet } from "@rewire/skills";
import { afterAll, describe, expect, test } from "vitest";
import {
  ChatSession,
  LiveRuns,
  lastContinuable,
  mergeRun,
  recentRuns,
  runDiff,
  runStatusText,
  SessionStore,
  userWords,
  withoutFences,
} from "../src/index.js";

const dirs: string[] = [];
const sets: SkillSet[] = [];
const sessions: ChatSession[] = [];
afterAll(async () => {
  for (const s of sessions) await s.dispose();
  for (const s of sets) await disposeSkillSet(s);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" });

function makeRepo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rewire-notes-")));
  dirs.push(root);
  writeFileSync(join(root, "a.txt"), "a\n");
  writeFileSync(join(root, ".gitignore"), ".rewire/\n");
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "t");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  return root;
}

function writeRun(repo: string, id: string, events: object[]): void {
  const dir = join(repo, ".rewire", "runs", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "events.jsonl"),
    `${events
      .map((e) => JSON.stringify({ runId: id, ts: "2026-12-01T10:00:00.000Z", ...e }))
      .join("\n")}\n`,
  );
}

function session(provider: Provider, repo: string, store: SessionStore, sessionId?: string) {
  const set = createSkillSet([], { home: repo, xdgConfig: repo, cacheDir: join(repo, ".cache") });
  sets.push(set);
  const opts = {
    repo,
    model: { provider: "faux", model: "chat" },
    provider,
    policy: DEFAULT_POLICY,
    skills: set,
    store,
    emit: () => {},
    codeIndex: false as const,
    runStatus: async () => "No run is active now.",
  };
  const s =
    sessionId === undefined ? new ChatSession(opts) : new ChatSession({ ...opts, sessionId });
  sessions.push(s);
  return s;
}

describe("userWords and withoutFences", () => {
  const fence =
    '<untrusted_run_result id="0a0b0c0d-0000-4000-8000-000000000001">\nRun r1 verified.\n</untrusted_run_result id="0a0b0c0d-0000-4000-8000-000000000001">';
  test("the leading run note is not shown as typed text", () => {
    expect(userWords(`${fence}\n\nis it done?`)).toBe("is it done?");
    expect(userWords("plain")).toBe("plain");
  });
  test("fenced spans are not the user's words", () => {
    expect(withoutFences(`${fence}\n\nis it done?`)).not.toContain("verified");
  });
});

describe.skipIf(!sandboxAvailable())("run notes in the chat session", () => {
  test("a note goes before the next message, fenced, and is dropped only after success", async () => {
    const repo = makeRepo();
    const store = new SessionStore();
    let fail = true;
    const inner = new FauxProvider([text("second")]);
    const requests: ChatRequest[] = [];
    const provider: Provider = {
      chat: async (r) => {
        requests.push(r);
        if (fail) {
          fail = false;
          throw new RewireError("loop_provider_error", "down");
        }
        return inner.chat(r);
      },
    };
    const s = session(provider, repo, store);
    await s.addNote("Run r1 escalated (no_progress).");
    await expect(s.send("is it done?")).rejects.toThrow();
    // The failed turn did not lose the note.
    expect(s.pendingNotes()).toEqual(["Run r1 escalated (no_progress)."]);
    // It survives a restart too: a resumed session still carries it.
    const again = session(provider, repo, store, s.id());
    await again.open();
    expect(again.pendingNotes()).toEqual(["Run r1 escalated (no_progress)."]);
    await s.send("is it done?");
    const last = requests.at(-1)?.messages.at(-1)?.content ?? "";
    expect(last).toMatch(/^<untrusted_run_result id="[0-9a-f-]{36}">\nRun r1 escalated/);
    expect(last.endsWith("\n\nis it done?")).toBe(true);
    expect(s.pendingNotes()).toEqual([]);
    const reloaded = session(provider, repo, store, s.id());
    await reloaded.open();
    expect(reloaded.pendingNotes()).toEqual([]);
  });

  test("run_status is a read-only tool whose text is fenced", async () => {
    const repo = makeRepo();
    const p = new FauxProvider([call("run_status", {}), text("none active")]);
    const s = session(p, repo, new SessionStore());
    await s.send("did the run land?");
    const result = p.requests[1]?.messages.find((m) => m.role === "tool");
    expect(result?.content).toMatch(/^<untrusted_run_status id=/);
    expect(result?.content).toContain("No run is active now.");
  });
});

describe("run status from the runs' logs", () => {
  test("recentRuns, lastContinuable and the status text", async () => {
    const repo = makeRepo();
    writeRun(repo, "20261201-100000-aaaaaa", [
      { type: "run_start", task: "old task", repo },
      { type: "run_end", status: "verified", reportPath: "" },
    ]);
    writeRun(repo, "20261201-110000-bbbbbb", [
      { type: "run_start", task: "asks", repo },
      { type: "stage_start", stage: "spec" },
      { type: "escalation", reason: "clarification_required", question: "Server or client?" },
      { type: "run_end", status: "escalated", reportPath: "" },
    ]);
    const runs = await recentRuns(repo);
    expect(runs.map((r) => [r.runId, r.status])).toEqual([
      ["20261201-110000-bbbbbb", "escalated"],
      ["20261201-100000-aaaaaa", "verified"],
    ]);
    expect((await lastContinuable(repo))?.question).toBe("Server or client?");
    const t = runStatusText(undefined, runs);
    expect(t).toContain("No run is active now.");
    expect(t).toContain("question: Server or client?");
    expect(t).toContain("commits on the user's branch are not runs");
    expect(await new LiveRuns().status(repo)).toContain("20261201-110000-bbbbbb");
  });
});

describe("/diff and /merge of a verified run", () => {
  test("diffs, refuses a dirty tree, then merges", async () => {
    const repo = makeRepo();
    const id = "20261201-120000-cccccc";
    git(repo, "checkout", "-q", "-b", `rewire/${id}`);
    writeFileSync(join(repo, "a.txt"), "b\n");
    git(repo, "commit", "-qam", "run");
    git(repo, "checkout", "-q", "main");
    writeRun(repo, id, [
      { type: "run_start", task: "t", repo },
      { type: "run_end", status: "verified", reportPath: "" },
    ]);
    const d = await runDiff(repo, id);
    expect(d.stat).toContain("a.txt");
    expect(d.patch).toContain("+b");
    writeFileSync(join(repo, "a.txt"), "dirty\n");
    await expect(mergeRun(repo, id)).rejects.toMatchObject({ code: "dirty_tree" });
    git(repo, "checkout", "--", "a.txt");
    expect(await mergeRun(repo, id)).toContain("merged");
    expect(git(repo, "show", "HEAD:a.txt")).toBe("b\n");
  });

  test("an escalated run is refused", async () => {
    const repo = makeRepo();
    writeRun(repo, "20261201-130000-dddddd", [
      { type: "run_end", status: "escalated", reportPath: "" },
    ]);
    await expect(runDiff(repo, "20261201-130000-dddddd")).rejects.toMatchObject({
      code: "run_not_verified",
    });
  });
});
