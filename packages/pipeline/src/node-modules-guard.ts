import { lstat, readlink, realpath, stat, symlink } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { RewireError } from "@rewire/core";
import { trustedGit } from "@rewire/sandbox";

/** A workspace package's node_modules linked from the repo (`packages/a/node_modules`). */
export type NestedLink = { path: string; target: string };

/**
 * What `<wt>/node_modules` was when the orchestrator set it up (R33). Gates run
 * `<wt>/node_modules/.bin` tools, so every later check compares against this state. `nested`
 * lists the workspace packages' own node_modules links (pnpm and yarn workspaces keep a
 * package's dependencies there), checked the same way.
 */
export type NodeModulesState = (
  | { kind: "absent" }
  | { kind: "link"; target: string }
  | { kind: "dir"; dev: number; ino: number }
) & { nested?: NestedLink[] };

/**
 * Share the repo's node_modules with the worktree (no install, #26) whenever the repo has a
 * node_modules directory, whatever .gitignore says (the final commit excludes it explicitly).
 * A node_modules the worktree already has (tracked) is left alone and recorded as found.
 * Workspace packages' node_modules are linked too (see {@link linkNestedNodeModules}).
 */
export async function linkNodeModules(repo: string, wt: string): Promise<NodeModulesState> {
  const top = await linkTop(repo, wt);
  const nested = await linkNestedNodeModules(repo, wt);
  return nested.length > 0 ? { ...top, nested } : top;
}

async function linkTop(repo: string, wt: string): Promise<NodeModulesState> {
  const dst = join(wt, "node_modules");
  const existing = await lstat(dst).catch(() => undefined);
  if (existing) {
    if (existing.isSymbolicLink()) return { kind: "link", target: await readlink(dst) };
    return { kind: "dir", dev: existing.dev, ino: existing.ino };
  }
  let target: string;
  try {
    target = await realpath(join(repo, "node_modules"));
    if (!(await stat(target)).isDirectory()) return { kind: "absent" };
  } catch {
    return { kind: "absent" };
  }
  await link(target, dst);
  return { kind: "link", target };
}

async function link(target: string, dst: string): Promise<void> {
  try {
    await symlink(target, dst, "dir");
  } catch (e) {
    // M8: an escalation with the worktree kept, never a crash (exit 1).
    throw new RewireError(
      "node_modules_link_failed",
      `cannot link node_modules into the worktree: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

const inside = (p: string, dir: string): boolean =>
  p.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/**
 * Link `<repo>/<pkg>/node_modules` into the worktree for every directory `<pkg>` holding a
 * tracked package.json, when the repo has that directory (a real directory inside the repo)
 * and the worktree has neither it nor anything at that path. Only paths git ignores in the
 * worktree are linked, so `git add -A` can never stage one (the final commit's node_modules
 * check is still the guarantee). The links sit under `**\/node_modules/**`, which every agent
 * stage is write-denied, and the targets lie outside the worktree; R33 checks them like the
 * top-level link. Without git (or a package.json) nothing is linked.
 */
export async function linkNestedNodeModules(repo: string, wt: string): Promise<NestedLink[]> {
  const listed = await trustedGit(wt, [
    "ls-files",
    "-z",
    "--cached",
    "--",
    ":(glob)**/package.json",
  ]).catch(() => undefined);
  if (listed?.code !== 0) return [];
  const dirs = [
    ...new Set(
      listed.stdout
        .split("\0")
        .filter((p) => p.includes("/"))
        .map((p) => dirname(p))
        .filter((d) => !d.split("/").includes("node_modules")),
    ),
  ].sort();
  if (dirs.length === 0) return [];
  let realRepo: string;
  try {
    realRepo = await realpath(repo);
  } catch {
    return [];
  }
  const candidates: NestedLink[] = [];
  for (const d of dirs) {
    const path = `${d}/node_modules`;
    if (await lstat(join(wt, path)).catch(() => undefined)) continue;
    const parent = await lstat(join(wt, d)).catch(() => undefined);
    if (!parent?.isDirectory()) continue;
    try {
      // The repo's own directory, never a link out of it (the real path must stay inside).
      const target = await realpath(join(repo, path));
      if (!inside(target, realRepo) || !(await stat(target)).isDirectory()) continue;
      if ((await realpath(join(wt, d))) !== join(await realpath(wt), d)) continue;
      candidates.push({ path, target });
    } catch {
      // the repo has no node_modules there
    }
  }
  if (candidates.length === 0) return [];
  // Newline-separated (`-z` needs --stdin); a quoted unusual name simply is not linked.
  const ignored = await trustedGit(wt, [
    "-c",
    "core.quotepath=off",
    "check-ignore",
    "--",
    ...candidates.map((c) => c.path),
  ]).catch(() => undefined);
  if (!ignored || (ignored.code !== 0 && ignored.code !== 1)) return [];
  const ok = new Set(ignored.stdout.split("\n").filter(Boolean));
  const linked: NestedLink[] = [];
  for (const c of candidates) {
    if (!ok.has(c.path)) continue;
    await link(c.target, join(wt, c.path));
    linked.push(c);
  }
  return linked;
}

/**
 * True when `<wt>/node_modules` differs from the recorded state: anything appearing where there
 * was nothing, a link gone, replaced or retargeted, or a directory swapped for another node.
 * The same for every nested link. Platform independent: never relies on the sandbox.
 */
export async function nodeModulesTampered(wt: string, state: NodeModulesState): Promise<boolean> {
  for (const n of state.nested ?? []) {
    const dst = join(wt, n.path);
    const now = await lstat(dst).catch(() => undefined);
    if (!now?.isSymbolicLink()) return true;
    if ((await readlink(dst).catch(() => undefined)) !== n.target) return true;
  }
  const dst = join(wt, "node_modules");
  const now = await lstat(dst).catch(() => undefined);
  switch (state.kind) {
    case "absent":
      return now !== undefined;
    case "link":
      if (!now?.isSymbolicLink()) return true;
      return (await readlink(dst).catch(() => undefined)) !== state.target;
    case "dir":
      return (
        now === undefined ||
        now.isSymbolicLink() ||
        !now.isDirectory() ||
        now.dev !== state.dev ||
        now.ino !== state.ino
      );
  }
}

/** The nested links' worktree-relative paths, which the R38 prune must keep. */
export function nestedLinkPaths(state: NodeModulesState | undefined): Set<string> {
  return new Set((state?.nested ?? []).map((n) => n.path));
}
