import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  activeNames,
  type GitRunner,
  INSTALL_RECORD,
  installStaged,
  parseOrigin,
  resolveSkills,
  SKILL_CATALOG,
  type Skill,
  setActive,
  stageSkill,
} from "../src/index.js";

const tmp = (p = "rewire-skills-") => realpathSync(mkdtempSync(join(tmpdir(), p)));
const skillMd = (name: string, d = "does a thing") =>
  `---\nname: ${name}\ndescription: ${d}\n---\n\nBody.\n`;

function skillDir(name: string, extra: Record<string, string> = {}): string {
  const d = join(tmp(), name);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "SKILL.md"), skillMd(name));
  writeFileSync(join(d, "LICENSE.txt"), "\n   Apache License\nVersion 2.0\n");
  for (const [p, c] of Object.entries(extra)) {
    mkdirSync(join(d, p, ".."), { recursive: true });
    writeFileSync(join(d, p), c);
  }
  return d;
}

const found = (name: string, source: "user" | "repo", shadowed = false): Skill => ({
  name,
  description: "d",
  source,
  dir: `/x/${source}/${name}`,
  files: [],
  body: "",
  modelInvocable: true,
  ...(shadowed ? { shadowed } : {}),
});

describe("activation (#48)", () => {
  test("off by default: only names turned on for this project load; repo ones still need trust", () => {
    const all = [
      found("tdd", "user"),
      found("pdf", "user"),
      found("lint", "repo"),
      found("ci", "repo"),
    ];
    expect(resolveSkills(all, false, new Set()).active).toEqual([]);
    expect(resolveSkills(all, false, new Set()).pendingRepo).toEqual([]);
    const r = resolveSkills(all, false, new Set(["tdd", "lint"]));
    expect(r.active.map((s) => s.name)).toEqual(["tdd"]);
    expect(r.pendingRepo.map((s) => s.name)).toEqual(["lint"]);
    expect(resolveSkills(all, true, new Set(["lint"])).active.map((s) => s.name)).toEqual(["lint"]);
  });

  test("per project, per user, outside the repo; any path to the repo is the same project", async () => {
    const store = join(tmp(), "projects.json");
    const a = tmp("repo-a-");
    const b = tmp("repo-b-");
    expect(await activeNames(store, a)).toEqual(new Set());
    await setActive(store, a, "pdf", true);
    await setActive(store, a, "tdd", true);
    await setActive(store, b, "xlsx", true);
    expect(await activeNames(store, `${a}/.`)).toEqual(new Set(["pdf", "tdd"]));
    await setActive(store, a, "pdf", false);
    expect(await activeNames(store, a)).toEqual(new Set(["tdd"]));
    expect(await activeNames(store, b)).toEqual(new Set(["xlsx"]));
    expect(existsSync(join(a, ".rewire"))).toBe(false);
    const raw = JSON.parse(readFileSync(store, "utf8"));
    expect(raw.projects[a]).toEqual({ skills: ["tdd"] });
  });

  test("a bad name is refused; junk in the file is ignored, not loaded", async () => {
    const store = join(tmp(), "projects.json");
    const r = tmp();
    await expect(setActive(store, r, "../evil", true)).rejects.toMatchObject({ code: "usage" });
    writeFileSync(store, JSON.stringify({ projects: { [r]: { skills: ["ok", "../x", 3] } } }));
    expect(await activeNames(store, r)).toEqual(new Set(["ok"]));
  });
});

describe("catalog (#48)", () => {
  test("ids are unique; every entry names its repo, path and licence", () => {
    const ids = SKILL_CATALOG.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const e of SKILL_CATALOG) {
      expect(e.id).toBe(`${e.publisher}/${e.name}`);
      expect(["anthropics/skills", "openai/skills"]).toContain(e.repo);
      expect(e.path.startsWith("skills/")).toBe(true);
      expect(e.license.length).toBeGreaterThan(0);
    }
    expect(ids).toContain("anthropic/pdf");
    expect(ids).toContain("openai/pdf");
  });

  test("licences: only open ones carry the skill's own text; Figma shows its terms; none unlicensed", () => {
    expect(new Set(SKILL_CATALOG.map((e) => e.license))).toEqual(
      new Set(["Apache-2.0", "MIT", "Figma Developer Terms"]),
    );
    expect(SKILL_CATALOG.map((e) => e.id)).not.toContain("anthropic/doc-coauthoring");
    for (const e of SKILL_CATALOG.filter((x) => x.license === "Figma Developer Terms")) {
      expect(e.terms).toBe("https://www.figma.com/legal/developer-terms/");
      expect(e.beta).toBe(true);
      expect(e.description).toContain("(rewire's summary");
    }
    for (const e of SKILL_CATALOG.filter((x) => x.license !== "Figma Developer Terms")) {
      expect(e.terms).toBeUndefined();
    }
  });
});

