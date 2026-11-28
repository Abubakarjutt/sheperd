import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_POLICY, type Policy } from "@rewire/policy";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_ASSETS, openIndex } from "../src/index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(prefix = "rewire-index-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function put(root: string, rel: string, content: string | Buffer): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
}

function repo(files: Record<string, string | Buffer>, tracked: string[] = []): string {
  const root = tmp();
  execFileSync("git", ["init", "-q"], { cwd: root });
  for (const [rel, c] of Object.entries(files)) put(root, rel, c);
  if (tracked.length > 0) execFileSync("git", ["add", "--", ...tracked], { cwd: root });
  return root;
}

const TS = (name: string) => `export function ${name}(a: number): number {\n  return a;\n}\n`;

describe("what gets indexed", () => {
  it("indexes listed files, never denied, ignored, binary, oversized or linked ones", async () => {
    const outside = tmp("rewire-outside-");
    writeFileSync(join(outside, "secret.ts"), TS("leaked"));
    const root = repo(
      {
        "src/a.ts": TS("alpha"),
        "src/b.py": "def beta():\n    pass\n",
        "README.md": "# hi\n",
        ".env": "API_KEY=x\n",
        "pkg/.env.local": "API_KEY=y\n",
        "certs/server.key": "KEY\n",
        "certs/my-key.pem": "PEM\n",
        "creds/token.ts": TS("token"),
        ".gitignore": "ignored/\n",
        "ignored/x.ts": TS("ignored"),
        "big.js": `var a = "${"x".repeat(1_100_000)}";\n`,
        "img.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1, 2]),
        ".rewire/runs/r1/report.md": "run\n",
      },
      ["src/a.ts", ".env"],
    );
    symlinkSync(join(outside, "secret.ts"), join(root, "src/link.ts"));
    const policy: Policy = {
      ...DEFAULT_POLICY,
      credentialDenyGlobs: [...DEFAULT_POLICY.credentialDenyGlobs, "creds/**"],
    };
    const idx = openIndex(root, { policy, storeDir: join(tmp(), "store") });
    const r = await idx.refresh();
    expect(r.partial).toBe(false);
    const paths = idx.files().map((f) => f.path);
    expect(paths).toEqual([".gitignore", "README.md", "src/a.ts", "src/b.py"]);
    expect(r.indexed).toBe(4);
    for (const p of [
      ".env",
      "pkg/.env.local",
      "certs/server.key",
      "creds/token.ts",
      "src/link.ts",
    ]) {
      expect(idx.file(p)).toBeUndefined();
    }
    expect(idx.skipped()).toEqual([
      { path: "big.js", reason: "over 1 MB" },
      { path: "img.png", reason: "binary" },
    ]);
    expect(idx.file("src/a.ts")?.defs.map((d) => d.name)).toEqual(["alpha"]);
    expect(idx.file("./src/a.ts")?.lang).toBe("typescript");
    expect(idx.file(join(root, "src/b.py"))?.lang).toBe("python");
    expect(idx.file("README.md")).toMatchObject({ lang: null, defs: [], lines: 1 });
    expect(idx.file("../outside.ts")).toBeUndefined();
    // Nothing denied leaks through any field of any record.
    const all = JSON.stringify(idx.files());
    for (const s of ["API_KEY", "leaked", "token", "ignored"]) expect(all).not.toContain(s);
  });

  it("stores under .rewire/index by default and never indexes its own store", async () => {
    const root = repo({ "a.ts": TS("a") });
    const idx = openIndex(root, { policy: DEFAULT_POLICY });
    await idx.refresh();
    expect(existsSync(join(root, ".rewire/index/index.json"))).toBe(true);
    await idx.refresh();
    expect(idx.files().map((f) => f.path)).toEqual(["a.ts"]);
  });

  it("refuses a grammar whose sha256 does not match the pin", async () => {
    const g = join(tmp(), "grammars");
    cpSync(DEFAULT_ASSETS.grammarsDir, g, { recursive: true });
    const wasm = join(g, "tree-sitter-go.wasm");
    const bytes = readFileSync(wasm);
    bytes[bytes.length - 1] ^= 0xff;
    writeFileSync(wasm, bytes);
    const root = repo({ "a.ts": TS("a") });
    const idx = openIndex(root, {
      policy: DEFAULT_POLICY,
      storeDir: join(tmp(), "s"),
      assets: { grammarsDir: g, queriesDir: DEFAULT_ASSETS.queriesDir },
    });
    await expect(idx.refresh()).rejects.toMatchObject({
      code: "binary_missing",
      message: expect.stringContaining("tree-sitter-go.wasm"),
    });
    expect(idx.files()).toEqual([]);
    // Refused again, not cached as loaded.
    await expect(idx.refresh()).rejects.toMatchObject({ code: "binary_missing" });
  });

  it("indexes a hostile file in bounded time", async () => {
    const depth = 20_000;
    const root = repo({
      "deep.js": `const x = ${"[".repeat(depth)}${"]".repeat(depth)};\n`,
      "broken.ts": "export function ok() {}\nfunction broken( {\n",
      "min.js": Array.from({ length: 30_000 }, (_, i) => `var a${i}=b(${i})`).join(";"),
    });
    const idx = openIndex(root, { policy: DEFAULT_POLICY, storeDir: join(tmp(), "s") });
    const t0 = performance.now();
    const r = await idx.refresh();
    expect(performance.now() - t0).toBeLessThan(15_000);
    expect(r.partial).toBe(false);
    expect(idx.file("broken.ts")).toMatchObject({ partial: true });
    expect(idx.file("broken.ts")?.defs.map((d) => d.name)).toContain("ok");
  });
});

