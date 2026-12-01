import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_POLICY } from "@rewire/policy";
import { type ExecResult, profileFor, SandboxClient } from "@rewire/sandbox";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  type CodeIndex,
  codeMap,
  codeSearch,
  formatMap,
  MAX_OUTLINE_ENTRIES,
  MAX_REFERENCES,
  MAX_SEARCH_RESULTS,
  MAX_SPAN_LINES,
  openIndex,
  outline,
  references,
  type SearchHit,
  symbol,
} from "../src/index.js";

const PERF_BUDGET_MS = process.env.CI ? 10 : 1;
const REWIRE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const dirs: string[] = [];
const clients: SandboxClient[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.dispose();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(prefix = "rewire-q-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function repo(files: Record<string, string>): string {
  const root = tmp();
  execFileSync("git", ["init", "-q"], { cwd: root });
  for (const [rel, c] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), c);
  }
  return root;
}

async function indexed(files: Record<string, string>): Promise<CodeIndex> {
  const root = repo(files);
  const idx = openIndex(root, { policy: DEFAULT_POLICY, storeDir: join(tmp(), "store") });
  const r = await idx.refresh();
  expect(r.partial).toBe(false);
  return idx;
}

const BIG_BODY = Array.from({ length: 240 }, (_, i) => `  const v${i} = ${i};`).join("\n");

/** Two `parse` functions in different modules; `a.ts` imports one, `other.ts` the other. */
const FIXTURE: Record<string, string> = {
  "package.json": JSON.stringify({
    name: "fixture",
    main: "dist/index.js",
    bin: { tool: "./dist/cli.js" },
  }),
  "src/index.ts": 'export * from "./a.js";\n',
  "src/cli.ts": 'import { main } from "./a.js";\nmain();\n',
  "src/a.ts": [
    'import { parse } from "./parser.js";',
    'import { helper } from "./util.js";',
    "",
    "/** Entry point. */",
    "export function main(): void {",
    '  parse("x");',
    "  helper();",
    "}",
    "",
    "export function run(): void {",
    "  main();",
    '  parse("again");',
    "}",
    "",
  ].join("\n"),
  "src/parser.ts": [
    "/** Parses input text into tokens. */",
    "export function parse(s: string): string[] {",
    "  return tokenize(s);",
    "}",
    "",
    "function tokenize(s: string): string[] {",
    '  return s.split(" ");',
    "}",
    "",
  ].join("\n"),
  "src/legacy.ts": [
    "/** Old parser kept for compatibility. */",
    "export function parse(s: string): string[] {",
    "  return [s];",
    "}",
    "",
    "export function legacyUse(): string[] {",
    '  return parse("y");',
    "}",
    "",
  ].join("\n"),
  "src/other.ts": [
    'import { parse } from "./legacy.js";',
    "",
    "export function other(): string[] {",
    '  return parse("z");',
    "}",
    "",
  ].join("\n"),
  "src/util.ts": [
    "export function helper(): void {}",
    "",
    "export function helperFor(): void {}",
    "",
    "export class Box {",
    "  open(): void {",
    "    helper();",
    "  }",
    "",
    "  close(): void {}",
    "}",
    "",
  ].join("\n"),
  "src/long.ts": [
    "export function big(): number {",
    "  function inner(): number {",
    "    return 1;",
    "  }",
    BIG_BODY,
    "  return inner();",
    "}",
    "",
  ].join("\n"),
  "README.md": "# fixture\nretry budget explained here\n",
  ".env": "SECRET_TOKEN=retry budget\n",
};

