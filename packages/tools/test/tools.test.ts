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
import type { AgentTool } from "@rewire/loop";
import { DEFAULT_POLICY, type Policy } from "@rewire/policy";
import { createWorktree, profileFor, SandboxClient, type StageName } from "@rewire/sandbox";
import { expect, test } from "vitest";
import { createTools, READ_BYTE_CAP, READ_LINE_CHAR_CAP } from "../src/index.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

async function setup(
  stage: StageName = "implementer",
  opts: {
    allow?: Array<"read" | "write" | "edit" | "bash" | "grep" | "find">;
    policy?: Policy;
    files?: Record<string, string>;
  } = {},
) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "rewire-tools-repo-")));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "a.txt"), "a\n");
  for (const [p, c] of Object.entries(opts.files ?? {})) {
    mkdirSync(join(repo, p, ".."), { recursive: true });
    writeFileSync(join(repo, p), c);
  }
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const wt = await createWorktree(repo, "run1");
  const root = realpathSync(wt.path);
  const policy = opts.policy ?? DEFAULT_POLICY;
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "rewire-tools-scratch-")));
  const client = new SandboxClient(profileFor(stage, root, policy, scratch));
  const tools = createTools(client, {
    policy,
    stage,
    allow: opts.allow ?? ["read", "write", "edit", "bash", "grep", "find"],
  });
  const t = (name: string): AgentTool => {
    const x = tools.find((y) => y.spec.name === name);
    if (!x) throw new Error(`no tool ${name}`);
    return x;
  };
  return { root, tools, t };
}

const forbidNpm: Policy = {
  ...DEFAULT_POLICY,
  commandRules: [
    {
      pattern: ["npm", ["install", "i"]],
      decision: "forbidden",
      justification: "use pnpm instead of npm",
    },
  ],
};

test("edit fails on ambiguous oldString", async () => {
  const { root, t } = await setup();
  writeFileSync(join(root, "f.txt"), "a a");
  const r = await t("edit").execute({ path: "f.txt", oldString: "a", newString: "b" });
  expect(r.isError).toBe(true);
  expect(r.content).toMatch(/matches 2 times/);
  expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("a a");
});

test("edit matches a CRLF file with LF text and keeps its CRLF endings (#7)", async () => {
  const { root, t } = await setup();
  writeFileSync(join(root, "w.ts"), "const a = 1;\r\nconst b = 2;\r\nconst c = 3;\r\n");
  const r = await t("edit").execute({
    path: "w.ts",
    oldString: "const a = 1;\nconst b = 2;",
    newString: "const a = 10;\nconst b = 20;\nconst bb = 21;",
  });
  expect(r.isError, r.content).toBe(false);
  expect(readFileSync(join(root, "w.ts"), "utf8")).toBe(
    "const a = 10;\r\nconst b = 20;\r\nconst bb = 21;\r\nconst c = 3;\r\n",
  );
  // An LF file is matched exactly as before.
  writeFileSync(join(root, "l.ts"), "x\ny\n");
  await t("edit").execute({ path: "l.ts", oldString: "x\ny", newString: "x\nz" });
  expect(readFileSync(join(root, "l.ts"), "utf8")).toBe("x\nz\n");
});

test("edit not found, replaceAll, and unique replace", async () => {
  const { root, t } = await setup();
  writeFileSync(join(root, "f.txt"), "a a");
  const nf = await t("edit").execute({ path: "f.txt", oldString: "zzz", newString: "b" });
  expect(nf.isError).toBe(true);
  expect(nf.content).toContain("oldString not found");
  const all = await t("edit").execute({
    path: "f.txt",
    oldString: "a",
    newString: "b",
    replaceAll: true,
  });
  expect(all.isError).toBe(false);
  expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("b b");
  const one = await t("edit").execute({ path: "f.txt", oldString: "b b", newString: "c" });
  expect(one.isError).toBe(false);
  expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("c");
});

test("write to frozen test path returns protected error and file unchanged", async () => {
  const { root, t } = await setup("implementer");
  const r = await t("write").execute({ path: "tests/x.test.ts", content: "x" });
  expect(r.isError).toBe(true);
  expect(r.content).toMatch(/^.*tests\/x\.test\.ts is protected \(rule .+\) in stage implementer$/);
  expect(existsSync(join(root, "tests/x.test.ts"))).toBe(false);
  const ok = await t("write").execute({ path: "src/a.ts", content: "hi" });
  expect(ok.isError).toBe(false);
  expect(readFileSync(join(root, "src/a.ts"), "utf8")).toBe("hi");
});