describe("freshness", () => {
  it("picks up edit, add, delete and rename on the next refresh; unchanged files never re-parse", async () => {
    const root = repo({ "a.ts": TS("alpha"), "b.ts": TS("bravo"), "c.ts": TS("charl") });
    const T = Math.floor(Date.now() / 1000);
    utimesSync(join(root, "a.ts"), T, T);
    const idx = openIndex(root, { policy: DEFAULT_POLICY, storeDir: join(tmp(), "s") });
    expect(await idx.refresh()).toEqual({ indexed: 3, changed: 3, removed: 0, partial: false });
    expect(idx.parses).toBe(3);

    expect(await idx.refresh()).toEqual({ indexed: 3, changed: 0, removed: 0, partial: false });
    expect(idx.parses).toBe(3);

    // Same size, written straight after: (mtime, size) may not move; the racy re-hash catches it.
    writeFileSync(join(root, "a.ts"), TS("omega"));
    utimesSync(join(root, "a.ts"), T, T); // as on a coarse-clock filesystem
    put(root, "d.ts", TS("delta"));
    unlinkSync(join(root, "b.ts"));
    renameSync(join(root, "c.ts"), join(root, "e.ts"));
    expect(await idx.refresh()).toEqual({ indexed: 3, changed: 3, removed: 2, partial: false });
    expect(idx.file("a.ts")?.defs.map((d) => d.name)).toEqual(["omega"]);
    expect(idx.file("d.ts")?.defs.map((d) => d.name)).toEqual(["delta"]);
    expect(idx.file("b.ts")).toBeUndefined();
    expect(idx.file("c.ts")).toBeUndefined();
    expect(idx.file("e.ts")?.defs.map((d) => d.name)).toEqual(["charl"]);
    // a.ts and d.ts re-parsed; the renamed file's content already had a record.
    expect(idx.parses).toBe(5);
  });

  it("records persist: a new index over the same store parses nothing unchanged", async () => {
    const root = repo({ "a.ts": TS("alpha"), "b.go": "package b\nfunc B() {}\n" });
    const store = join(tmp(), "s");
    const first = openIndex(root, { policy: DEFAULT_POLICY, storeDir: store });
    await first.refresh();
    expect(first.parses).toBe(2);
    const second = openIndex(root, { policy: DEFAULT_POLICY, storeDir: store });
    expect(await second.refresh()).toMatchObject({ indexed: 2, changed: 0, partial: false });
    expect(second.parses).toBe(0);
    expect(second.file("b.go")?.defs.map((d) => d.name)).toEqual(["B"]);
  });

  it("a store of another version, or a corrupt one, is rebuilt", async () => {
    const root = repo({ "a.ts": TS("alpha") });
    const store = join(tmp(), "s");
    mkdirSync(store, { recursive: true });
    writeFileSync(
      join(store, "index.json"),
      JSON.stringify({ version: 0, files: {}, records: {} }),
    );
    const a = openIndex(root, { policy: DEFAULT_POLICY, storeDir: store });
    await a.refresh();
    expect(a.parses).toBe(1);
    writeFileSync(join(store, "index.json"), "{not json");
    const b = openIndex(root, { policy: DEFAULT_POLICY, storeDir: store });
    await b.refresh();
    expect(b.file("a.ts")?.defs.map((d) => d.name)).toEqual(["alpha"]);
  });

  it("a file the policy denies later disappears from the index", async () => {
    const root = repo({ "a.ts": TS("alpha"), "keys/b.ts": TS("bravo") });
    const store = join(tmp(), "s");
    const open = openIndex(root, { policy: DEFAULT_POLICY, storeDir: store });
    await open.refresh();
    expect(open.file("keys/b.ts")).toBeDefined();
    const tight = openIndex(root, {
      policy: { ...DEFAULT_POLICY, credentialDenyGlobs: ["keys/**"] },
      storeDir: store,
    });
    await tight.refresh();
    expect(tight.file("keys/b.ts")).toBeUndefined();
    expect(tight.files().map((f) => f.path)).toEqual(["a.ts"]);
  });
});

describe("budget", () => {
  it("answers partial when the budget runs out and finishes in the background", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 60; i++) files[`f${i}.ts`] = TS(`fn${i}`);
    const root = repo(files);
    const idx = openIndex(root, {
      policy: DEFAULT_POLICY,
      storeDir: join(tmp(), "s"),
      budgetMs: 0,
    });
    const r = await idx.refresh();
    expect(r.partial).toBe(true);
    expect(r.indexed).toBeLessThan(60);
    await idx.close();
    expect(idx.files()).toHaveLength(60);
  });

  it("an aborted signal returns partial without waiting", async () => {
    const root = repo({ "a.ts": TS("a") });
    const idx = openIndex(root, { policy: DEFAULT_POLICY, storeDir: join(tmp(), "s") });
    const ac = new AbortController();
    ac.abort();
    expect(await idx.refresh(ac.signal)).toMatchObject({ partial: true });
    await idx.close();
    expect(idx.file("a.ts")).toBeDefined();
  });

  it("estimates a full read's tokens with the estimator's ratio", async () => {
    const root = repo({ "a.ts": "x".repeat(400) });
    const idx = openIndex(root, {
      policy: DEFAULT_POLICY,
      storeDir: join(tmp(), "s"),
      estimator: { ratio: 1.5 },
    });
    await idx.refresh();
    expect(idx.fullReadTokens("a.ts")).toBe(150);
    expect(idx.fullReadTokens("missing.ts")).toBeUndefined();
  });
});
