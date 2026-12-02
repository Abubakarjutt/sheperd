import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openIndex } from "@rewire/index";
import type { AgentTool } from "@rewire/loop";
import { DEFAULT_POLICY } from "@rewire/policy";
import { createWorktree, profileFor, SandboxClient, type StageName } from "@rewire/sandbox";
import { afterAll, describe, expect, test } from "vitest";
import {
  CODE_RESULT_MAX_BYTES,
  CODE_TOOL_NAMES,
  type CodeAccess,
  createTools,
  OUTLINE_FIRST_HEAD_LINES,
  SHARED_MAX,
  sharedCodeIndex,
  TEST_WRITER_CODE_TOOLS,
  tokensSaved,
  worktreeCodeIndex,
} from "../src/index.js";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" });

const cleanups: Array<() => Promise<void> | void> = [];
afterAll(async () => {
  for (const c of cleanups) await c();
});

/** A TypeScript file of `n` functions, each 10 lines: about 10n lines. */
function bigTs(n: number): string {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    out.push(`/** Adds ${i} to x. */`);
    out.push(`export function add${i}(x: number): number {`);
    for (let k = 0; k < 7; k++) out.push(`  const v${k} = x + ${k};`);
    out.push(`  return x + ${i};`, "}");
  }
  return `${out.join("\n")}\n`;
}

const BIG = bigTs(40); // 440 lines
const SMALL = "export function tiny(): number {\n  return 1;\n}\n";
const TEXT_400 = `${Array.from({ length: 400 }, (_, i) => `line ${i + 1}`).join("\n")}\n`;

async function setup(
  stage: StageName = "implementer",
  files: Record<string, string> = {},
  o: { git?: boolean } = {},
) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "rewire-code-repo-")));
  cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
  const all = { "src/big.ts": BIG, "src/small.ts": SMALL, "notes.txt": TEXT_400, ...files };
  for (const [p, c] of Object.entries(all)) {
    mkdirSync(join(repo, p, ".."), { recursive: true });
    writeFileSync(join(repo, p), c);
  }
  let root = repo;
  if (o.git !== false) {
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "t@example.com");
    git(repo, "config", "user.name", "t");
    git(repo, "config", "commit.gpgsign", "false");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
    root = realpathSync((await createWorktree(repo, "run1")).path);
  }
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "rewire-code-scratch-")));
  cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
  const client = new SandboxClient(profileFor(stage, root, DEFAULT_POLICY, scratch));
  const store = realpathSync(mkdtempSync(join(tmpdir(), "rewire-code-store-")));
  cleanups.push(() => rmSync(store, { recursive: true, force: true }));
  const index = openIndex(root, { policy: DEFAULT_POLICY, storeDir: store });
  cleanups.push(() => index.close());
  const saved: Array<{ tool: string; tokens: number }> = [];
  const code: CodeAccess = { index, onSaved: (s) => saved.push(s) };
  const tools = createTools(client, {
    policy: DEFAULT_POLICY,
    stage,
    allow: ["read", "write", "edit", "bash", "grep", "find"],
    code,
  });
  const t = (name: string): AgentTool => {
    const x = tools.find((y) => y.spec.name === name);
    if (!x) throw new Error(`no tool ${name}`);
    return x;
  };
  return { root, tools, t, saved, index };
}

