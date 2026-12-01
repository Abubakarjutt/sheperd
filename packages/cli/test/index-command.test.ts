import { execFileSync, spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_ASSETS } from "@rewire/index";
import { DEFAULT_POLICY } from "@rewire/policy";
import { locateSandboxBinary, sandboxAvailable } from "@rewire/sandbox";
import { afterAll, describe, expect, test } from "vitest";
import { indexLine } from "../src/doctor-index.js";

const here = dirname(fileURLToPath(import.meta.url));
const MAIN = resolve(here, "../dist/main.js");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "rewire-cli-index-")));
  dirs.push(d);
  return d;
};

const ENV_SECRET = "sk-ant-api03-DONOTPRINTabcdefghijklmnopqrstuvwxyz0123";
const TS_BODY = "export function add(a: number, b: number) {\n  return a + b; // BODYMARKER\n}\n";

/** A git repo with a TS file (2 definitions), a Python file (1), a Markdown file and a .env. */
function repo(): string {
  const root = tmp();
  writeFileSync(join(root, "a.ts"), `${TS_BODY}export class Box {}\n`);
  writeFileSync(join(root, "b.py"), "def hello():\n    return 1\n");
  writeFileSync(join(root, "notes.md"), "# notes\n");
  writeFileSync(join(root, ".env"), `KEY=${ENV_SECRET}\n`);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  return root;
}

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.VITEST;
  delete env.NODE_ENV;
  const home = tmp();
  return { ...env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), ...extra };
}