describe("outline", () => {
  it("lists definitions nested, with doc first lines and spans", async () => {
    const idx = await indexed(FIXTURE);
    const o = outline(idx, "src/util.ts");
    if (!o.ok) throw new Error(o.reason);
    expect(o.entries.map((e) => [e.depth, e.kind, e.name, e.start, e.end])).toEqual([
      [0, "function", "helper", 1, 1],
      [0, "function", "helperFor", 3, 3],
      [0, "class", "Box", 5, 11],
      [1, "method", "open", 6, 8],
      [1, "method", "close", 10, 10],
    ]);
    expect(o.truncated).toBe(false);
    expect(o.sources).toEqual([{ path: "src/util.ts", chars: FIXTURE["src/util.ts"]?.length }]);
    const p = outline(idx, "src/parser.ts");
    expect(p.ok && p.entries[0]?.doc).toBe("Parses input text into tokens.");
  });

  it("caps at 400 entries and says so", async () => {
    const many = Array.from({ length: 450 }, (_, i) => `export function f${i}(): void {}`);
    const idx = await indexed({ "many.ts": `${many.join("\n")}\n` });
    const o = outline(idx, "many.ts");
    if (!o.ok) throw new Error(o.reason);
    expect(MAX_OUTLINE_ENTRIES).toBe(400);
    expect(o.entries).toHaveLength(400);
    expect(o.total).toBe(450);
    expect(o.truncated).toBe(true);
  });

  it("refuses unknown languages, unindexed and denied files", async () => {
    const idx = await indexed(FIXTURE);
    expect(outline(idx, "README.md")).toMatchObject({
      ok: false,
      reason: "no outline for this language",
    });
    expect(outline(idx, "nope.ts")).toMatchObject({ ok: false, reason: "not indexed" });
    expect(outline(idx, ".env")).toMatchObject({ ok: false, reason: "not indexed" });
  });
});

describe("symbol", () => {
  it("returns the exact span text, read fresh from disk", async () => {
    const idx = await indexed(FIXTURE);
    const s = await symbol(idx, "tokenize");
    if (!s.ok) throw new Error(s.reason);
    expect(s.match).toMatchObject({ path: "src/parser.ts", start: 6, end: 8, kind: "function" });
    expect(s.text).toBe('function tokenize(s: string): string[] {\n  return s.split(" ");\n}');
    expect(s.others).toEqual([]);
    expect(s.sources).toEqual([{ path: "src/parser.ts", chars: FIXTURE["src/parser.ts"]?.length }]);
  });

  it("ranks several matches: same file > imported > reference count", async () => {
    const idx = await indexed(FIXTURE);
    // From a.ts, the imported parse wins.
    const fromA = await symbol(idx, "parse", { path: "src/a.ts" });
    if (!fromA.ok) throw new Error(fromA.reason);
    expect(fromA.match).toMatchObject({ path: "src/parser.ts", why: "imported" });
    expect(fromA.others.map((m) => [m.path, m.why])).toEqual([["src/legacy.ts", "other"]]);
    expect(fromA.text).toContain("tokenize(s)");
    // In legacy.ts, its own parse wins.
    const fromLegacy = await symbol(idx, "parse", { path: "src/legacy.ts" });
    expect(fromLegacy.ok && fromLegacy.match).toMatchObject({
      path: "src/legacy.ts",
      why: "same file",
    });
    // With no context: by references (parser.parse: 2 from a.ts; legacy.parse: 1 + 1).
    const plain = await symbol(idx, "parse");
    if (!plain.ok) throw new Error(plain.reason);
    expect(plain.totalMatches).toBe(2);
    expect(plain.match.references).toBe(2);
    expect(plain.others[0]?.references).toBe(2);
    // Ties fall back to path order, deterministically.
    expect(plain.match.path).toBe("src/legacy.ts");
  });

  it("accepts Parent.name", async () => {
    const idx = await indexed(FIXTURE);
    const s = await symbol(idx, "Box.open");
    expect(s.ok && s.match).toMatchObject({ name: "open", parent: "Box", start: 6 });
  });

  it("caps long spans: outline of the span plus the lines to read", async () => {
    const idx = await indexed(FIXTURE);
    const s = await symbol(idx, "big");
    if (!s.ok) throw new Error(s.reason);
    expect(s.match.end - s.match.start + 1).toBeGreaterThan(MAX_SPAN_LINES);
    expect(s.text).toBeUndefined();
    expect(s.readLines).toEqual({ start: s.match.start, end: s.match.end });
    expect(s.spanOutline?.map((e) => [e.depth, e.name])).toEqual([
      [0, "big"],
      [1, "inner"],
    ]);
  });

  it("does not serve a span from a file edited since the refresh", async () => {
    const idx = await indexed(FIXTURE);
    writeFileSync(join(idx.root, "src/parser.ts"), "// gone\n");
    expect(await symbol(idx, "tokenize")).toMatchObject({
      ok: false,
      reason: "changed since indexed",
    });
    await idx.refresh();
    expect(await symbol(idx, "tokenize")).toMatchObject({ ok: false, reason: "no definition" });
  });
});

