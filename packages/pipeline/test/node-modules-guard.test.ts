import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import {
  linkNodeModules,
  nestedLinkPaths,
  nodeModulesTampered,
} from "../src/node-modules-guard.js";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "rewire-nmguard-")));
  dirs.push(d);
  return d;
};

describe("node_modules state guard (R33)", () => {
  test("absent: any node_modules appearing later is tamper", async () => {
    const repo = tmp();
    const wt = tmp();
    const state = await linkNodeModules(repo, wt);
    expect(state).toEqual({ kind: "absent" });
    expect(await nodeModulesTampered(wt, state)).toBe(false);
    mkdirSync(join(wt, "node_modules", ".bin"), { recursive: true });
    expect(await nodeModulesTampered(wt, state)).toBe(true);
  });

  test("absent: a planted symlink is tamper too", async () => {
    const wt = tmp();
    const state = await linkNodeModules(tmp(), wt);
    symlinkSync(tmp(), join(wt, "node_modules"));
    expect(await nodeModulesTampered(wt, state)).toBe(true);
  });

  test("link: a swapped target or a replaced directory is tamper", async () => {
    const repo = tmp();
    mkdirSync(join(repo, "node_modules"));
    const wt = tmp();
    const state = await linkNodeModules(repo, wt);
    expect(state).toEqual({ kind: "link", target: join(repo, "node_modules") });
    expect(await nodeModulesTampered(wt, state)).toBe(false);
    rmSync(join(wt, "node_modules"));
    symlinkSync(tmp(), join(wt, "node_modules"));
    expect(await nodeModulesTampered(wt, state)).toBe(true);
    rmSync(join(wt, "node_modules"));
    mkdirSync(join(wt, "node_modules"));
    expect(await nodeModulesTampered(wt, state)).toBe(true);
    rmSync(join(wt, "node_modules"), { recursive: true });
    expect(await nodeModulesTampered(wt, state)).toBe(true);
  });

  test("dir: a pre-existing directory must keep its identity", async () => {
    const repo = tmp();
    mkdirSync(join(repo, "node_modules"));
    const wt = tmp();
    mkdirSync(join(wt, "node_modules"));
    const state = await linkNodeModules(repo, wt);
    expect(state.kind).toBe("dir");
    expect(await nodeModulesTampered(wt, state)).toBe(false);
    rmSync(join(wt, "node_modules"), { recursive: true });
    mkdirSync(join(wt, "node_modules"));
    // a fresh directory may reuse the inode on some filesystems; a symlink never matches
    rmSync(join(wt, "node_modules"), { recursive: true });
    symlinkSync(join(repo, "node_modules"), join(wt, "node_modules"));
    expect(await nodeModulesTampered(wt, state)).toBe(true);
    rmSync(join(wt, "node_modules"));
    expect(await nodeModulesTampered(wt, state)).toBe(true);
  });
});

describe("workspace packages' node_modules (#3)", () => {
  const git = (cwd: string, ...args: string[]): void => {
    execFileSync("git", args, { cwd, stdio: "ignore" });
  };
  const workspace = (): { repo: string; wt: string } => {
    const repo = tmp();
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, ".gitignore"), "node_modules\n");
    for (const p of ["packages/a", "packages/b", "packages/c"]) {
      mkdirSync(join(repo, p), { recursive: true });
      writeFileSync(join(repo, p, "package.json"), "{}");
    }
    git(repo, "add", ".");
    git(repo, "-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qm", "i");
    mkdirSync(join(repo, "node_modules"));
    mkdirSync(join(repo, "packages/a/node_modules/dep"), { recursive: true });
    mkdirSync(join(repo, "packages/b/node_modules"));
    // c has none; a link out of the repo is never followed.
    const wt = join(repo, ".rewire", "worktrees", "r1");
    git(repo, "worktree", "add", "-q", wt);
    return { repo, wt };
  };

  test("every existing ignored package node_modules is linked and guarded", async () => {
    const { repo, wt } = workspace();
    const state = await linkNodeModules(repo, wt);
    expect(state.kind).toBe("link");
    expect(state.nested).toEqual([
      { path: "packages/a/node_modules", target: join(repo, "packages/a/node_modules") },
      { path: "packages/b/node_modules", target: join(repo, "packages/b/node_modules") },
    ]);
    expect(existsSync(join(wt, "packages/a/node_modules/dep"))).toBe(true);
    expect(existsSync(join(wt, "packages/c/node_modules"))).toBe(false);
    expect(await nodeModulesTampered(wt, state)).toBe(false);
    // The links are kept by the R38 prune and are never staged.
    expect(nestedLinkPaths(state)).toEqual(
      new Set(["packages/a/node_modules", "packages/b/node_modules"]),
    );
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: wt, encoding: "utf8" });
    expect(status).not.toContain("node_modules");
    rmSync(join(wt, "packages/b/node_modules"));
    symlinkSync(tmp(), join(wt, "packages/b/node_modules"));
    expect(await nodeModulesTampered(wt, state)).toBe(true);
  });

  test("a package node_modules that is not ignored is not linked", async () => {
    const { repo, wt } = workspace();
    writeFileSync(join(wt, ".gitignore"), "/node_modules\n");
    const state = await linkNodeModules(repo, wt);
    expect(state.nested).toBeUndefined();
    expect(existsSync(join(wt, "packages/a/node_modules"))).toBe(false);
  });

  test("a repo node_modules that links out of the repo is not linked", async () => {
    const { repo, wt } = workspace();
    rmSync(join(repo, "packages/a/node_modules"), { recursive: true });
    symlinkSync(tmp(), join(repo, "packages/a/node_modules"));
    const state = await linkNodeModules(repo, wt);
    expect(state.nested?.map((n) => n.path)).toEqual(["packages/b/node_modules"]);
  });
});

test("a symlink failure is a RewireError (escalates), not a plain Error (M8)", async () => {
  const repo = tmp();
  mkdirSync(join(repo, "node_modules"));
  await expect(linkNodeModules(repo, join(tmp(), "missing", "wt"))).rejects.toMatchObject({
    name: "RewireError",
    code: "node_modules_link_failed",
  });
});
