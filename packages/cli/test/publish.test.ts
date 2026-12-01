import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunOutcome } from "@rewire/pipeline";
import { afterAll, describe, expect, test } from "vitest";
import {
  autoPublisher,
  type Exec,
  exec,
  loadPublishSetting,
  publishCommand,
  publishOutcome,
  savePublishSetting,
} from "../src/publish.js";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = (p: string): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), p)));
  dirs.push(d);
  return d;
};
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" });

/** A repo whose `main` is on a bare `origin`, with a verified-looking `rewire/r1` branch. */
function setup(): { repo: string; remote: string; o: RunOutcome } {
  const repo = tmp("rewire-pub-");
  const remote = tmp("rewire-pub-remote-");
  git(remote, "init", "-q", "--bare", "-b", "main");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "README.md"), "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "origin", "main");
  git(repo, "branch", "rewire/r1");
  const runDir = join(repo, ".rewire", "runs", "r1");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "contract.json"), JSON.stringify({ title: "Add sum()" }));
  writeFileSync(join(runDir, "report.md"), "# rewire run r1\n\nAll gates passed.\n");
  return {
    repo,
    remote,
    o: {
      runId: "r1",
      status: "verified",
      branch: "rewire/r1",
      worktree: "",
      reportPath: join(runDir, "report.md"),
    },
  };
}

/** Real git; gh recorded and answered with a PR URL. */
function withFakeGh(calls: Array<{ args: string[]; input?: string }>): Exec {
  return async (cmd, args, o) => {
    if (cmd !== "gh") return exec(cmd, args, o);
    calls.push({ args, ...(o.input !== undefined ? { input: o.input } : {}) });
    return { ok: true, stdout: "https://github.com/o/r/pull/7\n", stderr: "" };
  };
}

describe("publish settings", () => {
  test("off by default; set per repo, outside it, mode 0600; off clears it", async () => {
    const store = join(tmp("rewire-pub-cfg-"), "publish.json");
    const { repo } = setup();
    const other = setup().repo;
    expect(await loadPublishSetting(store, repo)).toBeUndefined();
    await savePublishSetting(store, repo, { mode: "pr", remote: "origin", draft: true });
    expect(await loadPublishSetting(store, repo)).toEqual({
      mode: "pr",
      remote: "origin",
      draft: true,
    });
    expect(await loadPublishSetting(store, other)).toBeUndefined();
    expect(statSync(store).mode & 0o777).toBe(0o600);
    await savePublishSetting(store, repo, undefined);
    expect(await loadPublishSetting(store, repo)).toBeUndefined();
  });

  test("rewire publish refuses a remote the repo does not have, and shows no credentials", async () => {
    const store = join(tmp("rewire-pub-cfg-"), "publish.json");
    const { repo } = setup();
    const out: string[] = [];
    const io = { stdout: { write: (s: string) => out.push(s) }, store };
    await expect(
      publishCommand({ action: "push", repo, remote: "upstream", draft: false }, io),
    ).rejects.toMatchObject({ code: "usage" });
    git(repo, "remote", "add", "tok", "https://user:ghp_secret123@github.com/o/r.git");
    await publishCommand({ action: "push", repo, remote: "tok", draft: false }, io);
    expect(out.join("")).toContain("https://github.com/o/r.git");
    expect(out.join("")).not.toContain("ghp_secret123");
    await publishCommand({ action: undefined, repo, draft: false }, io);
    expect(out.at(-1)).toContain("push each verified run's branch to tok");
  });
});

describe("publishOutcome", () => {
  test("push: the branch lands on the remote under the same name, and no hook runs", async () => {
    const { repo, remote, o } = setup();
    // A hook the run's tree could carry (husky-style) and one in .git/hooks: neither may run.
    const marker = join(repo, "hook-ran");
    for (const dir of [join(repo, ".husky"), join(repo, ".git", "hooks")]) {
      mkdirSync(dir, { recursive: true });
      for (const h of ["pre-push", "reference-transaction"]) {
        writeFileSync(join(dir, h), `#!/bin/sh\ntouch "${marker}"\n`);
        chmodSync(join(dir, h), 0o755);
      }
    }
    git(repo, "config", "core.hooksPath", ".husky");
    const out = await publishOutcome(repo, o, { mode: "push", remote: "origin", draft: false });
    expect(out.status).toBe("verified");
    expect(out.published).toEqual({ remote: "origin", pushed: true });
    expect(git(remote, "rev-parse", "rewire/r1").trim()).toBe(
      git(repo, "rev-parse", "rewire/r1").trim(),
    );
    expect(existsSync(marker)).toBe(false);
  });

  test("pr: pushes, then opens a PR titled by the contract with the report as body, into the checkout's branch", async () => {
    const { repo, o } = setup();
    const calls: Array<{ args: string[]; input?: string }> = [];
    const out = await publishOutcome(
      repo,
      o,
      { mode: "pr", remote: "origin", draft: true },
      withFakeGh(calls),
    );
    expect(out.published).toEqual({
      remote: "origin",
      pushed: true,
      prUrl: "https://github.com/o/r/pull/7",
    });
    const args = calls[0]?.args ?? [];
    expect(args.slice(0, 4)).toEqual(["pr", "create", "--head", "rewire/r1"]);
    expect(args[args.indexOf("--title") + 1]).toBe("Add sum()");
    expect(args[args.indexOf("--base") + 1]).toBe("main");
    expect(args).toContain("--draft");
    expect(calls[0]?.input).toContain("All gates passed.");
  });

  test("never publishes an escalated run, a non-rewire branch, or over a diverged remote branch", async () => {
    const { repo, remote, o } = setup();
    const s = { mode: "push", remote: "origin", draft: false } as const;
    expect(await publishOutcome(repo, { ...o, status: "escalated" }, s)).not.toHaveProperty(
      "published",
    );
    const main = await publishOutcome(repo, { ...o, branch: "main" }, s);
    expect(main.published?.pushed).toBe(false);
    // Someone else's commit on the remote's rewire/r1: no force, so the push fails, reported.
    const other = tmp("rewire-pub-other-");
    git(other, "clone", "-q", remote, ".");
    git(other, "checkout", "-q", "-b", "rewire/r1");
    git(
      other,
      "-c",
      "user.email=x@y",
      "-c",
      "user.name=x",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "x",
    );
    git(other, "push", "-q", "origin", "rewire/r1");
    git(repo, "checkout", "-q", "rewire/r1");
    writeFileSync(join(repo, "a.txt"), "a\n");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-q", "-m", "a");
    git(repo, "checkout", "-q", "main");
    const out = await publishOutcome(repo, o, s);
    expect(out.status).toBe("verified");
    expect(out.published?.pushed).toBe(false);
    expect(out.published?.error).toMatch(/git push failed/);
  });

  test("autoPublisher does nothing when publishing is off for the repo", async () => {
    const { repo, o } = setup();
    const store = join(tmp("rewire-pub-cfg-"), "publish.json");
    expect(await autoPublisher(store, repo)(o)).toEqual(o);
    writeFileSync(store, "not json");
    const out = await autoPublisher(store, repo)(o);
    expect(out.published?.error).toMatch(/cannot be read/);
    expect(readFileSync(store, "utf8")).toBe("not json");
  });
});