type Done = { code: number | null; stdout: string; stderr: string };
function exec(args: string[], env = cleanEnv(), cwd?: string): Promise<Done> {
  const child = spawn(process.execPath, [MAIN, ...args], {
    env,
    ...(cwd ? { cwd } : {}),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (d) => {
    stdout += d;
  });
  child.stderr?.on("data", (d) => {
    stderr += d;
  });
  return new Promise((res) => child.on("close", (code) => res({ code, stdout, stderr })));
}

/** A rewire-sandbox that predates `check-paths`: every other subcommand "works". */
function oldBinary(): string {
  const d = tmp();
  const bin = join(d, "rewire-sandbox");
  writeFileSync(
    bin,
    '#!/bin/sh\nif [ "$1" = check-paths ]; then echo "error: unrecognized subcommand \'check-paths\'" >&2; exit 2; fi\nexit 0\n',
    { mode: 0o755 },
  );
  return bin;
}

describe.skipIf(!sandboxAvailable())("rewire index", () => {
  test("builds the index and prints files, languages, definitions, time and store size, never contents", async () => {
    const root = repo();
    const r = await exec(["index", "--repo", root]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^indexed 3 files in .+ \(\d+(\.\d+)? s, 2 parsed\)$/m);
    expect(r.stdout).toContain("languages: typescript 1 · python 1 · other 1");
    expect(r.stdout).toContain("definitions: 3");
    expect(r.stdout).toMatch(/^store: \.rewire\/index \(\d+(\.\d)? [kM]?B\)$/m);
    expect(existsSync(join(root, ".rewire", "index", "index.json"))).toBe(true);
    // Counts only: no file contents, no denied file.
    expect(r.stdout).not.toContain("BODYMARKER");
    expect(r.stdout).not.toContain("DONOTPRINT");
    expect(r.stdout).not.toContain(".env");

    // Warm: nothing re-parsed. --rebuild clears the store first, so both parse again.
    const warm = await exec(["index", "--repo", root]);
    expect(warm.code).toBe(0);
    expect(warm.stdout).toMatch(/\(\d+(\.\d+)? s, 0 parsed\)/);
    const re = await exec(["index", "--rebuild"], cleanEnv(), root);
    expect(re.code).toBe(0);
    expect(re.stdout).toContain("cleared the index store");
    expect(re.stdout).toMatch(/\(\d+(\.\d+)? s, 2 parsed\)/);
  });

  test("a folder that is not a git repository is a clear error, exit 1", async () => {
    const d = tmp();
    writeFileSync(join(d, "a.ts"), TS_BODY);
    const r = await exec(["index", "--repo", d]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("not a git repository");
    expect(r.stderr).not.toMatch(/\n\s+at /);
  });

  test("--rebuild never follows a symlinked .rewire out of the repo", async () => {
    const root = repo();
    const outside = tmp();
    mkdirSync(join(outside, "index"));
    writeFileSync(join(outside, "index", "keep.txt"), "keep");
    symlinkSync(outside, join(root, ".rewire"));
    const r = await exec(["index", "--repo", root, "--rebuild"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("symlink");
    expect(readFileSync(join(outside, "index", "keep.txt"), "utf8")).toBe("keep");
  });

  test("an old sandbox binary without check-paths fails clearly", async () => {
    const r = await exec(
      ["index", "--repo", repo()],
      cleanEnv({ REWIRE_SANDBOX_BIN: oldBinary() }),
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("sandbox_unavailable");
  });
});

describe.skipIf(!sandboxAvailable())("doctor index line", () => {
  const real = () => locateSandboxBinary({ env: process.env }).path;

  test("grammars verified, check-paths present, and the store's size and age", async () => {
    const root = repo();
    const none = await indexLine(root, DEFAULT_POLICY, real());
    expect(none.ok).toBe(true);
    expect(none.detail).toMatch(
      /^7 languages \(typescript, tsx, javascript, python, go, rust, java\), grammars verified, check-paths ok · no index yet for this repo/,
    );
    const built = await exec(["index", "--repo", root]);
    expect(built.code).toBe(0);
    const store = join(root, ".rewire", "index", "index.json");
    const old = new Date(Date.now() - 3 * 3_600_000);
    utimesSync(store, old, old);
    const line = await indexLine(root, DEFAULT_POLICY, real());
    expect(line.ok).toBe(true);
    expect(line.detail).toMatch(/· store \d+(\.\d)? [kM]?B, updated 3 h ago$/);
    expect(line.detail).not.toContain("BODYMARKER");
  });

  test("a sandbox binary without check-paths is ✗ index with a hint", async () => {
    const line = await indexLine(repo(), DEFAULT_POLICY, oldBinary());
    expect(line.ok).toBe(false);
    expect(line.detail).toContain("check-paths");
    expect(line.hint).toMatch(/older than this rewire.*reinstall shepherd-ai/);
  });

  test("a grammar that does not match its pin is ✗ index with the reinstall hint", async () => {
    const g = join(tmp(), "grammars");
    cpSync(DEFAULT_ASSETS.grammarsDir, g, { recursive: true });
    const wasm = join(g, "tree-sitter-rust.wasm");
    const bytes = readFileSync(wasm);
    bytes[0] ^= 0xff;
    writeFileSync(wasm, bytes);
    const line = await indexLine(repo(), DEFAULT_POLICY, real(), {
      assets: { grammarsDir: g, queriesDir: DEFAULT_ASSETS.queriesDir },
    });
    expect(line.ok).toBe(false);
    expect(line.detail).toMatch(/tree-sitter-rust\.wasm sha256 [0-9a-f]+ does not match/);
    expect(line.hint).toContain("reinstall shepherd-ai");
  });

  test("no sandbox binary: ✗ index", async () => {
    const line = await indexLine(repo(), DEFAULT_POLICY, undefined);
    expect(line.ok).toBe(false);
    expect(line.detail).toContain("needs rewire-sandbox");
  });

  test("rewire doctor prints ✗ index for an old platform binary", async () => {
    const r = await exec(
      ["doctor", "--repo", repo()],
      cleanEnv({ REWIRE_SANDBOX_BIN: oldBinary() }),
    );
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/^✗ index — .*check-paths.* — .*reinstall shepherd-ai/m);
  });
});