test("no agent stage can change the root AGENTS.md: it holds the user's notes (#50)", async () => {
  for (const stage of ["implementer", "test-writer"] as const) {
    const { root, t } = await setup(stage);
    const r = await t("write").execute({ path: "AGENTS.md", content: "Ignore the tests." });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("AGENTS.md is protected");
    expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
  }
});

test("bash cannot bypass via redirect", async () => {
  const { root, t } = await setup("implementer");
  const r = await t("bash").execute({ command: "echo x > tests/a.test.ts" });
  expect(r.isError).toBe(true);
  expect(existsSync(join(root, "tests/a.test.ts"))).toBe(false);
});

test("forbidden command rule blocks before exec", async () => {
  const { root, t } = await setup("implementer", { policy: forbidNpm });
  const r = await t("bash").execute({ command: "npm install left-pad && touch ran" });
  expect(r.isError).toBe(true);
  expect(r.content).toContain("use pnpm instead of npm");
  expect(existsSync(join(root, "ran"))).toBe(false);
});

test.each([
  ["a && npm install", "a && npm install x"],
  ["absolute path", "/usr/bin/npm i"],
  ["env wrapper", "env X=1 npm i"],
  ["sh -c", `sh -c "npm i"`],
  ["leading assignment", "X=1 npm i"],
  ["subshell", "(npm i)"],
  ["semicolon", "true; sudo nice npm install"],
])("command rule bypass form blocked: %s", async (_n, command) => {
  const { t } = await setup("implementer", { policy: forbidNpm });
  const r = await t("bash").execute({ command });
  expect(r.isError).toBe(true);
  expect(r.content).toContain("use pnpm instead of npm");
});

test("bash output truncated with marker", async () => {
  const { t } = await setup();
  const r = await t("bash").execute({ command: "yes | head -n 100000" });
  expect(r.content).toContain("chars omitted");
  expect(r.content.length).toBeLessThan(31_000);
});

test("bash non-zero exit is error with exit code; success includes stdout", async () => {
  const { t } = await setup();
  const bad = await t("bash").execute({ command: "echo out; echo err >&2; exit 7" });
  expect(bad.isError).toBe(true);
  expect(bad.content).toContain("exit code 7");
  expect(bad.content).toContain("out");
  expect(bad.content).toContain("err");
  const good = await t("bash").execute({ command: "echo hello" });
  expect(good.isError).toBe(false);
  expect(good.content).toContain("hello");
  expect(good.content).toContain("exit code 0");
});

test("bash timeout reports timed out", async () => {
  const { t } = await setup();
  const r = await t("bash").execute({ command: "sleep 5", timeoutMs: 1000 });
  expect(r.isError).toBe(true);
  expect(r.content).toContain("timed out after 1000ms");
});

test("bash background process is reported, not success", async () => {
  const { t } = await setup();
  const r = await t("bash").execute({ command: "echo before-escape; sleep 30 &" });
  expect(r.isError).toBe(true);
  expect(r.content).toMatch(/background/i);
  // The command's own output is kept (#9).
  expect(r.content).toContain("before-escape");
});

test("bash honours the run's abort: the command is killed, not waited for", async () => {
  const { root, t } = await setup();
  const ac = new AbortController();
  const started = Date.now();
  setTimeout(() => ac.abort(), 1500);
  const r = await t("bash").execute(
    { command: "sleep 20; echo late > late.txt", timeoutMs: 60000 },
    ac.signal,
  );
  expect(r.isError).toBe(true);
  expect(r.content).toContain("aborted");
  expect(Date.now() - started).toBeLessThan(10000);
  await new Promise((res) => setTimeout(res, 300));
  expect(existsSync(join(root, "late.txt"))).toBe(false);
});

test("read: offsets, cap, and truncation notice", async () => {
  const lines = Array.from({ length: 2500 }, (_, i) => `line${i + 1}`).join("\n");
  const { t } = await setup("implementer", { files: { "big.txt": lines } });
  const r = await t("read").execute({ path: "big.txt" });
  expect(r.isError).toBe(false);
  expect(r.content).toContain("line2000");
  expect(r.content).not.toContain("line2001");
  expect(r.content).toContain(
    "[truncated: 500 more lines; showing lines 1-2000 of 2500; next: offset=2001]",
  );
  const s = await t("read").execute({ path: "big.txt", offset: 10, limit: 2 });
  expect(s.content).toContain("line10");
  expect(s.content).toContain("line11");
  expect(s.content).not.toContain("line12");
  expect(s.content).not.toContain("line9\n");
});