describe("references", () => {
  it("finds callers grouped by enclosing symbol, disambiguated through imports", async () => {
    const idx = await indexed(FIXTURE);
    const r = references(idx, "parse", { path: "src/parser.ts", direction: "callers" });
    if (!r.ok || r.direction !== "callers") throw new Error("expected callers");
    expect(r.nameBased).toBe(true);
    expect(r.ambiguous).toBe(false);
    expect(r.targets.map((t) => t.path)).toEqual(["src/parser.ts"]);
    expect(r.groups.map((g) => [g.path, g.enclosing?.name, g.lines, g.via])).toEqual([
      ["src/a.ts", "main", [6], "import"],
      ["src/a.ts", "run", [12], "import"],
    ]);
    const legacy = references(idx, "parse", { path: "src/legacy.ts", direction: "callers" });
    if (!legacy.ok || legacy.direction !== "callers") throw new Error("expected callers");
    expect(legacy.groups.map((g) => [g.path, g.enclosing?.name, g.via])).toEqual([
      ["src/legacy.ts", "legacyUse", "same file"],
      ["src/other.ts", "other", "import"],
    ]);
  });

  it("uses the asking file's imports to pick the definition", async () => {
    const idx = await indexed(FIXTURE);
    const r = references(idx, "parse", { path: "src/other.ts", direction: "callers" });
    if (!r.ok || r.direction !== "callers") throw new Error("expected callers");
    expect(r.targets.map((t) => t.path)).toEqual(["src/legacy.ts"]);
  });

  it("says when the name is ambiguous and lists every site", async () => {
    const idx = await indexed(FIXTURE);
    const r = references(idx, "parse", { direction: "callers" });
    if (!r.ok || r.direction !== "callers") throw new Error("expected callers");
    expect(r.ambiguous).toBe(true);
    expect(r.targets.map((t) => t.path).sort()).toEqual(["src/legacy.ts", "src/parser.ts"]);
    expect(r.total).toBe(4);
  });

  it("finds callees of a definition, resolved where possible", async () => {
    const idx = await indexed(FIXTURE);
    const r = references(idx, "main", { direction: "callees" });
    if (!r.ok || r.direction !== "callees") throw new Error("expected callees");
    expect(r.target).toMatchObject({ path: "src/a.ts", name: "main" });
    expect(r.callees.map((c) => [c.name, c.lines, c.via, c.defs.map((d) => d.path)])).toEqual([
      ["parse", [6], "import", ["src/parser.ts"]],
      ["helper", [7], "import", ["src/util.ts"]],
    ]);
  });

  it("caps at 50 sites and says how many there were", async () => {
    const calls = Array.from({ length: 80 }, () => "  target();").join("\n");
    const idx = await indexed({
      "t.ts": `export function target(): void {}\nexport function caller(): void {\n${calls}\n}\n`,
    });
    const r = references(idx, "target", { direction: "callers" });
    if (!r.ok || r.direction !== "callers") throw new Error("expected callers");
    expect(MAX_REFERENCES).toBe(50);
    expect(r.shown).toBe(50);
    expect(r.groups.flatMap((g) => g.lines)).toHaveLength(50);
    expect(r.total).toBe(80);
    expect(r.truncated).toBe(true);
  });
});

const describeHit = (h: SearchHit) =>
  h.kind === "file"
    ? `file ${h.path} ${h.match}`
    : h.kind === "text"
      ? `text ${h.path}`
      : `${h.kind} ${h.name} ${h.match}`;

