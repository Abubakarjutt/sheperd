import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DEFAULT_POLICY } from "@rewire/policy";
import { expect, test } from "vitest";
import { macDeveloperBin, profileFor, SandboxClient, withDeveloperBin } from "../src/index.js";
import { tmp } from "./helpers.js";

const mac = process.platform === "darwin";

function setup(stage: Parameters<typeof profileFor>[0] = "implementer") {
  const root = tmp();
  const scratch = tmp("rewire-scratch-");
  return { root, scratch, c: new SandboxClient(profileFor(stage, root, DEFAULT_POLICY, scratch)) };
}

test("client write into denied path rejects with canonical path", async () => {
  const { root, c } = setup();
  await expect(c.write("a.test.ts", "x")).rejects.toMatchObject({
    code: "path_protected",
    message: expect.stringContaining(join(root, "a.test.ts")),
  });
  expect(existsSync(join(root, "a.test.ts"))).toBe(false);
});

test("client write/read allowed path roundtrips; checkPath reports", async () => {
  const { root, c } = setup();
  await c.write("src/a.ts", "hello");
  expect(readFileSync(join(root, "src/a.ts"), "utf8")).toBe("hello");
  expect(await c.read("src/a.ts")).toBe("hello");
  expect(await c.checkPath("write", "src/a.ts")).toEqual({ allowed: true });
  const d = await c.checkPath("write", ".git/config");
  expect(d).toEqual({
    allowed: false,
    canonical: join(root, ".git", "config"),
    rule: expect.any(String),
  });
  expect(await c.checkPath("write", "/etc/passwd")).toMatchObject({
    allowed: false,
    rule: "<outside-root>",
  });
});

test("read of credential glob is denied", async () => {
  const { root, c } = setup();
  writeFileSync(join(root, ".env"), "SECRET=1");
  await expect(c.read(".env")).rejects.toMatchObject({ code: "path_protected" });
});

test("exec runs, reports exit code and output", async () => {
  const { c } = setup();
  const r = await c.exec(["sh", "-c", "echo out; echo err >&2; exit 7"], { timeoutMs: 10000 });
  expect(r).toMatchObject({ exitCode: 7, stdout: "out\n", timedOut: false });
  expect(r.stderr).toContain("err");
});

test("exec of a missing command is binary_missing", async () => {
  const { c } = setup();
  await expect(c.exec(["definitely-not-a-cmd-xyz"], { timeoutMs: 5000 })).rejects.toMatchObject({
    code: "binary_missing",
  });
});

test("exec timeout sets timedOut", async () => {
  const { c } = setup();
  const r = await c.exec(["sleep", "30"], { timeoutMs: 300 });
  expect(r.timedOut).toBe(true);
});

test("exec honours cwd", async () => {
  const { root, c } = setup();
  mkdirSync(join(root, "sub"));
  const r = await c.exec(["pwd"], { timeoutMs: 5000, cwd: join(root, "sub") });
  expect(r.stdout.trim()).toBe(join(root, "sub"));
});

test.skipIf(!mac)("implementer exec cannot write a test file", async () => {
  const { root, c } = setup();
  const r = await c.exec(["sh", "-c", "echo x > a.test.ts"], { timeoutMs: 10000, cwd: root });
  expect(r.exitCode).not.toBe(0);
  expect(existsSync(join(root, "a.test.ts"))).toBe(false);
  const ok = await c.exec(["sh", "-c", "echo x > a.ts"], { timeoutMs: 10000, cwd: root });
  expect(ok.exitCode).toBe(0);
});

test("profile file is mode 0600 and removed by dispose", () => {
  const { c } = setup();
  expect(statSync(c.profilePath).mode & 0o777).toBe(0o600);
  c.dispose();
  expect(existsSync(c.profilePath)).toBe(false);
});

test("unrunnable binary fails closed with sandbox_unavailable", async () => {
  const c = new SandboxClient(profileFor("spec", tmp(), DEFAULT_POLICY, tmp()), "/nonexistent/bin");
  await expect(c.read("x")).rejects.toMatchObject({ code: "sandbox_unavailable" });
});

