import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { RewireError, stripControls } from "@rewire/core";
import { type CatalogEntry, SKILL_CATALOG } from "./catalog-data.js";
import { hashEntries, listStrict, USER_SKILL_CAPS } from "./hash.js";
import { parseSkillMd, validateSkillMd } from "./parse.js";

/**
 * Installing a skill (design decision #48), like Codex's skill installer: from a catalog id, a
 * GitHub URL or `owner/repo/path[@ref]`, or a local directory, into the user's own skill root
 * (`$XDG_CONFIG_HOME/rewire/skills/<name>`). It is installed off: turning it on is per project.
 *
 * Two steps so the user decides with the facts in front of them: `stageSkill` fetches and checks
 * (a shallow sparse git clone over HTTPS, hooks and system config off; the same limits as any user
 * skill, and no symlinks at all), and reports the name, description, licence, files and the
 * commit; `installStaged` copies exactly the bytes it hashed and records where they came from.
 * Nothing from the skill runs at either step.
 */

export type SkillOrigin =
  | { kind: "github"; repo: string; path: string; ref?: string }
  | { kind: "local"; dir: string };

export type StagedSkill = {
  name: string;
  description: string;
  /** The LICENSE file's first line, or "none stated". */
  license: string;
  files: Array<{ path: string; bytes: number }>;
  bytes: number;
  sha256: string;
  origin: SkillOrigin;
  /** The commit the files came from (GitHub). */
  commit?: string;
  /** The catalog entry, when installed from it. */
  catalog?: CatalogEntry;
  /** The checked skill directory, and the temporary directory to remove afterwards. */
  dir: string;
  temp?: string;
};

/** What an install records beside the skill (`.rewire-install.json`, never part of the skill). */
export const INSTALL_RECORD = ".rewire-install.json";

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REF = /^[A-Za-z0-9._/-]+$/;
const SEG = /^[A-Za-z0-9_.@+-]+$/;

const bad = (message: string, hint?: string): RewireError =>
  new RewireError("skill_install_failed", message, hint);

function safePath(p: string): string {
  const segs = p.split("/").filter((s) => s !== "");
  if (segs.length === 0 || segs.some((s) => s === "." || s === ".." || !SEG.test(s))) {
    throw bad(`not a usable path in a repository: ${p.slice(0, 200)}`);
  }
  return segs.join("/");
}

/** A catalog entry by id (`anthropic/pdf`) or by a name only one publisher has. */
export function findCatalogEntry(q: string): CatalogEntry | undefined {
  const byId = SKILL_CATALOG.find((e) => e.id === q);
  if (byId) return byId;
  const byName = SKILL_CATALOG.filter((e) => e.name === q);
  return byName.length === 1 ? byName[0] : undefined;
}

/**
 * Where to install from: a catalog id or unique name, `https://github.com/o/r/tree/<ref>/<path>`,
 * `o/r/<path>[@ref]`, or a local directory (absolute, `./`, `../` or `~/`).
 */
export function parseOrigin(
  spec: string,
  home: string,
): { origin: SkillOrigin; catalog?: CatalogEntry } {
  const s = spec.trim();
  const entry = findCatalogEntry(s);
  if (entry)
    return { origin: { kind: "github", repo: entry.repo, path: entry.path }, catalog: entry };
  if (s.startsWith("/") || s.startsWith("./") || s.startsWith("../") || s.startsWith("~/")) {
    const dir = s.startsWith("~/") ? join(home, s.slice(2)) : s;
    return { origin: { kind: "local", dir: isAbsolute(dir) ? dir : resolve(dir) } };
  }
  const url = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/tree\/([^/]+)\/(.+?)\/?$/.exec(s);
  if (url?.[1] && url[2] && url[3]) {
    if (!REPO.test(url[1]) || !REF.test(url[2]))
      throw bad(`not a GitHub skill URL: ${s.slice(0, 200)}`);
    return { origin: { kind: "github", repo: url[1], ref: url[2], path: safePath(url[3]) } };
  }
  const short = /^([^/@\s]+\/[^/@\s]+)\/([^@\s]+?)(?:@([^\s]+))?$/.exec(s);
  if (short?.[1] && short[2] && REPO.test(short[1])) {
    if (short[3] !== undefined && (!REF.test(short[3]) || short[3].startsWith("-"))) {
      throw bad(`not a git ref: ${short[3].slice(0, 100)}`);
    }
    return {
      origin: {
        kind: "github",
        repo: short[1],
        path: safePath(short[2]),
        ...(short[3] !== undefined ? { ref: short[3] } : {}),
      },
    };
  }
  throw bad(
    `not a skill to install: ${s.slice(0, 200)}`,
    "give a catalog name (rewire skills search), a GitHub URL, owner/repo/path[@ref], or a local directory",
  );
}

/** Test seam: runs git. */
export type GitRunner = (args: string[], cwd: string) => Promise<string>;

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_LFS_SKIP_SMUDGE: "1",
};

export const runGit: GitRunner = (args, cwd) =>
  new Promise((ok, fail) => {
    execFile(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "protocol.allow=never",
        "-c",
        "protocol.https.allow=always",
        ...args,
      ],
      { cwd, env: GIT_ENV, timeout: 180_000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) =>
        err
          ? fail(
              bad(`git ${args[0]} failed: ${stripControls(stderr || err.message).slice(0, 300)}`),
            )
          : ok(stdout.trim()),
    );
  });