describe("code_search", () => {
  it("ranks exact > prefix > fuzzy over symbol names", async () => {
    const idx = await indexed(FIXTURE);
    const r = await codeSearch(idx, "helper");
    expect(r.hits.slice(0, 2).map(describeHit)).toEqual([
      "symbol helper exact",
      "symbol helperFor prefix",
    ]);
    const fuzzy = await codeSearch(idx, "tknz");
    expect(fuzzy.hits.map(describeHit)).toContain("symbol tokenize fuzzy");
  });

  it("matches file paths and doc comments", async () => {
    const idx = await indexed(FIXTURE);
    const paths = await codeSearch(idx, "parser");
    expect(paths.hits.map(describeHit)).toContain("file src/parser.ts exact");
    const docs = await codeSearch(idx, "compatibility");
    expect(docs.hits[0]).toMatchObject({ kind: "doc", name: "parse", path: "src/legacy.ts" });
  });

  it("caps at 30 results", async () => {
    const many = Array.from({ length: 60 }, (_, i) => `export function item${i}(): void {}`);
    const idx = await indexed({ "m.ts": `${many.join("\n")}\n` });
    const r = await codeSearch(idx, "item");
    expect(MAX_SEARCH_RESULTS).toBe(30);
    expect(r.hits).toHaveLength(30);
    expect(r.total).toBe(60);
    expect(r.truncated).toBe(true);
  });

  it("falls back to ripgrep in the sandbox, grouped by enclosing symbol", async () => {
    const idx = await indexed(FIXTURE);
    const client = new SandboxClient(profileFor("chat", idx.root, DEFAULT_POLICY, tmp()));
    clients.push(client);
    const text = { client, rg: "rg" };
    const r = await codeSearch(idx, "s.split", { text });
    expect(r.textSearched).toBe(true);
    const hit = r.hits.find((h) => h.kind === "text");
    expect(hit).toMatchObject({
      kind: "text",
      path: "src/parser.ts",
      enclosing: { name: "tokenize", kind: "function" },
      lines: [{ line: 7, text: '  return s.split(" ");' }],
    });
    // Plain text with no symbol: README hit; the denied .env never appears.
    const prose = await codeSearch(idx, "retry budget", { text });
    expect(prose.hits.map((h) => h.kind === "text" && h.path)).toEqual(["README.md"]);
    expect(JSON.stringify(prose)).not.toContain("SECRET_TOKEN");
    // An exact symbol match needs no text search.
    expect((await codeSearch(idx, "tokenize", { text })).textSearched).toBe(false);
  });

  it("keeps only text hits in indexed files, whatever the runner prints", async () => {
    const idx = await indexed(FIXTURE);
    const fake = {
      async exec(): Promise<ExecResult> {
        return {
          exitCode: 0,
          stdout: "./.env\u00001:SECRET_TOKEN=x\n./README.md\u00002:retry budget explained here\n",
          stderr: "",
          timedOut: false,
        };
      },
    };
    const r = await codeSearch(idx, "retry budget", { text: { client: fake, rg: "rg" } });
    expect(r.hits.map((h) => h.kind === "text" && h.path)).toEqual(["README.md"]);
  });

  it("keeps text hits when rg's only errors are refused paths (exit 2)", async () => {
    const idx = await indexed(FIXTURE);
    const run = (stderr: string) => ({
      async exec(): Promise<ExecResult> {
        return {
          exitCode: 2,
          stdout: "./README.md\u00002:retry budget explained here\n",
          stderr,
          timedOut: false,
        };
      },
    });
    const denied = "rg: ./.env.example: Operation not permitted (os error 1)\n";
    const ok = await codeSearch(idx, "retry budget", { text: { client: run(denied), rg: "rg" } });
    expect(ok.textError).toBeUndefined();
    expect(ok.hits.map((h) => h.kind === "text" && h.path)).toEqual(["README.md"]);
    const other = `${denied}rg: ./big.bin: Input/output error (os error 5)\n`;
    const bad = await codeSearch(idx, "retry budget", { text: { client: run(other), rg: "rg" } });
    expect(bad.textError).toBe("rg failed (exit code 2)");
  });

  it("text search works in the sandbox when .gitignore whitelists a denied .env file", async () => {
    const idx = await indexed({
      ...FIXTURE,
      ".gitignore": ".env\n.env.*\n!.env.example\n",
      ".env.example": "retry budget=SECRET_EXAMPLE\n",
    });
    const client = new SandboxClient(profileFor("chat", idx.root, DEFAULT_POLICY, tmp()));
    clients.push(client);
    const r = await codeSearch(idx, "retry budget", { text: { client, rg: "rg" } });
    expect(r.textError).toBeUndefined();
    expect(r.hits.map((h) => h.kind === "text" && h.path)).toEqual(["README.md"]);
    expect(JSON.stringify(r)).not.toContain("SECRET_EXAMPLE");
  });

  it("reports a missing ripgrep instead of failing", async () => {
    const idx = await indexed(FIXTURE);
    const fake = {
      async exec(): Promise<ExecResult> {
        throw new Error("should not run");
      },
    };
    const r = await codeSearch(idx, "retry budget", { text: { client: fake, rg: undefined } });
    expect(r.textSearched).toBe(false);
    expect(r.textError).toContain("ripgrep");
  });
});

