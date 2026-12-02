import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFile,
  chmod,
  lstat,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { RewireError, type RunEvent, redact } from "@rewire/core";
import type { RunOutcome } from "@rewire/pipeline";
import type { Publisher } from "@rewire/session";
import { publishLines } from "@rewire/session";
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
export type MergeMethod = "squash" | "merge" | "rebase";
export type PublishSetting = {
  mode: PublishMode;
  /** The git remote to push to (default `origin`). */
  remote: string;
  /** The pull request's base branch; unset means the checkout's branch if the remote has it. */
  base?: string;
  draft: boolean;
  /**
   * `pr` only: turn on GitHub auto-merge, so the PR merges once the base branch's required
   * status checks pass. Never turned on for a base that requires no checks (it would merge at
   * once, with nothing between the model's code and the branch).
   */
  autoMerge?: MergeMethod;
};

export const PUBLISH_USAGE = `usage:
  rewire publish [status] [--repo <path>]   whether verified runs here are published
  rewire publish push [--remote <name>] [--repo <path>]
      push each verified run's branch (rewire/<id>) to the remote, with no prompt
  rewire publish pr [--remote <name>] [--base <branch>] [--draft] [--auto-merge] [--merge-method squash|merge|rebase] [--repo <path>]
      push it and open a pull request (gh) with the run's report as its body; --auto-merge
      merges it once the base branch's required checks pass (squash by default)
  rewire publish off [--repo <path>]        stop publishing
  rewire publish <run-id|plan-id> [--repo <path>]
      publish one verified run or plan now, as the setting says (push to origin when off)
Off by default. Only verified runs and plans are published, never forced, with git hooks off.
A plan's branch is also pushed after each verified task.
`;

export const publishStorePath = (xdgConfig: string): string =>
  join(xdgConfig, "rewire", "publish.json");