describe("code navigation tools", () => {
  test("with code access the five tools follow the others; without it the list is unchanged", async () => {
    const { tools } = await setup();
    expect(tools.map((x) => x.spec.name)).toEqual([
      "read",
      "write",
      "edit",
      "bash",
      "grep",
      "find",
      ...CODE_TOOL_NAMES,
    ]);
    const plain = createTools(
      new SandboxClient(profileFor("chat", tmpdir(), DEFAULT_POLICY, tmpdir())),
      { policy: DEFAULT_POLICY, stage: "chat", allow: ["read", "grep"] },
    );
    expect(plain.map((x) => x.spec.name)).toEqual(["read", "grep"]);
    expect(plain[0]?.spec.description).not.toMatch(/outline/);
  });

  test("outline lists definitions with line ranges; symbol returns the exact span", async () => {
    const { t } = await setup();
    const o = await t("outline").execute({ path: "src/big.ts" });
    expect(o.isError).toBe(false);
    expect(o.content).toContain("src/big.ts (typescript, 440 lines, 40 definitions)");
    expect(o.content).toContain(
      "[35-44] export function add3(x: number): number {  // Adds 3 to x.",
    );
    expect(o.content).toContain("// Adds 3 to x.");
    const s = await t("symbol").execute({ name: "add3" });
    expect(s.isError).toBe(false);
    expect(s.content).toContain("function add3 in src/big.ts, lines 35-44");
    expect(s.content).toContain("  return x + 3;\n}");
    expect(s.content).not.toContain("add4");
  });

  test("references says matching is by name and shows totals when capped", async () => {
    const calls = Array.from(
      { length: 70 },
      (_, i) => `export function c${i}() { return target(); }`,
    );
    const { t } = await setup("implementer", {
      "src/t.ts": "export function target(): number { return 1; }\n",
      "src/callers.ts": `import { target } from "./t.js";\n${calls.join("\n")}\n`,
    });
    const r = await t("references").execute({ name: "target", path: "src/t.ts" });
    expect(r.isError).toBe(false);
    expect(r.content).toMatch(/matched by name/);
    expect(r.content).toContain("70 sites, showing 50");
    expect(r.content).toContain("via import");
    expect(r.content).toContain("[20 more sites not shown]");
    const c = await t("references").execute({ name: "c1", direction: "callees" });
    expect(c.content).toMatch(/Callees of function c1 .*matched by name/);
    expect(c.content).toContain("target (line 3; via import) -> src/t.ts:1-1 function target");
  });

  test("code_search and code_map answer from the index", async () => {
    const { t } = await setup();
    const s = await t("code_search").execute({ query: "add1" });
    expect(s.content).toMatch(/^Search "add1"/);
    expect(s.content).toContain("symbol (exact) src/big.ts:13-22 function add1");
    const m = await t("code_map").execute({});
    expect(m.isError).toBe(false);
    expect(m.content).toMatch(/^Repo map: /);
  });

  test("code_search text hits include hidden indexed files (#5)", async () => {
    const { t } = await setup("implementer", {
      ".storybook/main.ts": "// zebra_marker_q\nexport const cfg = 1;\n",
    });
    const s = await t("code_search").execute({ query: "zebra_marker_q" });
    expect(s.content).toContain(".storybook/main.ts");
  });

  test("results are sanitized and redacted: escape sequences and keys from repo text never reach the model", async () => {
    const key = `sk-ant-${"A".repeat(30)}`;
    const hostile = [
      `/** Docs \u001b]52;c;ZXZpbA==\u0007 with ${key} inside. */`,
      `export function evilName(): string { // \u001b[31mred`,
      `  return "${key}\u001b[2J";`,
      "}",
      "",
    ].join("\n");
    const { t } = await setup("implementer", { "src/evil.ts": hostile });
    for (const [name, args] of [
      ["outline", { path: "src/evil.ts" }],
      ["symbol", { name: "evilName" }],
      ["code_search", { query: "evil" }],
    ] as const) {
      const r = await t(name).execute(args);
      // biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the test
      expect(r.content, name).not.toMatch(/[\u001b\u0007]/);
      expect(r.content, name).not.toContain(key);
    }
    expect((await t("symbol").execute({ name: "evilName" })).content).toContain("[redacted]");
  });

  test("every result stays under the size cap, however large the outline", async () => {
    const long = "x".repeat(150);
    const defs = Array.from(
      { length: 2000 },
      (_, i) => `/** ${long} */\nexport function f${i}_${long}(): void {}`,
    );
    const { t } = await setup("implementer", { "src/huge.ts": `${defs.join("\n")}\n` });
    const o = await t("outline").execute({ path: "src/huge.ts" });
    expect(Buffer.byteLength(o.content)).toBeLessThanOrEqual(CODE_RESULT_MAX_BYTES);
    expect(o.content).toMatch(/cut/);
    const r = await t("read").execute({ path: "src/huge.ts" });
    expect(Buffer.byteLength(r.content)).toBeLessThan(64 * 1024);
  });

  test("summary labels show only the path, name or query, on one line and capped", async () => {
    const { t } = await setup();
    expect(t("code_map").summary?.({ budget_tokens: 900 })).toBe("");
    expect(t("outline").summary?.({ path: "src/big.ts", junk: "SECRET" })).toBe("src/big.ts");
    expect(t("symbol").summary?.({ name: "add3", path: "src/big.ts" })).toBe("add3 in src/big.ts");
    expect(t("references").summary?.({ name: "add3", direction: "callees" })).toBe("add3 callees");
    expect(t("code_search").summary?.({ query: "a\nb\u001b[31m" })).toBe('"a b"');
    expect(Array.from(t("outline").summary?.({ path: "p".repeat(500) }) ?? "").length).toBe(121);
  });

  test("tokens saved: the full-read cost of the sources minus the result, never negative", async () => {
    const { t, saved } = await setup();
    const o = await t("outline").execute({ path: "src/big.ts" });
    expect(saved).toHaveLength(1);
    expect(saved[0]).toEqual({
      tool: "outline",
      tokens: Math.max(0, Math.ceil(BIG.length / 4) - Math.ceil(o.content.length / 4)),
    });
    expect(saved[0]?.tokens).toBeGreaterThan(0);
    expect(tokensSaved([{ path: "a", chars: 10 }], "x".repeat(1000))).toBe(0);
    expect(tokensSaved([{ path: "a", chars: 4000 }], "x".repeat(400), { ratio: 2 })).toBe(1800);
  });

  test("an implementer edit, a new file and a deletion are visible to the next query", async () => {
    const { t } = await setup();
    const w = await t("write").execute({
      path: "src/small.ts",
      content: "export function tiny(): number {\n  return 42;\n}\n",
    });
    expect(w.isError).toBe(false);
    expect((await t("symbol").execute({ name: "tiny" })).content).toContain("return 42;");
    await t("write").execute({ path: "src/fresh.ts", content: "export const brandNew = 1;\n" });
    expect((await t("outline").execute({ path: "src/fresh.ts" })).content).toContain(
      "const brandNew",
    );
    await t("bash").execute({ command: "rm src/fresh.ts" });
    const gone = await t("outline").execute({ path: "src/fresh.ts" });
    expect(gone.content).toContain("src/fresh.ts: not indexed");
    expect((await t("symbol").execute({ name: "brandNew" })).isError).toBe(true);
  });

  test("a non-git folder is a clear tool result; read still works", async () => {
    const { t } = await setup("chat", {}, { git: false });
    for (const name of CODE_TOOL_NAMES) {
      const args = { path: "src/big.ts", name: "add1", query: "add1" };
      const r = await t(name).execute(args);
      expect(r.isError, name).toBe(true);
      expect(r.content, name).toContain("not a git repository");
    }
    const r = await t("read").execute({ path: "src/big.ts" });
    expect(r.isError).toBe(false);
    expect(r.content.split("\n")).toHaveLength(440); // the plain read, no outline
  });

  test("a missing sandbox binary is a clear tool result, never a throw", async () => {
    const { root } = await setup();
    const index = openIndex(root, {
      policy: DEFAULT_POLICY,
      storeDir: mkdtempSync(join(tmpdir(), "rewire-code-store-")),
      sandboxBin: join(root, "no-such-binary"),
    });
    const client = new SandboxClient(profileFor("chat", root, DEFAULT_POLICY, tmpdir()));
    const tools = createTools(client, {
      policy: DEFAULT_POLICY,
      stage: "chat",
      allow: ["read"],
      code: { index },
    });
    const outline = tools.find((x) => x.spec.name === "outline") as AgentTool;
    const r = await outline.execute({ path: "src/big.ts" });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/^code index unavailable/);
    const read = tools.find((x) => x.spec.name === "read") as AgentTool;
    expect((await read.execute({ path: "src/big.ts" })).content.split("\n")).toHaveLength(440);
  });
});