describe("code_map", () => {
  it("lists directories, entry points and hubs within its budget", async () => {
    const idx = await indexed(FIXTURE);
    const m = await codeMap(idx);
    expect(m.budgetTokens).toBe(1500);
    expect(m.tokens).toBeLessThanOrEqual(1500);
    expect(m.dirs.map((d) => d.path)).toContain("src");
    expect(m.entries.map((e) => [e.path, e.why])).toEqual(
      expect.arrayContaining([
        ["src/index.ts", "main"],
        ["src/cli.ts", "bin"],
      ]),
    );
    expect(m.hubFiles[0]).toMatchObject({ path: "src/a.ts" });
    expect(m.hubSymbols.map((s) => s.name)).toContain("parse");
    const text = formatMap(m);
    expect(text).toContain("src/cli.ts");
    expect(JSON.stringify(m)).not.toContain(".env");
    // A tighter budget still holds.
    const small = await codeMap(idx, { budgetTokens: 60 });
    expect(Math.ceil(formatMap(small).length / 4)).toBeLessThanOrEqual(60);
    expect(small.tokens).toBeLessThanOrEqual(60);
  });
});

/** A ~600-file TypeScript tree: packages that import each other, ten functions per file. */
function generatedTree(): Record<string, string> {
  const files: Record<string, string> = {};
  for (let p = 0; p < 20; p++) {
    files[`packages/p${p}/package.json`] = JSON.stringify({
      name: `@gen/p${p}`,
      main: "dist/index.js",
    });
    files[`packages/p${p}/src/index.ts`] = `export * from "./m0.js";\n`;
    for (let m = 0; m < 30; m++) {
      const lines = [`import { fn${p}_${(m + 1) % 30}_0 } from "./m${(m + 1) % 30}.js";`];
      if (p > 0) lines.push(`import { fn${p - 1}_0_0 } from "@gen/p${p - 1}";`);
      for (let f = 0; f < 10; f++) {
        lines.push(`/** Function ${f} of module ${m}. */`);
        lines.push(`export function fn${p}_${m}_${f}(x: number): number {`);
        lines.push(`  const y = fn${p}_${(m + 1) % 30}_0(x);`);
        if (p > 0) lines.push(`  fn${p - 1}_0_0(y);`);
        lines.push("  return y + 1;", "}");
      }
      files[`packages/p${p}/src/m${m}.ts`] = `${lines.join("\n")}\n`;
    }
  }
  return files;
}