async function licenseLine(dir: string): Promise<string> {
  for (const f of (await readdir(dir)).sort()) {
    if (!/^licen[cs]e/i.test(f)) continue;
    const text = await readFile(join(dir, f), "utf8").catch(() => "");
    const first = text
      .split("\n")
      .map((l) => stripControls(l).trim())
      .find((l) => l !== "");
    if (first) return first.slice(0, 120);
  }
  return "none stated";
}

/** Fetch (GitHub) or locate (local) and check one skill; nothing is installed yet. */
export async function stageSkill(
  spec: string,
  o: { home: string; cacheDir: string; git?: GitRunner },
): Promise<StagedSkill> {
  const { origin, catalog } = parseOrigin(spec, o.home);
  const git = o.git ?? runGit;
  let dir: string;
  let temp: string | undefined;
  let commit: string | undefined;
  if (origin.kind === "github") {
    await mkdir(o.cacheDir, { recursive: true, mode: 0o700 });
    temp = await mkdtemp(join(o.cacheDir, "skill-install-"));
    const clone = join(temp, "repo");
    try {
      await git(
        [
          "clone",
          "--depth",
          "1",
          "--filter=blob:none",
          "--no-checkout",
          ...(origin.ref ? ["--branch", origin.ref] : []),
          "--",
          `https://github.com/${origin.repo}.git`,
          clone,
        ],
        temp,
      );
      await git(["sparse-checkout", "set", "--no-cone", `/${origin.path}/`], clone);
      await git(["checkout"], clone);
      commit = await git(["rev-parse", "HEAD"], clone);
    } catch (e) {
      await rm(temp, { recursive: true, force: true });
      throw e;
    }
    dir = join(clone, ...origin.path.split("/"));
  } else {
    dir = await realpath(origin.dir).catch(() => {
      throw bad(`no such directory: ${origin.dir}`);
    });
  }
  try {
    if (!(await stat(dir).catch(() => undefined))?.isDirectory()) {
      throw bad(
        `${origin.kind === "github" ? `${origin.repo}/${origin.path}` : dir} is not a skill directory`,
      );
    }
    // No symlinks anywhere (installing copies files, never links), and the user-skill limits.
    const entries = await listStrict(dir, USER_SKILL_CAPS);
    if (!entries.some((e) => e.path === "SKILL.md")) throw bad("the directory has no SKILL.md");
    const text = await readFile(join(dir, "SKILL.md"), "utf8");
    const fallback = (origin.kind === "github" ? origin.path : dir).split("/").pop() ?? "";
    const { name, description } = validateSkillMd(parseSkillMd(text), fallback);
    const snap = await hashEntries(entries);
    return {
      name,
      description,
      license: await licenseLine(dir),
      files: snap.files,
      bytes: snap.files.reduce((n, f) => n + f.bytes, 0),
      sha256: snap.sha256,
      origin,
      ...(commit !== undefined ? { commit } : {}),
      ...(catalog ? { catalog } : {}),
      dir,
      ...(temp !== undefined ? { temp } : {}),
    };
  } catch (e) {
    if (temp !== undefined) await rm(temp, { recursive: true, force: true });
    throw e instanceof RewireError
      ? e
      : bad(`the skill did not pass its checks: ${(e as Error).message}`);
  }
}

/** Removes a staged skill's temporary files (after an install, or when the user said no). */
export async function discardStaged(s: StagedSkill): Promise<void> {
  if (s.temp !== undefined) await rm(s.temp, { recursive: true, force: true });
}

/**
 * Copies a staged skill into `root/<name>` (the user's skill root): exactly the files that were
 * hashed, re-hashed while copying (a change since staging is refused), then `.rewire-install.json`.
 * An existing skill of that name is refused unless `replace`.
 */
export async function installStaged(
  s: StagedSkill,
  root: string,
  o: { replace?: boolean; now?: () => Date } = {},
): Promise<{ dir: string }> {
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const dest = join(root, s.name);
    const exists = await stat(dest).then(
      () => true,
      () => false,
    );
    if (exists && !o.replace) {
      throw bad(
        `a skill named ${s.name} is already installed at ${dest}`,
        "remove it first, or install again with --replace",
      );
    }
    const tmp = await mkdtemp(join(root, `.${s.name}.installing-`));
    try {
      const copy = await hashEntries(await listStrict(s.dir, USER_SKILL_CAPS), tmp);
      if (copy.sha256 !== s.sha256) throw bad("the skill's files changed after they were checked");
      const record = {
        version: 1,
        name: s.name,
        sha256: s.sha256,
        license: s.license,
        installedAt: (o.now ?? (() => new Date()))().toISOString(),
        ...(s.catalog ? { catalog: s.catalog.id } : {}),
        ...(s.origin.kind === "github"
          ? {
              repo: s.origin.repo,
              path: s.origin.path,
              ref: s.origin.ref ?? null,
              commit: s.commit,
            }
          : { local: s.origin.dir }),
      };
      await writeFile(join(tmp, INSTALL_RECORD), `${JSON.stringify(record, null, 2)}\n`, {
        mode: 0o600,
      });
      if (exists) await rm(dest, { recursive: true, force: true });
      await rename(tmp, dest);
    } catch (e) {
      await rm(tmp, { recursive: true, force: true });
      throw e;
    }
    return { dir: dest };
  } finally {
    await discardStaged(s);
  }
}
