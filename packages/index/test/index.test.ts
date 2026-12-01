import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_POLICY, type Policy } from "@rewire/policy";
import { afterEach, describe, expect, it } from "vitest";
import { readRepoFile } from "../src/files.js";
import { assetsFor, DEFAULT_ASSETS, openIndex, RUNTIME_WASM } from "../src/index.js";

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

  it("pins the Tree-sitter runtime wasm too, and loads only its verified bytes", async () => {
    // The vendored runtime is the installed web-tree-sitter's own (a version bump re-copies it).
    const installed = join(
      dirname(createRequire(import.meta.url).resolve("web-tree-sitter")),
      "web-tree-sitter.wasm",
    );
    expect(readFileSync(join(DEFAULT_ASSETS.grammarsDir, RUNTIME_WASM))).toEqual(
      readFileSync(installed),
    );
    expect(readFileSync(join(DEFAULT_ASSETS.grammarsDir, "SHA256SUMS"), "utf8")).toMatch(
      /^[0-9a-f]{64} {2}web-tree-sitter\.wasm$/m,
    );
    const g = join(tmp(), "grammars");
    cpSync(DEFAULT_ASSETS.grammarsDir, g, { recursive: true });
    const wasm = join(g, RUNTIME_WASM);
    const bytes = readFileSync(wasm);
    bytes[bytes.length - 1] ^= 0xff;
    writeFileSync(wasm, bytes);
    const idx = openIndex(repo({ "a.ts": TS("a") }), {
      policy: DEFAULT_POLICY,
      storeDir: join(tmp(), "s"),
      assets: { grammarsDir: g, queriesDir: DEFAULT_ASSETS.queriesDir },
    });
    await expect(idx.refresh()).rejects.toMatchObject({
      code: "binary_missing",
      message: expect.stringContaining("web-tree-sitter.wasm"),
    });
    rmSync(wasm);
    await expect(idx.refresh()).rejects.toMatchObject({ code: "binary_missing" });
  });

  it("finds its grammars and queries under assets/index in the shepherd-ai bundle", () => {
    const url = pathToFileURL(join("/opt/shepherd-ai/dist", "main.js")).href;
    expect(assetsFor(url, "0.1.0-beta.5")).toEqual({
      grammarsDir: join("/opt/shepherd-ai/assets/index/grammars"),
      queriesDir: join("/opt/shepherd-ai/assets/index/queries"),
    });
    expect(assetsFor(url, undefined).grammarsDir).toBe(join("/opt/shepherd-ai/grammars"));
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

describe("the sandbox binary decides", () => {
  it("denies what the binary denies: line terminators, Unicode folding, braces, classes", async () => {
    const root = repo({
      "a\nb/.env.ts": 'export const API_KEY = "sk-nl";\n',
      "a\rb/.env.ts": 'export const API_KEY = "sk-cr";\n',
      "a\u2028b/.env.ts": 'export const API_KEY = "sk-ls";\n',
      "x/\u017fecrets/k.ts": 'export const S1 = "long-s";\n',
      "pa\u00dfword.ts": 'export const S2 = "sharp-s";\n',
      "a/b/deep.ts": 'export const S3 = "brace";\n',
      "nokey/tail": "S4 negated\n",
      "].txt": "S5 bracket\n",
      "ok.ts": TS("fine"),
    });
    const policy: Policy = {
      ...DEFAULT_POLICY,
      credentialDenyGlobs: [
        ...DEFAULT_POLICY.credentialDenyGlobs,
        "**/secrets/**",
        "**/*password*",
        "{**/deep.ts,x}",
        "nokey[!x]tail",
        "[]a].txt",
      ],
    };
    const idx = openIndex(root, { policy, storeDir: join(tmp(), "s") });
    await idx.refresh();
    expect(idx.files().map((f) => f.path)).toEqual(["ok.ts"]);
    const all = JSON.stringify(idx.files());
    for (const s of ["sk-", "long-s", "sharp-s", "brace", "S4", "S5"]) expect(all).not.toContain(s);
  });

  it("refuses to index without the binary, and serves nothing it had", async () => {
    const root = repo({ "a.ts": TS("alpha") });
    const store = join(tmp(), "s");
    const ok = openIndex(root, { policy: DEFAULT_POLICY, storeDir: store });
    await ok.refresh();
    expect(ok.file("a.ts")).toBeDefined();
    const saved = process.env.REWIRE_SANDBOX_BIN;
    process.env.REWIRE_SANDBOX_BIN = join(tmp(), "no-such-rewire-sandbox");
    try {
      const idx = openIndex(root, { policy: DEFAULT_POLICY, storeDir: store });
      await expect(idx.refresh()).rejects.toMatchObject({ code: "binary_missing" });
      expect(idx.files()).toEqual([]);
      expect(idx.file("a.ts")).toBeUndefined();
      await expect(ok.refresh()).rejects.toMatchObject({ code: "binary_missing" });
      expect(ok.file("a.ts")).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.REWIRE_SANDBOX_BIN;
      else process.env.REWIRE_SANDBOX_BIN = saved;
    }
  });
});

describe("symlinked paths", () => {
  it("a directory swapped for a symlink into a denied dir between refreshes yields nothing", async () => {
    const vault = tmp("rewire-vault-");
    writeFileSync(join(vault, "sec.ts"), 'export const TOKEN_s3cr3t = "s3cr3t-value";\n');
    const root = repo({ "d/sec.ts": "export const harmless = 1;\n", "ok.ts": TS("ok") }, [
      "d/sec.ts",
    ]);
    const policy: Policy = {
      ...DEFAULT_POLICY,
      credentialDenyGlobs: [...DEFAULT_POLICY.credentialDenyGlobs, `${realpathSync(vault)}/**`],
    };
    const idx = openIndex(root, { policy, storeDir: join(tmp(), "s") });
    await idx.refresh();
    expect(idx.file("d/sec.ts")?.defs.map((d) => d.name)).toEqual(["harmless"]);
    rmSync(join(root, "d"), { recursive: true });
    symlinkSync(vault, join(root, "d"));
    const r = await idx.refresh();
    expect(r.removed).toBe(1);
    expect(idx.file("d/sec.ts")).toBeUndefined();
    expect(JSON.stringify(idx.files())).not.toContain("s3cr3t");
  });

  it("never indexes through a symlinked directory, even to an allowed place", async () => {
    const root = repo({ "real/a.ts": TS("alpha") }, ["real/a.ts"]);
    execFileSync("git", ["mv", "real", "moved"], { cwd: root });
    symlinkSync("moved", join(root, "real"));
    execFileSync(
      "git",
      ["update-index", "--add", "--cacheinfo", `100644,${blob(root, "moved/a.ts")},real/x.ts`],
      {
        cwd: root,
      },
    );
    writeFileSync(join(root, "moved/x.ts"), TS("xray"));
    const idx = openIndex(root, { policy: DEFAULT_POLICY, storeDir: join(tmp(), "s") });
    await idx.refresh();
    expect(idx.files().map((f) => f.path)).toEqual(["moved/a.ts", "moved/x.ts"]);
  });

  it("discards bytes when the path changed between open and verification", async () => {
    const root = tmp();
    const real = realpathSync(root);
    put(real, "d/a.ts", TS("alpha"));
    put(real, "other/a.ts", TS("other"));
    const r = await readRepoFile(real, "d/a.ts", 1 << 20, {
      afterRead: () => {
        renameSync(join(real, "d"), join(real, "d-old"));
        symlinkSync(join(real, "other"), join(real, "d"));
      },
    });
    expect(r).toEqual({ ok: false, reason: "changed while reading" });
    const swapped = await readRepoFile(real, "d/a.ts", 1 << 20);
    expect(swapped).toEqual({ ok: false, reason: "symlinked path" });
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

  it("a store with records of the wrong shape is rebuilt", async () => {
    const root = repo({ "a.ts": TS("alpha") });
    const store = join(tmp(), "s");
    const a = openIndex(root, { policy: DEFAULT_POLICY, storeDir: store });
    await a.refresh();
    const j = JSON.parse(readFileSync(join(store, "index.json"), "utf8"));
    for (const k of Object.keys(j.records)) j.records[k].defs = null;
    writeFileSync(join(store, "index.json"), JSON.stringify(j));
    const b = openIndex(root, { policy: DEFAULT_POLICY, storeDir: store });
    await b.refresh();
    expect(b.parses).toBe(1);
    expect(b.file("a.ts")?.defs.map((d) => d.name)).toEqual(["alpha"]);
  });

  it("never writes the store through a symlinked .rewire", async () => {
    const root = repo({ "a.ts": TS("alpha") });
    const elsewhere = tmp("rewire-elsewhere-");
    symlinkSync(elsewhere, join(root, ".rewire"));
    const idx = openIndex(root, { policy: DEFAULT_POLICY });
    await idx.refresh();
    expect(idx.file("a.ts")).toBeDefined();
    expect(existsSync(join(elsewhere, "index"))).toBe(false);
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

function blob(root: string, rel: string): string {
  return execFileSync("git", ["hash-object", "-w", rel], { cwd: root, encoding: "utf8" }).trim();
}

describe("hardened git", () => {
  it("a hostile repo config (core.fsmonitor, untracked cache) never runs a command", async () => {
    const root = repo({ "src/a.ts": TS("alpha") });
    const marker = join(tmp("rewire-marker-"), "ran");
    const hook = join(root, ".git", "fsmon.sh");
    writeFileSync(hook, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`, { mode: 0o755 });
    execFileSync("git", ["config", "core.fsmonitor", hook], { cwd: root });
    execFileSync("git", ["config", "core.untrackedCache", "true"], { cwd: root });
    // non-vacuous: plain git runs the hook
    execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: root,
    });
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    const idx = openIndex(root, { policy: DEFAULT_POLICY, storeDir: join(tmp(), "store") });
    await idx.refresh();
    expect(idx.files().map((f) => f.path)).toEqual(["src/a.ts"]);
    expect(existsSync(marker)).toBe(false);
  });
});