describe("performance", () => {
  it("indexes a generated 600-file tree within 20 s and answers warm queries within 200 ms", async () => {
    const root = repo(generatedTree());
    const idx = openIndex(root, { policy: DEFAULT_POLICY, storeDir: join(tmp(), "s") });
    let t0 = performance.now();
    const r = await idx.refresh();
    expect(r.partial).toBe(false);
    expect(r.indexed).toBe(640);
    expect(performance.now() - t0).toBeLessThan(20_000 * PERF_BUDGET_MS);
    await codeMap(idx); // warm
    const timed = async <T>(f: () => T | Promise<T>): Promise<T> => {
      t0 = performance.now();
      await idx.refresh();
      const out = await f();
      expect(performance.now() - t0).toBeLessThan(200 * PERF_BUDGET_MS);
      return out;
    };
    const m = await timed(() => codeMap(idx));
    expect(m.tokens).toBeLessThanOrEqual(1500);
    expect(m.hubFiles.length).toBeGreaterThan(0);
    const o = await timed(() => outline(idx, "packages/p3/src/m4.ts"));
    expect(o.ok && o.entries).toHaveLength(10);
    const s = await timed(() => symbol(idx, "fn3_4_5"));
    expect(s.ok && s.text).toContain("export function fn3_4_5");
    const c = await timed(() => references(idx, "fn2_0_0", { direction: "callers" }));
    expect(c.ok && c.direction === "callers" && c.total).toBeGreaterThan(0);
    const e = await timed(() => references(idx, "fn3_4_5", { direction: "callees" }));
    expect(e.ok && e.direction === "callees" && e.callees.length).toBe(2);
    const q = await timed(() => codeSearch(idx, "fn7_1"));
    expect(q.hits[0]).toMatchObject({ kind: "symbol", match: "prefix" });
    await idx.close();
  });
});

describe("on rewire itself", () => {
  it("maps the checkout within the budget, with its CLI entry and hubs", async () => {
    const idx = openIndex(REWIRE_ROOT, { policy: DEFAULT_POLICY, storeDir: join(tmp(), "s") });
    await idx.refresh();
    const m = await codeMap(idx);
    expect(m.tokens).toBeLessThanOrEqual(1500);
    expect(m.entries.map((e) => e.path)).toContain("packages/cli/src/main.ts");
    expect(m.hubFiles.length).toBeGreaterThan(0);
    expect(m.hubSymbols.length).toBeGreaterThan(0);
    await idx.close();
  });
});

describe("hostile sizes", () => {
  // 60 files of 2,500 definitions all named `dup` (150k), plus callers.
  let idx: CodeIndex;
  let root: string;
  let store: string;
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "rewire-q-hostile-"));
    store = mkdtempSync(join(tmpdir(), "rewire-q-hostile-store-"));
    execFileSync("git", ["init", "-q"], { cwd: root });
    const dups = Array.from({ length: 2_500 }, () => "export function dup(): void {}").join("\n");
    for (let i = 0; i < 60; i++) {
      const calls = Array.from({ length: 20 }, () => "  dup();").join("\n");
      writeFileSync(
        join(root, `f${i}.ts`),
        `export function caller${i}(): void {\n${calls}\n}\n${dups}\n`,
      );
    }
    idx = openIndex(root, { policy: DEFAULT_POLICY, storeDir: store });
    const r = await idx.refresh();
    expect(r.partial).toBe(false);
  }, 120_000);
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(store, { recursive: true, force: true });
  });

  const bounded = (v: unknown) => expect(JSON.stringify(v).length).toBeLessThan(64 * 1024);

  it("answers references over 150k same-named definitions quickly and bounded", async () => {
    for (const direction of ["callers", "callees"] as const) {
      await idx.refresh();
      const t0 = performance.now();
      const r = references(idx, "dup", { direction });
      expect(performance.now() - t0).toBeLessThan(1_000 * PERF_BUDGET_MS);
      bounded(r);
      if (r.ok && r.direction === "callers") {
        expect(r.targets.length).toBeLessThanOrEqual(20);
        expect(r.totalTargets).toBe(150_000);
        expect(r.ambiguous).toBe(true);
        expect(r.shown).toBe(50);
        expect(r.total).toBe(1_200);
      } else if (r.ok && r.direction === "callees") {
        expect(r.others.length).toBeLessThanOrEqual(20);
        expect(r.totalOthers).toBe(149_999);
      } else {
        throw new Error("expected a result");
      }
    }
  });

  it("answers symbol, search, outline and map within the warm budget", async () => {
    await codeMap(idx); // warm the cached ranking
    for (const f of [
      () => symbol(idx, "dup"),
      () => codeSearch(idx, "dup"),
      () => codeSearch(idx, "caller1"),
      () => outline(idx, "f1.ts"),
      () => codeMap(idx),
    ]) {
      const t0 = performance.now();
      await idx.refresh();
      const r = await f();
      expect(performance.now() - t0).toBeLessThan(200 * PERF_BUDGET_MS);
      bounded(r);
    }
  });
});

