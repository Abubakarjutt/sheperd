import { randomBytes } from "node:crypto";
import { chmod, lstat, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { RewireError } from "@rewire/core";
import { trustKey, withLock } from "./trust.js";

/**
 * Which skills are on for which project (design decision #48). Skills are off by default: a found
 * or installed skill loads into a session only once the user turned it on for that project. The
 * list is the user's own, outside every repo (`$XDG_CONFIG_HOME/rewire/projects.json`), keyed by
 * the repo's realpath like the trust store, so nothing in a repo can turn a skill on.
 */

export type Activation = { readonly projects: ReadonlyMap<string, ReadonlySet<string>> };

/** A skill name: what SKILL.md frontmatter allows (`validateSkillMd`). */
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

const unreadable = (path: string, why: string): RewireError =>
  new RewireError(
    "activation_store_unreadable",
    `${path} cannot be read: ${why}`,
    "fix or remove the file; turning a skill on rewrites it",
  );

function parse(text: string, path: string): Map<string, Set<string>> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw unreadable(path, "not JSON");
  }
  const projects = new Map<string, Set<string>>();
  const p = (raw as { projects?: unknown })?.projects;
  if (p === undefined) return projects;
  if (typeof p !== "object" || p === null || Array.isArray(p))
    throw unreadable(path, "no projects map");
  for (const [repo, v] of Object.entries(p)) {
    const skills = (v as { skills?: unknown })?.skills;
    if (!Array.isArray(skills)) continue;
    projects.set(
      repo,
      new Set(skills.filter((s): s is string => typeof s === "string" && NAME.test(s))),
    );
  }
  return projects;
}

async function read(path: string): Promise<Map<string, Set<string>>> {
  try {
    if ((await lstat(path)).isSymbolicLink()) throw unreadable(path, "it is a symlink");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw e;
  }
  return parse(await readFile(path, "utf8"), path);
}

/** The whole store (an absent file is empty). Throws `activation_store_unreadable`. */
export async function loadActivation(path: string): Promise<Activation> {
  return { projects: await read(path) };
}

/** The names on for `repo` (any path to it: the key is its realpath). */
export async function activeNames(path: string, repo: string): Promise<Set<string>> {
  const key = await trustKey(repo);
  return new Set((await read(path)).get(key) ?? []);
}

/** Turns `name` on or off for `repo`; a locked read-merge-write, atomic and mode 0600. */
export async function setActive(
  path: string,
  repo: string,
  name: string,
  on: boolean,
): Promise<Set<string>> {
  if (!NAME.test(name)) throw new RewireError("usage", `not a skill name: ${name.slice(0, 80)}`);
  const key = await trustKey(repo);
  return await withLock(path, async () => {
    const all = await read(path);
    const set = new Set(all.get(key) ?? []);
    if (on) set.add(name);
    else set.delete(name);
    if (set.size === 0) all.delete(key);
    else all.set(key, set);
    const projects: Record<string, { skills: string[] }> = Object.create(null);
    for (const [k, v] of [...all].sort(([a], [b]) => (a < b ? -1 : 1))) {
      projects[k] = { skills: [...v].sort() };
    }
    const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify({ version: 1, projects }, null, 2)}\n`, {
        mode: 0o600,
      });
      await chmod(tmp, 0o600);
      await rename(tmp, path);
    } catch (e) {
      await unlink(tmp).catch(() => {});
      throw e;
    }
    return set;
  });
}
