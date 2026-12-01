import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, lstat, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RewireError, redact } from "@rewire/core";
import type { RunOutcome } from "@rewire/pipeline";
import { trustKey, withLock } from "@rewire/skills";
import { oneLine } from "./sanitize.js";

/**
 * Auto-publish (design decision #53): after a run or plan is verified, push its branch and,
 * optionally, open a pull request, with no prompt. Off by default; the user turns it on per
 * project in their own `$XDG_CONFIG_HOME/rewire/publish.json` (keyed by the repo's realpath, like
 * the skills stores), so nothing inside a repo can turn it on.
 *
 * Only a verified `rewire/<id>` branch is pushed, to a branch of the same name, never forced, and
 * with every hook off: the run's own tree must not get code running outside the sandbox (a
 * `.husky/pre-push` the implementer wrote would otherwise run here). It runs in the rewire
 * process with the user's own git and gh credentials, never inside the sandbox, so no model ever
 * gets network access or those credentials.
 */

export type PublishMode = "push" | "pr";
export type PublishSetting = {
  mode: PublishMode;
  /** The git remote to push to (default `origin`). */
  remote: string;
  /** The pull request's base branch; unset means the checkout's branch if the remote has it. */
  base?: string;
  draft: boolean;
};

export const PUBLISH_USAGE = `usage:
  rewire publish [status] [--repo <path>]   whether verified runs here are published
  rewire publish push [--remote <name>] [--repo <path>]
      push each verified run's branch (rewire/<id>) to the remote, with no prompt
  rewire publish pr [--remote <name>] [--base <branch>] [--draft] [--repo <path>]
      push it and open a pull request (gh) with the run's report as its body
  rewire publish off [--repo <path>]        stop publishing
Off by default. Only verified runs and plans are published, never forced, with git hooks off.
`;

export const publishStorePath = (xdgConfig: string): string =>
  join(xdgConfig, "rewire", "publish.json");

/** A git ref or remote name we pass as an argument: no option look-alikes, no ref syntax. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const BRANCH = /^rewire\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const BODY_CAP = 60_000;

const validName = (v: string): boolean => NAME.test(v) && !v.includes("..") && !v.endsWith(".lock");

const unreadable = (path: string, why: string): RewireError =>
  new RewireError(
    "publish_store_unreadable",
    `${path} cannot be read: ${why}`,
    "fix or remove the file; rewire publish rewrites it",
  );

function parseSetting(v: unknown): PublishSetting | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  if (o.mode !== "push" && o.mode !== "pr") return undefined;
  const remote = typeof o.remote === "string" && validName(o.remote) ? o.remote : "origin";
  const base = typeof o.base === "string" && validName(o.base) ? o.base : undefined;
  return { mode: o.mode, remote, ...(base ? { base } : {}), draft: o.draft === true };
}

async function readStore(path: string): Promise<Map<string, PublishSetting>> {
  try {
    if ((await lstat(path)).isSymbolicLink()) throw unreadable(path, "it is a symlink");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw e;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw unreadable(path, "not JSON");
  }
  const out = new Map<string, PublishSetting>();
  const projects = (raw as { projects?: unknown })?.projects;
  if (typeof projects !== "object" || projects === null || Array.isArray(projects)) return out;
  for (const [k, v] of Object.entries(projects)) {
    const s = parseSetting(v);
    if (s) out.set(k, s);
  }
  return out;
}

/** The setting for `repo`, or undefined when publishing is off there. */
export async function loadPublishSetting(
  store: string,
  repo: string,
): Promise<PublishSetting | undefined> {
  return (await readStore(store)).get(await trustKey(repo));
}

/** Sets (or, with undefined, clears) the setting for `repo`: locked, atomic, mode 0600. */
export async function savePublishSetting(
  store: string,
  repo: string,
  setting: PublishSetting | undefined,
): Promise<void> {
  if (setting && (!validName(setting.remote) || (setting.base && !validName(setting.base)))) {
    throw new RewireError("usage", "not a remote or branch name");
  }
  const key = await trustKey(repo);
  await withLock(store, async () => {
    const all = await readStore(store);
    if (setting) all.set(key, setting);
    else all.delete(key);
    const projects: Record<string, PublishSetting> = Object.create(null);
    for (const [k, v] of [...all].sort(([a], [b]) => (a < b ? -1 : 1))) projects[k] = v;
    const tmp = `${store}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify({ version: 1, projects }, null, 2)}\n`, {
        mode: 0o600,
      });
      await chmod(tmp, 0o600);
      await rename(tmp, store);
    } catch (e) {
      await unlink(tmp).catch(() => {});
      throw e;
    }
  });
}