describe("install (#48)", () => {
  test("sources: catalog id, unique name, GitHub URL, owner/repo/path@ref, local dir", () => {
    expect(parseOrigin("anthropic/xlsx", "/h").catalog?.id).toBe("anthropic/xlsx");
    expect(parseOrigin("xlsx", "/h").origin).toEqual({
      kind: "github",
      repo: "anthropics/skills",
      path: "skills/xlsx",
    });
    expect(() => parseOrigin("pdf", "/h")).toThrow(); // two publishers: ambiguous, not a catalog hit
    expect(parseOrigin("https://github.com/o/r/tree/main/skills/x", "/h").origin).toEqual({
      kind: "github",
      repo: "o/r",
      ref: "main",
      path: "skills/x",
    });
    expect(parseOrigin("o/r/skills/x@v1.2", "/h").origin).toEqual({
      kind: "github",
      repo: "o/r",
      path: "skills/x",
      ref: "v1.2",
    });
    expect(parseOrigin("~/my/skill", "/h").origin).toEqual({ kind: "local", dir: "/h/my/skill" });
    expect(() => parseOrigin("o/r/../../etc", "/h")).toThrow(/not a usable path/);
    expect(() => parseOrigin("o/r/x@--upload-pack=evil", "/h")).toThrow(/not a git ref/);
  });

  test("a GitHub skill is staged by a sparse clone, then installed off with its record", async () => {
    const src = skillDir("my-skill", { "scripts/run.py": "print(1)\n" });
    const calls: string[][] = [];
    const git: GitRunner = async (args, cwd) => {
      calls.push(args);
      if (args[0] === "clone") {
        const dest = args[args.length - 1] as string;
        mkdirSync(join(dest, "skills"), { recursive: true });
        // the checkout: copy the fixture into place
        const { cpSync } = await import("node:fs");
        cpSync(src, join(dest, "skills", "my-skill"), { recursive: true });
      }
      if (args[0] === "rev-parse") return "a".repeat(40);
      return cwd;
    };
    const cache = tmp();
    const staged = await stageSkill("o/r/skills/my-skill", { home: "/h", cacheDir: cache, git });
    expect(calls[0]?.slice(0, 5)).toEqual([
      "clone",
      "--depth",
      "1",
      "--filter=blob:none",
      "--no-checkout",
    ]);
    expect(calls[0]).toContain("https://github.com/o/r.git");
    expect(calls[1]).toEqual(["sparse-checkout", "set", "--no-cone", "/skills/my-skill/"]);
    expect(staged).toMatchObject({
      name: "my-skill",
      description: "does a thing",
      license: "Apache License",
      commit: "a".repeat(40),
    });
    expect(staged.files.map((f) => f.path).sort()).toEqual([
      "LICENSE.txt",
      "SKILL.md",
      "scripts/run.py",
    ]);
    const root = join(tmp(), "skills");
    const { dir } = await installStaged(staged, root, { now: () => new Date(0) });
    expect(readFileSync(join(dir, "scripts", "run.py"), "utf8")).toBe("print(1)\n");
    expect(JSON.parse(readFileSync(join(dir, INSTALL_RECORD), "utf8"))).toMatchObject({
      name: "my-skill",
      repo: "o/r",
      path: "skills/my-skill",
      commit: "a".repeat(40),
      sha256: staged.sha256,
    });
    expect(existsSync(staged.temp as string)).toBe(false);
    // Installing again needs --replace.
    const again = await stageSkill(src, { home: "/h", cacheDir: cache });
    await expect(installStaged(again, root)).rejects.toMatchObject({
      code: "skill_install_failed",
    });
    await expect(
      installStaged(await stageSkill(src, { home: "/h", cacheDir: cache }), root, {
        replace: true,
      }),
    ).resolves.toBeDefined();
  });

  test("a skill with a symlink, or without SKILL.md, is refused", async () => {
    const withLink = skillDir("linky");
    symlinkSync("/etc/hosts", join(withLink, "hosts"));
    await expect(stageSkill(withLink, { home: "/h", cacheDir: tmp() })).rejects.toThrow();
    const empty = join(tmp(), "nothing");
    mkdirSync(empty);
    await expect(stageSkill(empty, { home: "/h", cacheDir: tmp() })).rejects.toThrow(/SKILL\.md/);
  });
});