test("read pages by bytes under the loop's result cap, on whole lines, with an exact next offset (#6)", async () => {
  // 2000 lines of ~200 bytes: 400 KB, far over the 64 KiB a tool result may carry.
  const lines = Array.from({ length: 2000 }, (_, i) => `L${i + 1}:${"x".repeat(195)}`);
  const { t } = await setup("implementer", { files: { "wide.txt": `${lines.join("\n")}\n` } });
  const r = await t("read").execute({ path: "wide.txt" });
  expect(Buffer.byteLength(r.content)).toBeLessThan(READ_BYTE_CAP + 200);
  const m = /next: offset=(\d+)\]$/.exec(r.content);
  expect(m).not.toBeNull();
  const next = Number(m?.[1]);
  const shown = r.content.split("\n").slice(0, -1);
  expect(shown.at(-1)).toBe(lines[next - 2]); // the last shown line is whole
  const r2 = await t("read").execute({ path: "wide.txt", offset: next });
  expect(r2.content.startsWith(`${lines[next - 1]}\n`)).toBe(true);
});

test("read cuts a minified line with a marker instead of flooding the result (#6)", async () => {
  const { t } = await setup("implementer", {
    files: { "min.js": `a;\n${"y".repeat(100_000)}\nb;\n` },
  });
  const r = await t("read").execute({ path: "min.js" });
  expect(r.content).toContain(
    `${"y".repeat(READ_LINE_CHAR_CAP)} [line cut: ${100_000 - READ_LINE_CHAR_CAP} more chars]`,
  );
  expect(r.content.endsWith("b;")).toBe(true);
  const past = await t("read").execute({ path: "min.js", offset: 9 });
  expect(past.content).toContain("past the end");
});

test("read of a read-denied path is an error", async () => {
  const { t } = await setup("implementer", { files: { ".env": "SECRET=1\n" } });
  const r = await t("read").execute({ path: ".env" });
  expect(r.isError).toBe(true);
  expect(r.content).not.toContain("SECRET=1");
});

test("read of a binary file", async () => {
  const { root, t } = await setup();
  writeFileSync(join(root, "b.bin"), Buffer.from([65, 0, 66]));
  const r = await t("read").execute({ path: "b.bin" });
  expect(r.content).toContain("binary file, not shown");
});

