import { execFile } from "node:child_process";
import { constants, type Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Policy } from "@rewire/policy";
import { GIT_HARDENING, gitEnv, pinnedGit, profileFor, SandboxClient } from "@rewire/sandbox";

/** Files over this are never indexed. */
export const MAX_FILE_BYTES = 1024 * 1024;
const LIST_TIMEOUT_MS = 30_000;

/**
 * What git would track: `git ls-files --cached --others --exclude-standard` (so .gitignore
 * holds), host side, as repo-relative paths. Our own state (`.rewire/`) is never listed.
 */
export function listRepoFiles(root: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    let bin: string;
    try {
      bin = pinnedGit();
    } catch (e) {
      reject(e);
      return;
    }
    execFile(
      bin,
      [
        // The tree may be agent-written (the implementer's worktree): the orchestrator's git
        // hardening, plus no untracked cache, and neither system nor global config.
        ...GIT_HARDENING,
        "-c",
        "core.untrackedCache=false",
        "-c",
        "core.quotePath=false",
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
      ],
      {
        cwd: root,
        maxBuffer: 256 * 1024 * 1024,
        timeout: LIST_TIMEOUT_MS,
        encoding: "utf8",
        env: { ...gitEnv(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      },
      (err, stdout) => {
        if (err) {
          reject(new Error(`git ls-files failed in ${root}: ${err.message}`));
          return;
        }
        const out = new Set<string>();
        for (const p of stdout.split("\0")) {
          if (p === "" || p.startsWith(".rewire/") || p.startsWith(".git/")) continue;
          out.add(p);
        }
        resolve([...out].sort());
      },
    );
  });
}

/**
 * Which of `abs` an agent may not read, decided by the sandbox binary itself (`check-paths`,
 * one process for the whole batch) under the readDeny of every stage that gets the index
 * (chat, implementer, spec, test-writer), each built by the sandbox's own `profileFor` from the
 * policy. No verdict is cached. A missing or broken binary rejects (`binary_missing` /
 * `sandbox_unavailable`): the index then refuses to index rather than guess.
 */
export async function deniedPaths(
  root: string,
  policy: Policy,
  abs: string[],
  sandboxBin?: string,
): Promise<boolean[]> {
  if (abs.length === 0) return [];
  const scratch = tmpdir();
  const stages = ["chat", "implementer", "spec", "test-writer"] as const;
  const profiles = stages.map((s) => profileFor(s, root, policy, scratch));
  const base = profiles[0] as (typeof profiles)[number];
  const client = new SandboxClient(
    { ...base, readDeny: [...new Set(profiles.flatMap((p) => p.readDeny))] },
    sandboxBin,
  );
  try {
    return (await client.checkPaths("read", abs)).map((v) => !v.allowed);
  } finally {
    client.dispose();
  }
}

/**
 * The regular file at `realRoot/rel` reached through real directories only: every component
 * below the root is lstat-ed and none may be a symlink (git, too, refuses paths "beyond a
 * symbolic link"). `dirs` caches directory checks for one pass. Undefined when not so.
 */
export async function realFile(
  realRoot: string,
  rel: string,
  dirs?: Map<string, boolean>,
): Promise<Stats | undefined> {
  const parts = rel.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return undefined;
  let dir = "";
  for (const part of parts.slice(0, -1)) {
    dir = dir === "" ? part : `${dir}/${part}`;
    let ok = dirs?.get(dir);
    if (ok === undefined) {
      try {
        ok = (await lstat(join(realRoot, dir))).isDirectory();
      } catch {
        ok = false;
      }
      dirs?.set(dir, ok);
    }
    if (!ok) return undefined;
  }
  try {
    const st = await lstat(join(realRoot, rel));
    return st.isFile() ? st : undefined;
  } catch {
    return undefined;
  }
}

export type ReadResult =
  | { ok: true; bytes: Buffer }
  | {
      ok: false;
      reason:
        | "not a regular file"
        | "symlinked path"
        | "changed while reading"
        | "over 1 MB"
        | "binary"
        | "unreadable";
    };

const NOFOLLOW_RO = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/**
 * Read a regular file reached through real directories (no symlink anywhere below the root,
 * `O_NOFOLLOW` on the file), then verify that the opened file is still the one a fresh lstat
 * of `realRoot/rel` finds through real directories (same dev and inode); otherwise the bytes
 * are discarded. Refuses anything over `maxBytes` or that looks binary (a NUL byte in the
 * first 8,000 bytes, git's heuristic).
 */
export async function readRepoFile(
  realRoot: string,
  rel: string,
  maxBytes = MAX_FILE_BYTES,
  hooks: { afterRead?: () => void } = {},
): Promise<ReadResult> {
  if (!(await realFile(realRoot, rel))) return { ok: false, reason: "symlinked path" };
  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(join(realRoot, rel), NOFOLLOW_RO);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === "ELOOP" ? "not a regular file" : "unreadable" };
  }
  let bytes: Buffer;
  let st: Stats;
  try {
    st = await fh.stat();
    if (!st.isFile()) return { ok: false, reason: "not a regular file" };
    if (st.size > maxBytes) return { ok: false, reason: "over 1 MB" };
    bytes = await fh.readFile();
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    await fh.close();
  }
  hooks.afterRead?.();
  const now = await realFile(realRoot, rel);
  if (!now || now.dev !== st.dev || now.ino !== st.ino) {
    return { ok: false, reason: "changed while reading" };
  }
  if (bytes.length > maxBytes) return { ok: false, reason: "over 1 MB" };
  if (bytes.subarray(0, 8000).includes(0)) return { ok: false, reason: "binary" };
  return { ok: true, bytes };
}