test.skipIf(!mac)(
  "output cap kills the supervisor gracefully so detached descendants are swept",
  { timeout: 20000 },
  async () => {
    const root = tmp();
    const scratch = tmp("rewire-scratch-");
    const c = new SandboxClient(profileFor("verify", root, DEFAULT_POLICY, scratch), undefined, {
      maxOutputBytes: 64 * 1024,
    });
    const pyfile = join(scratch, "d.py");
    const pidfile = join(scratch, "pid");
    writeFileSync(
      pyfile,
      `import os,time\nif os.fork()==0:\n    os.setsid()\n    open(${JSON.stringify(pidfile)},"w").write(str(os.getpid()))\n    time.sleep(30)\n    os._exit(0)\n`,
    );
    // The capped run comes back with head + tail (#9), or as an escape for the detached child.
    const r = await c
      .exec(["sh", "-c", `python3 ${pyfile} & sleep 1; yes | head -c 5000000`], {
        timeoutMs: 20000,
        cwd: root,
      })
      .catch((e: unknown) => e);
    expect(
      (r as { outputCapped?: boolean }).outputCapped === true ||
        (r as { code?: string }).code === "sandbox_escape",
    ).toBe(true);
    const pid = Number(readFileSync(pidfile, "utf8"));
    await new Promise((r) => setTimeout(r, 300));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (alive) process.kill(pid, "SIGKILL");
    expect(alive).toBe(false);
  },
);

test("implementer bash has a temp and cache dir in its scratch (#4), never in the worktree", async () => {
  const root = tmp();
  const scratch = tmp("rewire-scratch-");
  const c = new SandboxClient(profileFor("implementer", root, DEFAULT_POLICY, scratch), undefined, {
    tmpdirInScratch: true,
  });
  const r = await c.exec(
    [
      "sh",
      "-c",
      'f=$(mktemp) && echo ok > "$f" && cat "$f" && mkdir -p "$XDG_CACHE_HOME/x" && echo "$npm_config_cache"',
    ],
    { timeoutMs: 10000 },
  );
  expect(r.exitCode, r.stderr).toBe(0);
  expect(r.stdout).toContain("ok\n");
  expect(r.stdout).toContain(scratch);
  // Test files stay write-denied. On Linux the OS layer does not block creating a denied file
  // (documented residual: the protected-paths gate catches it), so this holds on macOS only.
  if (mac) {
    const denied = await c.exec(["sh", "-c", "echo x > a.test.ts"], { timeoutMs: 10000 });
    expect(denied.exitCode).not.toBe(0);
    expect(existsSync(join(root, "a.test.ts"))).toBe(false);
  }
});

test("a worktree's repo git config and rewire data are not readable from the implementer", async () => {
  const repo = tmp();
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(repo, ".git", "config"), "url = https://u:TOKEN@x/y.git\n");
  mkdirSync(join(repo, ".rewire", "sessions"), { recursive: true });
  writeFileSync(join(repo, ".rewire", "sessions", "s.jsonl"), "TRANSCRIPT\n");
  const wt = join(repo, ".rewire", "worktrees", "r1");
  mkdirSync(wt, { recursive: true });
  const c = new SandboxClient(
    profileFor("implementer", wt, DEFAULT_POLICY, tmp("rewire-scratch-")),
  );
  const r = await c.exec(
    ["sh", "-c", "cat ../../../.git/config; cat ../../sessions/s.jsonl; true"],
    { timeoutMs: 10000 },
  );
  expect(r.stdout).not.toContain("TOKEN");
  expect(r.stdout).not.toContain("TRANSCRIPT");
  await expect(c.read(join(repo, ".git", "config"))).rejects.toMatchObject({
    code: "path_protected",
  });
});

test("a command's own exit 124 and 120 come back as plain exit codes", async () => {
  const { root, c } = setup("chat");
  const r124 = await c.exec(["sh", "-c", "echo hi; exit 124"], { timeoutMs: 10000, cwd: root });
  expect(r124).toMatchObject({ exitCode: 124, timedOut: false, stdout: "hi\n" });
  const r120 = await c.exec(["sh", "-c", "echo hi; exit 120"], { timeoutMs: 10000, cwd: root });
  expect(r120).toMatchObject({ exitCode: 120, stdout: "hi\n" });
});