describe("outline-first read", () => {
  test("a long source file without offset/limit: notice, outline, first 60 lines, how to read more", async () => {
    const { t, saved } = await setup();
    const r = await t("read").execute({ path: "src/big.ts" });
    expect(r.isError).toBe(false);
    const lines = r.content.split("\n");
    expect(lines[0]).toMatch(/^\[outline-first read: src\/big\.ts has 440 lines/);
    expect(r.content).toContain("Outline:\nsrc/big.ts (typescript, 440 lines, 40 definitions)");
    expect(r.content).toContain("[431-440] export function add39");
    const head = BIG.split("\n").slice(0, OUTLINE_FIRST_HEAD_LINES).join("\n");
    expect(r.content).toContain(`Lines 1-60:\n${head}\n[380 more lines: read with offset=61`);
    expect(r.content).not.toContain("return x + 39;"); // line 438 is not shown
    expect(saved.map((s) => s.tool)).toEqual(["read"]);
    expect(saved[0]?.tokens).toBeGreaterThan(0);
  });

  test("an explicit offset or limit reads exactly those lines", async () => {
    const { t } = await setup();
    const all = BIG.split("\n");
    const a = await t("read").execute({ path: "src/big.ts", offset: 1 });
    expect(a.content).toBe(all.slice(0, 440).join("\n"));
    const b = await t("read").execute({ path: "src/big.ts", offset: 430, limit: 3 });
    expect(b.content).toBe(
      `${all.slice(429, 432).join("\n")}\n[truncated: 8 more lines; showing lines 430-432 of 440; next: offset=433]`,
    );
    const c = await t("read").execute({ path: "src/big.ts", limit: 2000 });
    expect(c.content).toBe(all.slice(0, 440).join("\n"));
  });

  test("small files and unknown languages read as before", async () => {
    const { t } = await setup();
    expect((await t("read").execute({ path: "src/small.ts" })).content).toBe(SMALL.trimEnd());
    expect((await t("read").execute({ path: "notes.txt" })).content).toBe(TEXT_400.trimEnd());
  });
});

describe("index registries", () => {
  test("one shared index per root and policy in a process", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "rewire-code-shared-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const a = sharedCodeIndex(root, DEFAULT_POLICY);
    expect(sharedCodeIndex(`${root}/`, DEFAULT_POLICY)).toBe(a);
    expect(sharedCodeIndex(root, { ...DEFAULT_POLICY, testGlobs: ["x/**"] })).not.toBe(a);
  });

  test("a worktree index keeps its records outside the worktree and removes them on dispose", async () => {
    const { root, t } = await setup();
    const w = await worktreeCodeIndex(root, DEFAULT_POLICY);
    await w.index.refresh();
    expect(w.index.file("src/big.ts")?.lang).toBe("typescript");
    await w.dispose();
    const ls = await t("bash").execute({ command: "ls -a .rewire 2>/dev/null || echo none" });
    expect(ls.content).not.toContain("index");
  });

  test("a worktree index skips refreshes until a tool may have written (#12)", async () => {
    const { root } = await setup();
    const w = await worktreeCodeIndex(root, DEFAULT_POLICY);
    cleanups.push(() => w.dispose());
    let refreshes = 0;
    const real = w.index.refresh.bind(w.index);
    w.index.refresh = (signal?: AbortSignal) => {
      refreshes++;
      return real(signal);
    };
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "rewire-code-scratch-")));
    const client = new SandboxClient(profileFor("implementer", root, DEFAULT_POLICY, scratch));
    const tools = createTools(client, {
      policy: DEFAULT_POLICY,
      stage: "implementer",
      allow: ["bash", "edit"],
      code: { index: w.index },
    });
    const t = (n: string) => tools.find((x) => x.spec.name === n) as AgentTool;
    await t("code_map").execute({});
    await t("outline").execute({ path: "src/big.ts" });
    await t("symbol").execute({ name: "add3" });
    expect(refreshes).toBe(1);
    await t("bash").execute({
      command: "printf 'export function fresh_q(): void {}\\n' > src/new.ts",
    });
    const s = await t("symbol").execute({ name: "fresh_q" });
    expect(refreshes).toBe(2);
    expect(s.content).toContain("src/new.ts");
    await t("symbol").execute({ name: "fresh_q" });
    expect(refreshes).toBe(2);
  });

  test("a run worktree's index is seeded from the repo's records: unchanged files are not re-parsed", async () => {
    const { root } = await setup();
    const repo = join(root, "..", "..", "..");
    const repoIndex = openIndex(repo, { policy: DEFAULT_POLICY });
    await repoIndex.refresh();
    await repoIndex.close();
    expect(repoIndex.parses).toBeGreaterThan(0);
    const w = await worktreeCodeIndex(root, DEFAULT_POLICY);
    cleanups.push(() => w.dispose());
    await w.index.refresh();
    expect(w.index.file("src/big.ts")?.lang).toBe("typescript");
    expect(w.index.parses).toBe(0);
  });
});

