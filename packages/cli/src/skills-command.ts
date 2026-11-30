import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import { RewireError } from "@rewire/core";
import {
  activeNames,
  discardStaged,
  discoverSkills,
  installStaged,
  type SkillHit,
  type StagedSkill,
  searchSkills,
  setActive,
  stageSkill,
} from "@rewire/skills";
import { oneLine } from "./sanitize.js";
import { xdgDirs } from "./xdg.js";

export const SKILLS_USAGE = `usage:
  rewire skills [list] [--repo <path>]          skills here, and which are on for this project
  rewire skills search <words> [--repo <path>]  search the skills here and the catalog
  rewire skills on <name> [--repo <path>]       turn a skill on for this project
  rewire skills off <name> [--repo <path>]      turn it off
  rewire skills install <source> [--on] [--replace] [--yes] [--repo <path>]
      <source>: a catalog name (anthropic/pdf, xlsx), a GitHub URL, owner/repo/path[@ref],
      or a local directory. Shows the licence and files, then asks. --on also turns it on here.
Skills are off by default: only the ones you turn on for a project load in it.
`;

export type SkillsIo = {
  stdout: Writable;
  stdin: Readable;
  cwd: string;
  env: NodeJS.ProcessEnv;
  interactive: boolean;
  /** Test seams. */
  confirm?: (question: string) => Promise<boolean>;
  stage?: typeof stageSkill;
};

/** Where things live: the activation store, the user's skill root and the staging cache. */
export function skillPaths(env: NodeJS.ProcessEnv): {
  store: string;
  root: string;
  cache: string;
  home: string;
  xdgConfig: string;
} {
  const { home, xdgConfig, cacheDir } = xdgDirs(env);
  return {
    store: join(xdgConfig, "rewire", "projects.json"),
    root: join(xdgConfig, "rewire", "skills"),
    cache: join(cacheDir, "rewire"),
    home,
    xdgConfig,
  };
}

const line = (s: string): string => oneLine(s, 200);

export function hitLine(h: SkillHit): string {
  if (h.kind === "here") {
    return `${h.on ? "on " : "off"}  ${h.skill.name}  (${h.skill.source})  ${line(h.skill.description)}`;
  }
  return `     ${h.entry.id}  (catalog, ${h.entry.license})  ${line(h.entry.description)}`;
}

export function stagedLines(s: StagedSkill): string[] {
  const from =
    s.origin.kind === "github"
      ? `github.com/${s.origin.repo}/${s.origin.path}${s.commit ? ` @ ${s.commit.slice(0, 12)}` : ""}`
      : s.origin.dir;
  return [
    `skill: ${s.name}`,
    `description: ${line(s.description)}`,
    `from: ${from}`,
    `licence: ${line(s.license)}${s.catalog ? ` (catalog: ${s.catalog.license})` : ""}`,
    `files: ${s.files.length} (${Math.round(s.bytes / 1024)} KiB), sha256 ${s.sha256.slice(0, 16)}…`,
    ...(s.catalog?.terms
      ? [
          `terms: installing it means you accept ${s.catalog.terms}${s.catalog.beta ? " (its publisher calls it a beta)" : ""}`,
        ]
      : []),
  ];
}

async function ask(io: SkillsIo, q: string): Promise<boolean> {
  if (io.confirm) return io.confirm(q);
  const rl = createInterface({ input: io.stdin, output: io.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(q)).trim());
  } finally {
    rl.close();
  }
}

/** `rewire skills …`; returns the exit code. */
export async function skillsCommand(
  o: {
    action: string | undefined;
    args: string[];
    repo?: string | undefined;
    on?: boolean;
    replace?: boolean;
    yes?: boolean;
  },
  io: SkillsIo,
): Promise<number> {
  const repo = resolve(io.cwd, o.repo ?? ".");
  const p = skillPaths(io.env);
  const out = (s: string): void => void io.stdout.write(`${s}\n`);
  const here = async () =>
    (await discoverSkills({ home: p.home, xdgConfig: p.xdgConfig, repo })).skills;

  switch (o.action ?? "list") {
    case "list": {
      const on = await activeNames(p.store, repo);
      const hits = searchSkills("", await here(), on, []);
      if (hits.length === 0)
        out("no skills here yet: rewire skills search <words> finds some to install");
      for (const h of hits) out(hitLine(h));
      out(`${on.size} on for ${repo}`);
      return 0;
    }
    case "search": {
      const q = o.args.join(" ");
      const hits = searchSkills(q, await here(), await activeNames(p.store, repo));
      if (hits.length === 0) out(`no skill matches ${JSON.stringify(line(q))}`);
      for (const h of hits.slice(0, 40)) out(hitLine(h));
      if (hits.length > 40) out(`… ${hits.length - 40} more: narrow the search`);
      return 0;
    }
    case "on":
    case "off": {
      const name = o.args[0];
      if (name === undefined || o.args.length > 1)
        throw new RewireError("usage", `rewire skills ${o.action} <name>`);
      const turnOn = o.action === "on";
      if (turnOn && !(await here()).some((s) => s.name === name)) {
        throw new RewireError(
          "skill_not_found",
          `no skill named ${line(name)} is installed`,
          `install it first: rewire skills install ${line(name)}`,
        );
      }
      const now = await setActive(p.store, repo, name, turnOn);
      out(
        `${name} is ${turnOn ? "on" : "off"} for ${repo} (${now.size} on); it applies to new sessions and runs`,
      );
      return 0;
    }
    case "install": {
      const spec = o.args[0];
      if (spec === undefined || o.args.length > 1)
        throw new RewireError("usage", "rewire skills install <source>");
      const staged = await (io.stage ?? stageSkill)(spec, { home: p.home, cacheDir: p.cache });
      for (const l of stagedLines(staged)) out(l);
      if (!o.yes) {
        if (!io.interactive) {
          await discardStaged(staged);
          throw new RewireError("usage", "not installed: confirm in a terminal, or pass --yes");
        }
        if (!(await ask(io, `Install ${staged.name} into ${p.root}? [y/N] `))) {
          await discardStaged(staged);
          out("not installed");
          return 0;
        }
      }
      const { dir } = await installStaged(staged, p.root, { replace: o.replace === true });
      out(`installed ${staged.name} at ${dir} (off)`);
      if (o.on) {
        await setActive(p.store, repo, staged.name, true);
        out(`${staged.name} is on for ${repo}`);
      } else out(`turn it on for a project: rewire skills on ${staged.name}`);
      return 0;
    }
    default:
      throw new RewireError("usage", `unknown skills action: ${line(o.action ?? "")}`);
  }
}