describe("oversized arguments", () => {
  it("refuses a query or name over 200 characters without echoing it", async () => {
    const idx = await indexed(FIXTURE);
    const huge = "x".repeat(1_000_000);
    const small = (v: unknown) => expect(JSON.stringify(v).length).toBeLessThan(1_000);
    const s = await codeSearch(idx, huge);
    expect(s).toMatchObject({ ok: false, reason: "query too long" });
    small(s);
    const y = await symbol(idx, huge);
    expect(y).toMatchObject({ ok: false, reason: "query too long" });
    small(y);
    const r = references(idx, huge, { direction: "callers" });
    expect(r).toMatchObject({ ok: false, reason: "query too long" });
    small(r);
    // A huge path is ignored as a hint, and never echoed past 200 characters.
    const noEcho = (v: unknown) => expect(JSON.stringify(v)).not.toContain("x".repeat(201));
    noEcho(references(idx, "parse", { direction: "callers", path: huge }));
    noEcho(await symbol(idx, "parse", { path: huge }));
    small(outline(idx, huge));
    expect((await codeSearch(idx, "x".repeat(200))).ok).toBe(true);
  });
});

describe("text hit freshness", () => {
  it("drops text hits in files edited since the refresh", async () => {
    const idx = await indexed(FIXTURE);
    const fake = {
      async exec(): Promise<ExecResult> {
        return {
          exitCode: 0,
          stdout: "./README.md\u00002:retry budget explained here\n",
          stderr: "",
          timedOut: false,
        };
      },
    };
    const text = { client: fake, rg: "rg" };
    expect((await codeSearch(idx, "retry budget", { text })).hits).toHaveLength(1);
    writeFileSync(join(idx.root, "README.md"), "# changed\n");
    expect((await codeSearch(idx, "retry budget", { text })).hits).toHaveLength(0);
  });
});

describe("import resolution", () => {
  it("follows the @/ root alias and workspace packages", async () => {
    const idx = await indexed({
      "lib/math.ts": "export function add(): number {\n  return 1;\n}\n",
      "app/page.ts":
        'import { add } from "@/lib/math";\nexport function page(): number {\n  return add();\n}\n',
      "packages/core/package.json": '{ "name": "@acme/core" }',
      "packages/core/src/fence.ts": "export function fence(): void {}\n",
      "packages/app/src/use.ts":
        'import { fence } from "@acme/core";\nexport function use(): void {\n  fence();\n}\n',
      "other/fence.ts": "export function fence(): void {}\n",
      "apps/web/package.json": "{}",
      "apps/web/src/lib/fmt.ts": "export function fmt(): string {\n  return '';\n}\n",
      "lib/fmt.ts": "export function fmt(): string {\n  return 'root';\n}\n",
      "apps/web/src/app/page.ts":
        'import { fmt } from "@/lib/fmt";\nexport function page(): string {\n  return fmt();\n}\n',
    });
    // In a nested app, `@/` is that app's root (or its src/), not the repo's.
    const nested = await symbol(idx, "fmt", { path: "apps/web/src/app/page.ts" });
    expect(nested.ok && nested.match).toMatchObject({
      path: "apps/web/src/lib/fmt.ts",
      why: "imported",
    });
    expect(await symbol(idx, "add", { path: "app/page.ts" })).toMatchObject({
      ok: true,
      match: { path: "lib/math.ts", why: "imported", references: 1 },
    });
    const f = await symbol(idx, "fence", { path: "packages/app/src/use.ts" });
    expect(f.ok && f.match).toMatchObject({ path: "packages/core/src/fence.ts", why: "imported" });
  });
});