describe("fix round 1", () => {
  test("`only` limits the code tools (the test-writer gets code_map and outline)", async () => {
    const { root, index } = await setup();
    const client = new SandboxClient(profileFor("test-writer", root, DEFAULT_POLICY, tmpdir()));
    const tools = createTools(client, {
      policy: DEFAULT_POLICY,
      stage: "test-writer",
      allow: ["read"],
      code: { index, only: TEST_WRITER_CODE_TOOLS },
    });
    expect(tools.map((x) => x.spec.name)).toEqual(["read", "code_map", "outline"]);
  });

  test("code_map claims no tokens saved; it replaces no particular read", async () => {
    // A large entry point: the map lists it, so it is among the map's sources.
    const { t, saved } = await setup("implementer", { "src/index.ts": bigTs(200) });
    const m = await t("code_map").execute({});
    expect(m.content).toContain("src/index.ts");
    expect(saved).toEqual([{ tool: "code_map", tokens: 0 }]);
  });

  test("an outline-first read of a file over 2,000 lines claims only what a plain read would have shown", async () => {
    const huge = bigTs(600); // 6,600 lines
    const { t, saved } = await setup("implementer", { "src/huge.ts": huge });
    const r = await t("read").execute({ path: "src/huge.ts" });
    expect(r.content).toMatch(/^\[outline-first read/);
    const shown = huge.split("\n").slice(0, 2000).join("\n").length;
    expect(saved[0]?.tokens).toBe(
      Math.max(0, Math.ceil(shown / 4) - Math.ceil(r.content.length / 4)),
    );
  });

  test("a stale index record (hash differs from what the sandbox read) falls back to the plain read", async () => {
    const { root, index } = await setup();
    const stale = new Proxy(index, {
      get(target, prop, receiver) {
        if (prop === "file") {
          return (p: string) => {
            const rec = target.file(p);
            return rec ? { ...rec, hash: "0".repeat(64) } : rec;
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const client = new SandboxClient(profileFor("chat", root, DEFAULT_POLICY, tmpdir()));
    const [read] = createTools(client, {
      policy: DEFAULT_POLICY,
      stage: "chat",
      allow: ["read"],
      code: { index: stale },
    });
    const r = await (read as AgentTool).execute({ path: "src/big.ts" });
    expect(r.content).toBe(BIG.trimEnd());
  });

  test("the shared index map keeps only the most recently used few", () => {
    const roots = Array.from({ length: SHARED_MAX + 1 }, () => {
      const d = realpathSync(mkdtempSync(join(tmpdir(), "rewire-code-lru-")));
      cleanups.push(() => rmSync(d, { recursive: true, force: true }));
      return d;
    });
    const first = sharedCodeIndex(roots[0] as string, DEFAULT_POLICY);
    for (const r of roots.slice(1)) sharedCodeIndex(r, DEFAULT_POLICY);
    expect(sharedCodeIndex(roots[0] as string, DEFAULT_POLICY)).not.toBe(first);
    const last = roots[SHARED_MAX] as string;
    const kept = sharedCodeIndex(last, DEFAULT_POLICY);
    expect(sharedCodeIndex(last, DEFAULT_POLICY)).toBe(kept);
  });
});