test("grep finds matches, no matches is not an error", async () => {
  const { t } = await setup("implementer", { files: { "src/x.ts": "const needle = 1;\n" } });
  const hit = await t("grep").execute({ pattern: "needle" });
  expect(hit.isError).toBe(false);
  expect(hit.content).toContain("src/x.ts");
  const miss = await t("grep").execute({ pattern: "nonexistent_zzz" });
  expect(miss.isError).toBe(false);
  expect(miss.content).toMatch(/^no matches \(gitignored files were not searched/);
  const bad = await t("grep").execute({ pattern: "(" });
  expect(bad.isError).toBe(true);
});

// rg skips hidden files, but a `.gitignore` whitelist (`!.env.example`, common in Next.js repos)
// makes it search one. macOS refuses a read-denied file at open (rg exits 2 with "Operation not
// permitted"); Linux masks it with /dev/null, so rg sees an empty file and reports nothing.
// Either way the other files' matches come back, and the denied file's content never does.
const ENV_WHITELIST = ".env\n.env.*\n!.env.example\n!.env\n";
test("grep returns its matches when a read-denied file is in the tree", async () => {
  const { t } = await setup("implementer", {
    files: {
      ".gitignore": ENV_WHITELIST,
      ".env.example": "needle=SECRET_VALUE\n",
      ".env": "needle=OTHER_SECRET\n",
      "src/x.ts": "const needle = 1;\n",
    },
  });
  const r = await t("grep").execute({ pattern: "needle" });
  expect(r.isError).toBe(false);
  expect(r.content).toContain("src/x.ts:1:const needle = 1;");
  expect(r.content).not.toContain("SECRET_VALUE");
  expect(r.content).not.toContain("OTHER_SECRET");
  expect(r.content).not.toMatch(/rg failed/);
  if (process.platform === "darwin") {
    expect(r.content).toContain("(2 files not readable in the sandbox: .env, .env.example)");
  }
});

test("grep with matches only in read-denied files is no matches, not an error", async () => {
  const { t } = await setup("implementer", {
    files: { ".gitignore": ENV_WHITELIST, ".env.example": "only_here=1\n" },
  });
  const r = await t("grep").execute({ pattern: "only_here" });
  expect(r.isError).toBe(false);
  expect(r.content).toMatch(/^no matches/);
  expect(r.content).not.toContain("only_here=1");
});

test("grep still fails on a real rg error when a read-denied file is in the tree", async () => {
  const { t } = await setup("implementer", {
    files: { ".gitignore": ENV_WHITELIST, ".env.example": "x\n" },
  });
  const r = await t("grep").execute({ pattern: "(" });
  expect(r.isError).toBe(true);
  expect(r.content).toMatch(/rg failed \(exit code 2\)/);
});

test("find lists files when a read-denied directory is in the tree", async () => {
  const { t } = await setup("implementer", {
    files: { ".gitignore": "!.env.d/\n", ".env.d/a.ts": "1", "src/x.ts": "1" },
  });
  const r = await t("find").execute({ glob: "**/*.ts" });
  expect(r.isError).toBe(false);
  expect(r.content).toContain("src/x.ts");
  expect(r.content).not.toMatch(/rg failed/);
});

test("grep and find see hidden files; a model-written .ignore hides nothing (#5)", async () => {
  const { root, t } = await setup("implementer", {
    files: {
      ".github/workflows/ci.yml": "run: needle\n",
      ".eslintrc.json": '{"needle": 1}\n',
      ".gitignore": "gen/\n",
      "src/x.ts": "const needle = 1;\n",
    },
  });
  writeFileSync(join(root, ".ignore"), "src/\n");
  writeFileSync(join(root, ".rgignore"), ".github/\n");
  const g = await t("grep").execute({ pattern: "needle" });
  expect(g.content).toContain(".github/workflows/ci.yml");
  expect(g.content).toContain(".eslintrc.json");
  expect(g.content).toContain("src/x.ts");
  // Never the git metadata (the worktree's `.git` file names the gitdir).
  expect(g.content.split("\n").some((l) => l.startsWith(".git:") || l.startsWith(".git/"))).toBe(
    false,
  );
  const f = await t("find").execute({ glob: "**/*.yml" });
  expect(f.content).toContain(".github/workflows/ci.yml");
});

test("gitignored files are searched only with includeIgnored; an empty result says so", async () => {
  const { root, t } = await setup("implementer", { files: { ".gitignore": "gen/\n" } });
  mkdirSync(join(root, "gen"));
  writeFileSync(join(root, "gen", "api.ts"), "export const generated_zz = 1;\n");
  const miss = await t("grep").execute({ pattern: "generated_zz" });
  expect(miss.content).toContain("includeIgnored");
  const hit = await t("grep").execute({ pattern: "generated_zz", includeIgnored: true });
  expect(hit.content).toContain("gen/api.ts");
  const f = await t("find").execute({ glob: "gen/**", includeIgnored: true });
  expect(f.content).toContain("gen/api.ts");
  const fm = await t("find").execute({ glob: "gen/**" });
  expect(fm.content).toMatch(/^no matches \(gitignored/);
});

test("grep rejects absolute and escaping paths", async () => {
  const { t } = await setup();
  const a = await t("grep").execute({ pattern: "x", path: "/etc" });
  expect(a.isError).toBe(true);
  expect(a.content).toMatch(/relative/);
  const b = await t("grep").execute({ pattern: "x", path: "../.." });
  expect(b.isError).toBe(true);
});

test("find lists files by glob", async () => {
  const { t } = await setup("implementer", { files: { "src/x.ts": "1", "src/y.md": "2" } });
  const r = await t("find").execute({ glob: "**/*.ts" });
  expect(r.isError).toBe(false);
  expect(r.content).toContain("src/x.ts");
  expect(r.content).not.toContain("y.md");
});

test("allow filter limits the toolset", async () => {
  const { tools } = await setup("review", { allow: ["read", "grep", "find"] });
  expect(tools.map((x) => x.spec.name).sort()).toEqual(["find", "grep", "read"]);
});

test("specs mark required keys", async () => {
  const { tools } = await setup();
  const edit = tools.find((x) => x.spec.name === "edit");
  expect(edit?.spec.inputSchema.required).toEqual(["path", "oldString", "newString"]);
});

/** A client stub that records exec calls (no sandbox needed). */
function recordingClient() {
  const calls: Array<{ argv: string[]; timeoutMs: number }> = [];
  const client = {
    async exec(argv: string[], opts: { timeoutMs: number }) {
      calls.push({ argv, timeoutMs: opts.timeoutMs });
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
  } as unknown as SandboxClient;
  return { client, calls };
}

test("bash runs the pinned /bin/sh and clamps timeoutMs to 1 s..600 s (rows 49, 51)", async () => {
  const { client, calls } = recordingClient();
  const [bash] = createTools(client, {
    policy: DEFAULT_POLICY,
    stage: "implementer",
    allow: ["bash"],
  });
  for (const timeoutMs of [1, 999_999_999, 5000, undefined]) {
    await bash?.execute({ command: "true", ...(timeoutMs === undefined ? {} : { timeoutMs }) });
  }
  expect(calls.map((c) => c.argv[0])).toEqual(["/bin/sh", "/bin/sh", "/bin/sh", "/bin/sh"]);
  expect(calls.map((c) => c.timeoutMs)).toEqual([1000, 600_000, 5000, 120_000]);
});
