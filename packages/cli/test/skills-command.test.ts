import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { describe, expect, test, vi } from "vitest";
import { skillsCommand } from "../src/skills-command.js";

const tmp = (p = "rewire-skills-cli-") => realpathSync(mkdtempSync(join(tmpdir(), p)));

function setup() {
  const home = tmp("home-");
  const xdg = join(home, ".config");
  const repo = tmp("repo-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  const src = join(tmp("src-"), "my-skill");
  mkdirSync(src, { recursive: true });
  writeFileSync(
    join(src, "SKILL.md"),
    "---\nname: my-skill\ndescription: formats invoices\n---\n\nBody.\n",
  );
  writeFileSync(join(src, "LICENSE"), "MIT License\n");
  let out = "";
  const stdout = new Writable({
    write(c, _e, cb) {
      out += String(c);
      cb();
    },
  });
  const confirm = vi.fn(async () => true);
  const io = {
    stdout,
    stdin: new PassThrough(),
    cwd: repo,
    env: { HOME: home, XDG_CONFIG_HOME: xdg, XDG_CACHE_HOME: join(home, ".cache") },
    interactive: true,
    confirm,
  };
  const run = (action: string, args: string[] = [], extra: object = {}) =>
    skillsCommand({ action, args, ...extra }, io);
  return { home, xdg, repo, src, run, out: () => out, confirm, reset: () => (out = "") };
}

describe("rewire skills (#48)", () => {
  test("install shows licence and files, asks, installs off; on and off are per project", async () => {
    const t = setup();
    expect(await t.run("install", [t.src])).toBe(0);
    expect(t.out()).toContain("skill: my-skill");
    expect(t.out()).toContain("licence: MIT License");
    expect(t.confirm).toHaveBeenCalledWith(
      `Install my-skill into ${join(t.xdg, "rewire", "skills")}? [y/N] `,
    );
    expect(t.out()).toContain("(off)");
    expect(existsSync(join(t.xdg, "rewire", "skills", "my-skill", "SKILL.md"))).toBe(true);
    t.reset();
    await t.run("list");
    expect(t.out()).toContain("off  my-skill  (user)  formats invoices");
    expect(t.out()).toContain(`0 on for ${t.repo}`);
    await t.run("on", ["my-skill"]);
    const store = JSON.parse(readFileSync(join(t.xdg, "rewire", "projects.json"), "utf8"));
    expect(store.projects[t.repo]).toEqual({ skills: ["my-skill"] });
    t.reset();
    await t.run("list");
    expect(t.out()).toContain("on   my-skill");
    await t.run("off", ["my-skill"]);
    expect(
      JSON.parse(readFileSync(join(t.xdg, "rewire", "projects.json"), "utf8")).projects,
    ).toEqual({});
  });

  test("search covers the skills here and the catalog", async () => {
    const t = setup();
    await t.run("search", ["spreadsheet"]);
    expect(t.out()).toContain("anthropic/xlsx  (catalog, Apache-2.0)");
  });

  test("turning on a skill that is not installed says how to install it", async () => {
    const t = setup();
    await expect(t.run("on", ["xlsx"])).rejects.toMatchObject({ code: "skill_not_found" });
  });

  test("without a terminal, install needs --yes; with --on it is turned on here", async () => {
    const t = setup();
    const noTty = {
      ...t,
      run: (a: string, args: string[], extra: object = {}) =>
        skillsCommand(
          { action: a, args, ...extra },
          {
            stdout: new Writable({ write: (_c, _e, cb) => cb() }),
            stdin: new PassThrough(),
            cwd: t.repo,
            env: { HOME: t.home, XDG_CONFIG_HOME: t.xdg, XDG_CACHE_HOME: join(t.home, ".cache") },
            interactive: false,
          },
        ),
    };
    await expect(noTty.run("install", [t.src])).rejects.toMatchObject({ code: "usage" });
    expect(await noTty.run("install", [t.src], { yes: true, on: true })).toBe(0);
    const store = JSON.parse(readFileSync(join(t.xdg, "rewire", "projects.json"), "utf8"));
    expect(store.projects[t.repo]).toEqual({ skills: ["my-skill"] });
  });
});