/** A git ref or remote name we pass as an argument: no option look-alikes, no ref syntax. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const BRANCH = /^rewire\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const BODY_CAP = 60_000;

const validName = (v: string): boolean => NAME.test(v) && !v.includes("..") && !v.endsWith(".lock");

const isMergeMethod = (v: unknown): v is MergeMethod =>
  v === "squash" || v === "merge" || v === "rebase";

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
  const autoMerge =
    o.mode === "pr" && o.draft !== true && isMergeMethod(o.autoMerge) ? o.autoMerge : undefined;
  return {
    mode: o.mode,
    remote,
    ...(base ? { base } : {}),
    draft: o.draft === true,
    ...(autoMerge ? { autoMerge } : {}),
  };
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
    // A command that exits without reading its stdin (git does) makes this write fail with
    // EPIPE; that is not an error of the command, and must not become an uncaught exception.
    child.stdin?.on("error", () => {});
    child.stdin?.end(o.input ?? "");
  });

/** git with hooks off: nothing from the run's tree or the repo's config runs on a push. */
const git = (run: Exec, repo: string, args: string[]) =>
  run("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: repo });

/** Credentials out of a URL (`https://user:token@host/…`) and secrets out of any text. */
const clean = (s: string, cap = 300): string =>
  redact(oneLine(s.replace(/\/\/[^/@\s]*@/g, "//"), cap));

/**
 * The GitHub repository a remote URL names, as gh's `--repo` takes it (`OWNER/REPO` on
 * github.com, `HOST/OWNER/REPO` elsewhere), or undefined when the URL is not one.
 */
export function githubRepo(url: string): string | undefined {
  const u = url.trim();
  const m =
    /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(
      u,
    ) ?? /^(?:[^@/]+@)?([^/:]+):([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(u);
  if (!m) return undefined;
  const [, host, owner, name] = m as unknown as [string, string, string, string];
  const part = /^[A-Za-z0-9._-]+$/;
  if (!part.test(host) || !part.test(owner) || !part.test(name)) return undefined;
  return host === "github.com" ? `${owner}/${name}` : `${host}/${owner}/${name}`;
}

/** The PR title: the plan's title, else the run's contract title. */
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

const RUN_ID = /^(?:plan-)?[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** The run's or plan's own directory, where `publish.jsonl` records every publish. */
const runDir = (repo: string, id: string): string =>
  join(repo, ".rewire", id.startsWith("plan-") ? "plans" : "runs", id);

async function record(repo: string, e: RunEvent): Promise<void> {
  if (!RUN_ID.test(e.runId)) return;
  const dir = runDir(repo, e.runId);
  try {
    if (!(await stat(dir)).isDirectory()) return;
    await appendFile(join(dir, "publish.jsonl"), `${JSON.stringify(e)}\n`, { mode: 0o600 });
  } catch {
    // The record is an audit aid; a publish never fails over it.
  }
}

type Emit = (e: RunEvent) => void;
type Published = NonNullable<RunOutcome["published"]>;

async function pushBranch(
  run: Exec,
  repo: string,
  branch: string,
  remote: string,
): Promise<string | undefined> {
  if (!BRANCH.test(branch)) return `not a rewire branch: ${branch}`;
  if (!validName(remote)) return "not a remote name";
  const ref = `refs/heads/${branch}`;
  const exists = await git(run, repo, ["rev-parse", "--verify", "--quiet", ref]);
  if (!exists.ok) return `the branch ${branch} is not in the repo`;
  const push = await git(run, repo, [
    "push",
    "--no-verify",
    "--no-follow-tags",
    "--porcelain",
    remote,
    `${ref}:${ref}`,
  ]);
  return push.ok ? undefined : `git push failed: ${push.stderr}`;
}

/**
 * Turns on auto-merge for `prUrl`, but only when its base branch requires status checks (a
 * ruleset or classic branch protection); otherwise GitHub would merge it at once. Returns "on"
 * or why it is not on.
 */
async function enableAutoMerge(
  run: Exec,
  repo: string,
  ghRepo: string | undefined,
  prUrl: string,
  method: MergeMethod,
): Promise<string> {
  if (!ghRepo) return "not on: the remote is not a GitHub repository gh can name";
  const view = await run("gh", ["pr", "view", prUrl, "--json", "baseRefName"], { cwd: repo });
  let base = "";
  try {
    base = String((JSON.parse(view.stdout) as { baseRefName?: unknown }).baseRefName ?? "");
  } catch {}
  if (!view.ok || !validName(base)) return "not on: could not read the pull request's base";
  const parts = ghRepo.split("/");
  const host = parts.length === 3 ? ["--hostname", parts[0] as string] : [];
  const path = parts.slice(-2).join("/");
  const rules = await run(
    "gh",
    ["api", ...host, `repos/${path}/rules/branches/${encodeURIComponent(base)}`],
    { cwd: repo },
  );
  let required = false;
  try {
    required =
      rules.ok &&
      (JSON.parse(rules.stdout) as Array<{ type?: unknown }>).some(
        (r) => r.type === "required_status_checks",
      );
  } catch {}
  if (!required) {
    const branch = await run(
      "gh",
      ["api", ...host, `repos/${path}/branches/${encodeURIComponent(base)}`],
      { cwd: repo },
    );
    try {
      const p = (
        JSON.parse(branch.stdout) as {
          protection?: { required_status_checks?: { contexts?: unknown[]; checks?: unknown[] } };
        }
      ).protection?.required_status_checks;
      required = branch.ok && ((p?.contexts?.length ?? 0) > 0 || (p?.checks?.length ?? 0) > 0);
    } catch {}
  }
  if (!required) {
    return `not on: ${base} requires no status checks, so it would merge at once; add a required check (branch protection or a ruleset) for CI to gate the merge`;
  }
  const merge = await run("gh", ["pr", "merge", prUrl, "--auto", `--${method}`], { cwd: repo });
  return merge.ok ? "on" : `not on: ${clean(merge.stderr, 200)}`;
}

/**
 * Publishes a verified run or plan as `setting` says, emitting `publish_start`/`publish_end`
 * (also recorded in the run's `publish.jsonl`); returns the outcome with `published` set. Never
 * throws and never changes the run's status: a failed push is reported, the run stays verified,
 * and its branch is still there to push by hand.
 */
export async function publishOutcome(
  repo: string,
  o: RunOutcome,
  setting: PublishSetting,
  run: Exec = exec,
  emit: Emit = () => {},
): Promise<RunOutcome> {
  if (o.status !== "verified") return o;
  const { remote } = setting;
  const ts = (): string => new Date().toISOString();
  const start: RunEvent = {
    type: "publish_start",
    runId: o.runId,
    ts: ts(),
    branch: o.branch,
    remote,
    progress: false,
  };
  emit(start);
  await record(repo, start);
  const done = async (p: Published): Promise<RunOutcome> => {
    const published: Published = { ...p, ...(p.error ? { error: clean(p.error) } : {}) };
    const end: RunEvent = {
      type: "publish_end",
      runId: o.runId,
      ts: ts(),
      branch: o.branch,
      remote,
      progress: false,
      pushed: published.pushed,
      ...(published.prUrl ? { prUrl: published.prUrl } : {}),
      ...(published.autoMerge ? { autoMerge: published.autoMerge } : {}),
      ...(published.error ? { error: published.error } : {}),
    };
    emit(end);
    await record(repo, end);
    return { ...o, published };
  };

  const pushError = await pushBranch(run, repo, o.branch, remote);
  if (pushError) return done({ remote, pushed: false, error: pushError });
  if (setting.mode === "push") return done({ remote, pushed: true });

  // The PR goes to the repository the branch was pushed to, not whichever one gh would pick.
  const url = await git(run, repo, ["remote", "get-url", "--push", "--", remote]);
  const ghRepo = url.ok ? githubRepo(url.stdout) : undefined;
  const base = await prBase(run, repo, setting);
  const args = [
    "pr",
    "create",
    ...(ghRepo ? ["--repo", ghRepo] : []),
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
    return done({
      remote,
      pushed: true,
      error: pr.missing
        ? "gh is not installed, so no pull request was opened"
        : `gh pr create failed: ${pr.stderr}`,
    });
  }
  const prUrl = oneLine(pr.stdout.trim().split("\n").pop() ?? "", 300);
  const autoMerge =
    setting.autoMerge && !setting.draft && prUrl
      ? await enableAutoMerge(run, repo, ghRepo, prUrl, setting.autoMerge)
      : undefined;
  return done({
    remote,
    pushed: true,
    ...(prUrl ? { prUrl } : {}),
    ...(autoMerge ? { autoMerge } : {}),
  });
}

/**
 * A plan's branch after one more verified task (or review fix): pushed only, no PR, so the
 * remote follows the plan and a stopped machine loses nothing verified. Never throws.
 */
export async function publishProgress(
  repo: string,
  planId: string,
  branch: string,
  setting: PublishSetting,
  run: Exec = exec,
  emit: Emit = () => {},
): Promise<void> {
  const { remote } = setting;
  const base = { runId: planId, branch, remote, progress: true };
  const start: RunEvent = { type: "publish_start", ts: new Date().toISOString(), ...base };
  emit(start);
  await record(repo, start);
  const error = await pushBranch(run, repo, branch, remote);
  const end: RunEvent = {
    type: "publish_end",
    ts: new Date().toISOString(),
    ...base,
    pushed: error === undefined,
    ...(error ? { error: clean(error) } : {}),
  };
  emit(end);
  await record(repo, end);
}

/**
 * The publisher for a repo: reads the setting when it is needed (so `rewire publish` from another
 * terminal or `/publish` applies to the next run) and publishes verified work. Never throws.
 */
export function autoPublisher(store: string, repo: string, run: Exec = exec): Publisher {
  return {
    outcome: async (o, emit) => {
      if (o.status !== "verified") return o;
      let setting: PublishSetting | undefined;
      try {
        setting = await loadPublishSetting(store, repo);
      } catch (e) {
        return {
          ...o,
          published: {
            remote: "",
            pushed: false,
            error: clean(e instanceof Error ? e.message : String(e)),
          },
        };
      }
      return setting ? await publishOutcome(repo, o, setting, run, emit) : o;
    },
    progress: async (planId, branch, emit) => {
      let setting: PublishSetting | undefined;
      try {
        setting = await loadPublishSetting(store, repo);
      } catch {
        return; // the final publish reports an unreadable store
      }
      if (setting) await publishProgress(repo, planId, branch, setting, run, emit);
    },
  };
}

/** A finished run or plan, read back from its directory, as `publishOutcome` takes it. */
export async function storedOutcome(repo: string, id: string): Promise<RunOutcome> {
  if (!RUN_ID.test(id)) throw new RewireError("usage", `not a run or plan id: ${oneLine(id, 80)}`);
  const dir = runDir(repo, id);
  const notVerified = (why: string): RewireError =>
    new RewireError(
      "not_verified",
      `${id} ${why}`,
      "only a verified run or plan is published; /continue or re-run it first",
    );
  if (id.startsWith("plan-")) {
    let st: { status?: unknown; branch?: unknown; plan?: { title?: unknown; tasks?: unknown[] } };
    try {
      st = JSON.parse(await readFile(join(dir, "state.json"), "utf8"));
    } catch {
      throw new RewireError("report_not_found", `no plan ${id} in ${repo}`);
    }
    if (st.status !== "verified") throw notVerified(`is ${String(st.status)}, not verified`);
    const total = Array.isArray(st.plan?.tasks) ? st.plan.tasks.length : 0;
    return {
      runId: id,
      status: "verified",
      branch: String(st.branch ?? ""),
      worktree: "",
      reportPath: join(dir, "report.md"),
      plan: { title: String(st.plan?.title ?? id), done: total, total },
    };
  }
  let events: string;
  try {
    events = await readFile(join(dir, "events.jsonl"), "utf8");
  } catch {
    throw new RewireError("report_not_found", `no run ${id} in ${repo}`);
  }
  let end: { status?: unknown; reportPath?: unknown } | undefined;
  for (const line of events.split("\n")) {
    try {
      const e = JSON.parse(line) as { type?: unknown };
      if (e.type === "run_end") end = e as typeof end;
    } catch {}
  }
  if (end?.status !== "verified") throw notVerified("did not end verified");
  return {
    runId: id,
    status: "verified",
    branch: `rewire/${id}`,
    worktree: "",
    reportPath: typeof end.reportPath === "string" ? end.reportPath : join(dir, "report.md"),
  };
}

export type PublishOptions = {
  action: string | undefined;
  repo: string;
  remote?: string | undefined;
  base?: string | undefined;
  draft: boolean;
  /** `--auto-merge [method]`: undefined when absent. */
  autoMerge?: MergeMethod | undefined;
};

const describe = (s: PublishSetting): string =>
  s.mode === "push"
    ? `push each verified run's branch to ${s.remote}`
    : `push to ${s.remote} and open a${s.draft ? " draft" : ""} pull request${s.base ? ` into ${s.base}` : ""}${s.autoMerge ? `, auto-merged (${s.autoMerge}) once required checks pass` : ""}`;

/** `rewire publish …` and `/publish …`: show or change the setting, or publish one run. */
export async function publishCommand(
  o: PublishOptions,
  io: { stdout: { write(s: string): unknown }; store: string; run?: Exec },
): Promise<number> {
  const action = o.action ?? "status";
  const run = io.run ?? exec;
  const say = (s: string): void => {
    io.stdout.write(`${s}\n`);
  };
  if (action === "status") {
    const s = await loadPublishSetting(io.store, o.repo);
    say(
      s
        ? `publish: ${describe(s)}`
        : "publish: off (verified runs stay on their local rewire/<id> branch)",
    );
    return 0;
  }
  if (action === "off") {
    await savePublishSetting(io.store, o.repo, undefined);
    say("publish: off");
    return 0;
  }
  if (action !== "push" && action !== "pr") {
    if (!RUN_ID.test(action) || !/\d/.test(action)) {
      throw new RewireError("usage", `unknown publish action: ${oneLine(action, 40)}`);
    }
    // One run or plan, now: the setting, or a plain push to origin when publishing is off.
    const outcome = await storedOutcome(o.repo, action);
    const setting = (await loadPublishSetting(io.store, o.repo)) ?? {
      mode: "push",
      remote: o.remote ?? "origin",
      draft: false,
    };
    const out = await publishOutcome(o.repo, outcome, setting, run);
    for (const l of publishLines(out)) say(l);
    return out.published?.error ? 1 : 0;
  }
  const remote = o.remote ?? "origin";
  if (!validName(remote)) throw new RewireError("usage", "not a remote name");
  if (o.base !== undefined && !validName(o.base)) {
    throw new RewireError("usage", "not a branch name");
  }
  if (o.autoMerge && action !== "pr") {
    throw new RewireError(
      "usage",
      "--auto-merge needs a pull request: rewire publish pr --auto-merge",
    );
  }
  if (o.autoMerge && o.draft) {
    throw new RewireError("usage", "GitHub does not auto-merge a draft pull request: drop --draft");
  }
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
  const setting: PublishSetting = {
    mode: action,
    remote,
    ...(o.base ? { base: o.base } : {}),
    draft: o.draft,
    ...(o.autoMerge ? { autoMerge: o.autoMerge } : {}),
  };
  await savePublishSetting(io.store, o.repo, setting);
  say(`publish: on, ${describe(setting)} (${clean(url.stdout.trim(), 200)}).`);
  if (setting.autoMerge) {
    say(
      "auto-merge is turned on per pull request only when its base branch requires status checks, so CI always gates the merge.",
    );
  }
  return 0;
}

/** The `rewire doctor` line: off, or the setting and whether its remote and gh are ready. */
export async function publishDoctorLine(
  store: string,
  repo: string,
  run: Exec = exec,
): Promise<{ ok: boolean; detail: string; hint?: string }> {
  let s: PublishSetting | undefined;
  try {
    s = await loadPublishSetting(store, repo);
  } catch (e) {
    return { ok: false, detail: clean(e instanceof Error ? e.message : String(e)) };
  }
  if (!s) return { ok: true, detail: "off (rewire publish turns it on)" };
  const url = await run("git", ["remote", "get-url", "--", s.remote], { cwd: repo });
  if (!url.ok) {
    return {
      ok: false,
      detail: `${describe(s)}, but there is no remote ${s.remote}`,
      hint: "add the remote, or rewire publish push --remote <name>",
    };
  }
  if (s.mode === "pr") {
    const gh = await run("gh", ["auth", "status"], { cwd: repo });
    if (!gh.ok) {
      return {
        ok: false,
        detail: `${describe(s)}, but gh is ${gh.missing ? "not installed" : "not logged in"}`,
        hint: "install the GitHub CLI and run gh auth login",
      };
    }
  }
  return { ok: true, detail: `${describe(s)} (${clean(url.stdout.trim(), 200)})` };
}

/** `rewire publish` and `/publish` arguments. Throws `usage`. */
export function parsePublishArgs(args: string[]): Omit<PublishOptions, "repo"> & { repo?: string } {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      repo: { type: "string" },
      remote: { type: "string" },
      base: { type: "string" },
      draft: { type: "boolean", default: false },
      "auto-merge": { type: "boolean", default: false },
      "merge-method": { type: "string" },
    },
  });
  if (positionals.length > 1) throw new RewireError("usage", "rewire publish takes one action");
  const method = values["merge-method"];
  if (method !== undefined && !isMergeMethod(method)) {
    throw new RewireError("usage", "--merge-method is squash, merge or rebase");
  }
  if (method !== undefined && values["auto-merge"] !== true) {
    throw new RewireError("usage", "--merge-method goes with --auto-merge");
  }
  return {
    action: positionals[0],
    ...(values.repo !== undefined ? { repo: values.repo } : {}),
    remote: values.remote,
    base: values.base,
    draft: values.draft === true,
    ...(values["auto-merge"] === true ? { autoMerge: (method ?? "squash") as MergeMethod } : {}),
  };
}
