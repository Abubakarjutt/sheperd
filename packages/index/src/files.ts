import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Policy } from "@rewire/policy";
import { profileFor, readDenyMatcher } from "@rewire/sandbox";

/** Files over this are never indexed. */
export const MAX_FILE_BYTES = 1024 * 1024;
const LIST_TIMEOUT_MS = 30_000;

/**
 * What git would track: `git ls-files --cached --others --exclude-standard` (so .gitignore
 * holds), host side, as repo-relative paths. Our own state (`.rewire/`) is never listed.
 */
export function listRepoFiles(root: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [
        "-c",
        "core.quotePath=false",
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
      ],
      { cwd: root, maxBuffer: 256 * 1024 * 1024, timeout: LIST_TIMEOUT_MS, encoding: "utf8" },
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
 * Whether an agent may not read `abs`: the readDeny of the sandbox profiles of every stage
 * that gets the index (chat and implementer; spec and test-writer read under the same rules),
 * built by the sandbox's own `profileFor` from the policy, so the index can never show what
 * `read` would refuse. Returns the matching rule.
 */
export function readDenied(root: string, policy: Policy): (abs: string) => string | undefined {
  const scratch = tmpdir();
  const stages = ["chat", "implementer", "spec", "test-writer"] as const;
  const profiles = stages.map((s) => profileFor(s, root, policy, scratch));
  const base = profiles[0] as (typeof profiles)[number];
  return readDenyMatcher({ ...base, readDeny: [...new Set(profiles.flatMap((p) => p.readDeny))] });
}

export type ReadResult =
  | { ok: true; bytes: Buffer }
  | { ok: false; reason: "not a regular file" | "over 1 MB" | "binary" | "unreadable" };

const NOFOLLOW_RO = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/**
 * Read a regular file without following a final symlink (a link could point at a denied file
 * outside the repo), refusing anything over `maxBytes` or that looks binary (a NUL byte in the
 * first 8,000 bytes, git's heuristic).
 */
export async function readRepoFile(
  root: string,
  rel: string,
  maxBytes = MAX_FILE_BYTES,
): Promise<ReadResult> {
  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(join(root, rel), NOFOLLOW_RO);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === "ELOOP" ? "not a regular file" : "unreadable" };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { ok: false, reason: "not a regular file" };
    if (st.size > maxBytes) return { ok: false, reason: "over 1 MB" };
    const bytes = await fh.readFile();
    if (bytes.length > maxBytes) return { ok: false, reason: "over 1 MB" };
    if (bytes.subarray(0, 8000).includes(0)) return { ok: false, reason: "binary" };
    return { ok: true, bytes };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    await fh.close();
  }
}
