import { createHash, randomBytes } from "node:crypto";
import { closeSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { chmod, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { RewireError } from "@rewire/core";
import { isTrusted, loadTrust, trustKey, trustRepo, withLock } from "@rewire/skills";
import {
  type AgentsDoc,
  applyChanges,
  type Change,
  type ChangeResult,
  parseAgents,
  renderAgents,
} from "./agents-file.js";

/**
 * Where rewire's AGENTS.md files live (design decision #50): one overall file in the user's own
 * config, and one per project at the repo root. The project file is the repo's, so it is used only
 * at a content hash the user approved, pinned outside the repo like repo skills.
 */
export type MemoryPaths = {
  /** `$XDG_CONFIG_HOME/rewire/AGENTS.md`: the user's own, used as it is. */
  global: string;
  /** `$XDG_CONFIG_HOME/rewire/trusted-agents.json`: repo realpath → approved sha256. */
  trust: string;
  /** Lock files for writes, so none is ever made inside a repo. */
  locks: string;
};

export const PROJECT_FILE = "AGENTS.md";
/** A larger file is read only up to here (and the notes say it was cut). */
export const FILE_READ_CAP = 64 * 1024;

export function memoryPaths(xdgConfig: string): MemoryPaths {
  const dir = join(xdgConfig, "rewire");
  return {
    global: join(dir, "AGENTS.md"),
    trust: join(dir, "trusted-agents.json"),
    locks: join(dir, "locks"),
  };
}

/** Today as YYYY-MM-DD in the user's own time zone (what they would write). */
export function localDate(d: Date = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

export type ProjectMemory = {
  path: string;
  text: string;
  sha256: string;
  /** False when the file is new to rewire or changed since the user approved it. */
  trusted: boolean;
  truncated: boolean;
};

export type Memory = {
  global?: { path: string; text: string; truncated: boolean };
  project?: ProjectMemory;
};

const unreadable = (path: string, why: string): RewireError =>
  new RewireError("agents_file_unreadable", `${path} cannot be read: ${why}`, "fix or remove it");

/**
 * The real file behind `path`: itself, or a symlink's target. A repo's file may link only inside
 * its folder (AGENTS.md → CLAUDE.md is common), so a repo cannot point rewire at the user's own
 * files; the user's global file may link anywhere (a dotfiles repo). Undefined when nothing is
 * there. A dangling link, or anything but a regular file, is refused.
 */
function realFile(path: string, linkAnywhere = false): string | undefined {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  let real = path;
  if (st.isSymbolicLink()) {
    try {
      real = realpathSync(path);
    } catch {
      throw unreadable(path, "it is a symlink to nothing");
    }
    const dir = realpathSync(dirname(path));
    if (!linkAnywhere && !real.startsWith(`${dir}${sep}`)) {
      throw unreadable(path, "it is a symlink to a file outside its folder");
    }
    st = lstatSync(real);
  }
  if (!st.isFile()) throw unreadable(path, "it is not a regular file");
  return real;
}

/** The file's text up to FILE_READ_CAP, or undefined when it does not exist. */
function readCapped(
  path: string,
  linkAnywhere = false,
): { text: string; truncated: boolean } | undefined {
  const real = realFile(path, linkAnywhere);
  if (real === undefined) return undefined;
  const fd = openSync(real, "r");
  try {
    const buf = Buffer.alloc(FILE_READ_CAP + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return {
      text: buf.subarray(0, Math.min(n, FILE_READ_CAP)).toString("utf8"),
      truncated: n > FILE_READ_CAP,
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * Both files as they are now, synchronously. The project file is trusted only when its hash is
 * `approved` (a hash the caller read from the trust store with `loadMemory`).
 */
export function readMemorySync(repo: string, paths: MemoryPaths, approved?: string): Memory {
  const out: Memory = {};
  const g = readCapped(paths.global, true);
  if (g && g.text.trim() !== "") out.global = { path: paths.global, ...g };
  const path = join(repo, PROJECT_FILE);
  const p = readCapped(path);
  if (p && p.text.trim() !== "") {
    const hash = sha256(p.text);
    out.project = {
      path,
      text: p.text,
      sha256: hash,
      trusted: hash === approved,
      truncated: p.truncated,
    };
  }
  return out;
}

/** Both files as they are now, the project file with its approval state. */
export async function loadMemory(repo: string, paths: MemoryPaths): Promise<Memory> {
  const out: Memory = {};
  const g = readCapped(paths.global, true);
  if (g && g.text.trim() !== "") out.global = { path: paths.global, ...g };
  const path = join(repo, PROJECT_FILE);
  const p = readCapped(path);
  if (p && p.text.trim() !== "") {
    const hash = sha256(p.text);
    const store = await loadTrust(paths.trust);
    out.project = {
      path,
      text: p.text,
      sha256: hash,
      trusted: isTrusted(store, await trustKey(repo), hash),
      truncated: p.truncated,
    };
  }
  return out;
}

/** The user approves the project file as it is now (`hash` is what they were shown). */
export async function trustProject(repo: string, paths: MemoryPaths, hash: string): Promise<void> {
  await trustRepo(paths.trust, repo, hash);
}

export type Scope = "project" | "global";

export type UpdateResult = ChangeResult & { path: string; scope: Scope };

/**
 * Applies `changes` to one file's learned section: a locked read-change-write, atomic, keeping the
 * user's text and the file's mode. The project file is changed only while it is approved (or
 * absent), and its new content is pinned, so rewire's own edits never need a new approval and an
 * outside change is never approved by one of them. Throws `agents_file_not_approved` otherwise.
 */
export async function updateLearned(
  repo: string,
  paths: MemoryPaths,
  scope: Scope,
  changes: Change[],
  today: string = localDate(),
): Promise<UpdateResult> {
  const path = scope === "global" ? paths.global : join(repo, PROJECT_FILE);
  const lock = join(paths.locks, `agents-${sha256(path).slice(0, 16)}.json`);
  return await withLock(lock, async () => {
    const current = readCapped(path, scope === "global");
    if (current?.truncated) {
      throw new RewireError(
        "agents_file_too_large",
        `${path} is over ${FILE_READ_CAP / 1024} KiB`,
        "shorten it; rewire does not edit a file it cannot read whole",
      );
    }
    const before = current?.text ?? "";
    if (scope === "project" && before.trim() !== "") {
      const trusted = isTrusted(await loadTrust(paths.trust), await trustKey(repo), sha256(before));
      if (!trusted) {
        throw new RewireError(
          "agents_file_not_approved",
          `${path} changed since you approved it`,
          "review it and approve it (/memory trust, or rewire memory trust), then rewire can learn into it again",
        );
      }
    }
    const doc: AgentsDoc = parseAgents(before);
    const result = applyChanges(doc, changes, today);
    if (result.added.length > 0 || result.removed.length > 0) {
      const text = renderAgents(result.doc);
      // Through a symlink to its target, so a link (AGENTS.md → CLAUDE.md) stays a link.
      await writeAtomic(realFile(path, scope === "global") ?? path, text);
      if (scope === "project") await trustRepo(paths.trust, repo, sha256(text));
    }
    return { ...result, path, scope };
  });
}

async function writeAtomic(path: string, text: string): Promise<void> {
  let mode = 0o644;
  try {
    mode = (await stat(path)).mode & 0o777;
  } catch {
    // new file
  }
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, text, { mode });
    await chmod(tmp, mode);
    await rename(tmp, path);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}
