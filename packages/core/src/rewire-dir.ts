import { execFile } from "node:child_process";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * `<repo>/.rewire` holds chat transcripts, run logs, worktrees and caches: never repository
 * content. rewire keeps git away from it with its own `.rewire/.gitignore` (`*`, which also
 * ignores the file itself), written the first time rewire uses a repo, so `git add -A` can never
 * commit a transcript (one once reached a public repository). An existing file is left alone.
 */
export const REWIRE_GITIGNORE =
  "# rewire's own data (transcripts, logs, worktrees): never commit it.\n*\n";

export async function ensureRewireDir(repo: string): Promise<string> {
  const dir = join(repo, ".rewire");
  await mkdir(dir, { recursive: true });
  await writeRewireIgnore(dir);
  return dir;
}

/**
 * Writes `<dir>/.gitignore` unless something is already there. `wx` (O_EXCL) never follows or
 * replaces an existing entry, symlinks included. Never throws.
 */
export async function writeRewireIgnore(dir: string): Promise<void> {
  const ignore = join(dir, ".gitignore");
  try {
    await lstat(ignore);
    return;
  } catch {}
  try {
    await writeFile(ignore, REWIRE_GITIGNORE, { flag: "wx" });
  } catch {
    // Another process wrote it first, or the directory is read-only: nothing to do.
  }
}

/**
 * Paths under `.rewire/` that git already tracks (committed before the ignore file existed);
 * empty when none or when `repo` is not a git repository. Hooks and fsmonitor are off.
 */
export function trackedRewireFiles(repo: string): Promise<string[]> {
  return new Promise((done) => {
    execFile(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "ls-files",
        "-z",
        "--",
        ".rewire",
      ],
      { cwd: repo, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) =>
        done(
          err
            ? []
            : String(stdout)
                .split("\0")
                .filter((p) => p !== ""),
        ),
    );
  });
}

/** The one-line warning for tracked `.rewire/` files, or undefined when there are none. */
export function trackedRewireWarning(paths: readonly string[]): string | undefined {
  if (paths.length === 0) return undefined;
  return `warning: git tracks ${paths.length} file${paths.length === 1 ? "" : "s"} under .rewire/ (rewire's transcripts and logs, which a push publishes): untrack them with git rm -r --cached .rewire, then commit`;
}