export type Exec = (
  cmd: string,
  args: string[],
  o: { cwd: string; input?: string },
) => Promise<{ ok: boolean; stdout: string; stderr: string; missing?: boolean }>;

/** Runs a command with no prompts (git and gh fail instead of asking) and a 2-minute cap. */
export const exec: Exec = (cmd, args, o) =>
  new Promise((done) => {
    const child = execFile(
      cmd,
      args,
      {
        cwd: o.cwd,
        timeout: 120_000,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
      },
      (err, stdout, stderr) =>
        done({
          ok: !err,
          stdout: String(stdout),
          stderr: String(stderr || err?.message || ""),
          ...((err as NodeJS.ErrnoException | null)?.code === "ENOENT" ? { missing: true } : {}),
        }),
    );
    child.stdin?.end(o.input ?? "");
  });

/** git with hooks off: nothing from the run's tree or the repo's config runs on a push. */
const git = (run: Exec, repo: string, args: string[]) =>
  run("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: repo });

/** The pull request title: the plan's title, else the run's contract title. */
async function prTitle(repo: string, o: RunOutcome): Promise<string> {
  if (o.plan) return oneLine(o.plan.title, 120);
  try {
    const c = JSON.parse(
      await readFile(join(repo, ".rewire", "runs", o.runId, "contract.json"), "utf8"),
    ) as { title?: unknown };
    if (typeof c.title === "string" && c.title.trim() !== "") return oneLine(c.title, 120);
  } catch {}
  return `rewire run ${o.runId}`;
}

async function prBody(o: RunOutcome): Promise<string> {
  let report = "";
  try {
    report = o.reportPath ? await readFile(o.reportPath, "utf8") : "";
  } catch {}
  if (report.length > BODY_CAP) {
    report = `${report.slice(0, BODY_CAP)}\n\n(cut here: the full report is ${o.reportPath})\n`;
  }
  const what = o.plan ? "plan" : "run";
  return `${report}\n---\nOpened by rewire after the ${what} passed its gates and independent review.\n`;
}

/** The PR base: the setting, else the checkout's branch when the remote has it, else gh's default. */
async function prBase(run: Exec, repo: string, s: PublishSetting): Promise<string | undefined> {
  if (s.base) return s.base;
  const head = await git(run, repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const name = head.stdout.trim();
  if (!head.ok || !validName(name) || name.startsWith("rewire/")) return undefined;
  const remote = await git(run, repo, ["ls-remote", "--heads", s.remote, `refs/heads/${name}`]);
  return remote.ok && remote.stdout.trim() !== "" ? name : undefined;
}

const fail = (o: RunOutcome, remote: string, pushed: boolean, why: string): RunOutcome => ({
  ...o,
  published: { remote, pushed, error: redact(oneLine(why.replace(/\/\/[^/@\s]*@/g, "//"), 300)) },
});

/**
 * Publishes a verified run or plan as `setting` says; returns the outcome with `published` set.
 * Never throws and never changes the run's status: a failed push is reported, the run stays
 * verified, and its branch is still there to push by hand.
 */
export async function publishOutcome(
  repo: string,
  o: RunOutcome,
  setting: PublishSetting,
  run: Exec = exec,
): Promise<RunOutcome> {
  const { remote } = setting;
  if (o.status !== "verified") return o;
  if (!BRANCH.test(o.branch)) return fail(o, remote, false, `not a rewire branch: ${o.branch}`);
  if (!validName(remote)) return fail(o, remote, false, "not a remote name");
  const ref = `refs/heads/${o.branch}`;
  const exists = await git(run, repo, ["rev-parse", "--verify", "--quiet", ref]);
  if (!exists.ok) return fail(o, remote, false, `the branch ${o.branch} is not in the repo`);
  const push = await git(run, repo, [
    "push",
    "--no-verify",
    "--no-follow-tags",
    "--porcelain",
    remote,
    `${ref}:${ref}`,
  ]);
  if (!push.ok) return fail(o, remote, false, `git push failed: ${push.stderr}`);
  if (setting.mode === "push") return { ...o, published: { remote, pushed: true } };

  const base = await prBase(run, repo, setting);
  const args = [
    "pr",
    "create",
    "--head",
    o.branch,
    "--title",
    await prTitle(repo, o),
    "--body-file",
    "-",
    ...(base ? ["--base", base] : []),
    ...(setting.draft ? ["--draft"] : []),
  ];
  const pr = await run("gh", args, { cwd: repo, input: await prBody(o) });
  if (!pr.ok) {
    return fail(
      o,
      remote,
      true,
      pr.missing
        ? "gh is not installed, so no pull request was opened"
        : `gh pr create failed: ${pr.stderr}`,
    );
  }
  const url = pr.stdout.trim().split("\n").pop() ?? "";
  return {
    ...o,
    published: { remote, pushed: true, ...(url ? { prUrl: oneLine(url, 300) } : {}) },
  };
}

/** `rewire publish …`: show or change the setting for the repo. Returns the exit code. */
export async function publishCommand(
  o: {
    action: string | undefined;
    repo: string;
    remote?: string | undefined;
    base?: string | undefined;
    draft: boolean;
  },
  io: { stdout: { write(s: string): unknown }; store: string; run?: Exec },
): Promise<number> {
  const action = o.action ?? "status";
  const say = (s: string): void => {
    io.stdout.write(`${s}\n`);
  };
  if (action === "status") {
    const s = await loadPublishSetting(io.store, o.repo);
    if (!s) say("publish: off (verified runs stay on their local rewire/<id> branch)");
    else {
      say(
        s.mode === "push"
          ? `publish: push each verified run's branch to ${s.remote}`
          : `publish: push to ${s.remote} and open a${s.draft ? " draft" : ""} pull request${s.base ? ` into ${s.base}` : ""}`,
      );
    }
    return 0;
  }
  if (action === "off") {
    await savePublishSetting(io.store, o.repo, undefined);
    say("publish: off");
    return 0;
  }
  if (action !== "push" && action !== "pr") {
    throw new RewireError("usage", `unknown publish action: ${oneLine(action, 40)}`);
  }
  const remote = o.remote ?? "origin";
  if (!validName(remote)) throw new RewireError("usage", "not a remote name");
  if (o.base !== undefined && !validName(o.base))
    throw new RewireError("usage", "not a branch name");
  const run = io.run ?? exec;
  const url = await run("git", ["remote", "get-url", "--", remote], { cwd: o.repo });
  if (!url.ok) {
    throw new RewireError(
      "usage",
      `this repo has no remote named ${remote}`,
      "add it with git remote add, or pick one with --remote <name>",
    );
  }
  if (action === "pr") {
    const gh = await run("gh", ["auth", "status"], { cwd: o.repo });
    if (gh.missing) {
      throw new RewireError(
        "usage",
        "gh is not installed",
        "install the GitHub CLI and run gh auth login, or use rewire publish push",
      );
    }
    if (!gh.ok) throw new RewireError("usage", "gh is not logged in", "run gh auth login");
  }
  // A remote URL can carry a token (https://user:token@host/...): show the host and path only.
  const where = oneLine(url.stdout.trim().replace(/\/\/[^/@]*@/, "//"), 200);
  const setting: PublishSetting = {
    mode: action,
    remote,
    ...(o.base ? { base: o.base } : {}),
    draft: o.draft,
  };
  await savePublishSetting(io.store, o.repo, setting);
  say(
    action === "push"
      ? `publish: on. Each verified run's branch is pushed to ${remote} (${where}).`
      : `publish: on. Each verified run's branch is pushed to ${remote} (${where}) and gets a${o.draft ? " draft" : ""} pull request.`,
  );
  return 0;
}

/**
 * The post-run step for a repo: reads the setting when the run ends (so `rewire publish` from
 * another terminal applies to the next run) and publishes a verified outcome. Never throws.
 */
export function autoPublisher(
  store: string,
  repo: string,
  run: Exec = exec,
): (o: RunOutcome) => Promise<RunOutcome> {
  return async (o) => {
    if (o.status !== "verified") return o;
    let setting: PublishSetting | undefined;
    try {
      setting = await loadPublishSetting(store, repo);
    } catch (e) {
      return fail(o, "", false, e instanceof Error ? e.message : String(e));
    }
    return setting ? await publishOutcome(repo, o, setting, run) : o;
  };
}