test("chat profile: exec cannot write the root but can write scratch", async () => {
  const { root, scratch, c } = setup("chat");
  const denied = await c.exec(["sh", "-c", "echo x > a.txt"], { timeoutMs: 10000, cwd: root });
  expect(denied.exitCode).not.toBe(0);
  expect(denied.stderr).toMatch(
    /a\.txt: (Operation not permitted|Read-only file system|Permission denied)/,
  );
  expect(existsSync(join(root, "a.txt"))).toBe(false);
  const ok = await c.exec(["sh", "-c", `echo x > "${scratch}/a"`], { timeoutMs: 10000, cwd: root });
  expect(ok.exitCode).toBe(0);
  expect(readFileSync(join(scratch, "a"), "utf8")).toBe("x\n");
});

test("chat profile: exec cannot read .env files at the repo root or below", async () => {
  const { root, c } = setup("chat");
  mkdirSync(join(root, "sub"));
  writeFileSync(join(root, ".env"), "SECRET_ONE=hunter2");
  writeFileSync(join(root, "sub/.env.local"), "SECRET_TWO=hunter3");
  for (const f of [".env", "sub/.env.local"]) {
    const r = await c.exec(["sh", "-c", `cat ${f}`], { timeoutMs: 10000, cwd: root });
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout).not.toContain("hunter");
  }
});

test("checkPaths decides many paths in one binary run, as checkPath does", async () => {
  const { root, c } = setup("chat");
  mkdirSync(join(root, "a\nb"), { recursive: true });
  writeFileSync(join(root, "a\nb", ".env"), "K=1");
  writeFileSync(join(root, "ok.ts"), "x");
  const paths = [
    join(root, "ok.ts"),
    join(root, ".env"),
    join(root, "a\nb", ".env"),
    join(root, "x y.ts"),
  ];
  const got = await c.checkPaths("read", paths);
  expect(got).toHaveLength(4);
  expect(got[0]).toEqual({ allowed: true });
  expect(got[1]).toMatchObject({ allowed: false, rule: "**/.env*" });
  expect(got[2]).toMatchObject({ allowed: false, rule: "**/.env*" });
  expect(got[3]).toEqual({ allowed: true });
  for (const [i, p] of paths.entries())
    expect(got[i]?.allowed).toBe((await c.checkPath("read", p)).allowed);
  expect(await c.checkPaths("read", [])).toEqual([]);
});

test("with tmpdirInScratch, a command gets the scratch dir as TMPDIR and can write there (#54)", async () => {
  const root = tmp();
  const scratch = tmp("rewire-scratch-");
  const c = new SandboxClient(profileFor("chat", root, DEFAULT_POLICY, scratch), undefined, {
    tmpdirInScratch: true,
  });
  const r = await c.exec(["sh", "-c", 'printf %s "$TMPDIR" && echo x > "$TMPDIR/probe"'], {
    timeoutMs: 20_000,
  });
  expect(r.exitCode).toBe(0);
  expect(realpathSync(r.stdout)).toBe(realpathSync(scratch));
  expect(readFileSync(join(scratch, "probe"), "utf8")).toBe("x\n");
});

test("without it (the gates), the scratch dir is not TMPDIR, so it stays as the gates leave it", async () => {
  const { scratch, c } = setup("verify");
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell parameter expansion
  const r = await c.exec(["sh", "-c", 'printf %s "${TMPDIR:-unset}"'], { timeoutMs: 20_000 });
  expect(r.stdout).not.toBe(scratch);
  expect(r.stdout === "unset" || !realpathSync(r.stdout).startsWith(realpathSync(scratch))).toBe(
    true,
  );
});

test("on macOS the developer tools dir comes first on PATH, so git skips the xcrun shim", async () => {
  expect(withDeveloperBin("/usr/bin:/bin:/x/usr/bin", "/x/usr/bin")).toBe(
    "/x/usr/bin:/usr/bin:/bin",
  );
  expect(withDeveloperBin(undefined, "/x")).toBe("/x");
  const bin = macDeveloperBin();
  if (!mac || bin === undefined) return;
  const { c } = setup("spec");
  const r = await c.exec(["sh", "-c", "command -v git"], { timeoutMs: 20_000 });
  expect(r.stdout.trim()).toBe(join(bin, "git"));
});
