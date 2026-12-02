import { chmodSync, existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_POLICY } from "@rewire/policy";
import { expect, test } from "vitest";
import {
  expandHome,
  findSandboxBinary,
  profileFor,
  SandboxClient,
  sandboxAvailable,
} from "../src/index.js";
import { tmp } from "./helpers.js";

function fake(script: string): string {
  const p = join(tmp("rewire-fake-"), "bin");
  writeFileSync(p, `#!/bin/sh\n${script}\n`);
  chmodSync(p, 0o755);
  return p;
}

function client(
  script: string,
  opts?: {
    watchdogMs?: number;
    execGraceMs?: number;
    maxOutputBytes?: number;
    killGraceMs?: number;
  },
) {
  const profile = profileFor("implementer", tmp(), DEFAULT_POLICY, tmp());
  return new SandboxClient(profile, fake(script), opts);
}

test("exit 120 with escaped descendant -> sandbox_escape", async () => {
  const c = client("echo 'sandbox: escaped descendant 123' >&2; exit 120");
  await expect(c.exec(["x"], { timeoutMs: 1000 })).rejects.toMatchObject({
    code: "sandbox_escape",
  });
});

test("exit 120 other -> sandbox_unavailable", async () => {
  const c = client("echo boom >&2; exit 120");
  await expect(c.exec(["x"], { timeoutMs: 1000 })).rejects.toMatchObject({
    code: "sandbox_unavailable",
  });
  await expect(c.read("a")).rejects.toMatchObject({ code: "sandbox_unavailable" });
});

test("killed by signal -> sandbox_unavailable", async () => {
  const c = client("kill -9 $$");
  await expect(c.checkPath("read", "a")).rejects.toMatchObject({ code: "sandbox_unavailable" });
  await expect(c.exec(["x"], { timeoutMs: 1000 })).rejects.toMatchObject({
    code: "sandbox_unavailable",
  });
});

test("exit 3 with unparseable output -> sandbox_unavailable", async () => {
  const c = client("echo 'not json' >&2; exit 3");
  await expect(c.checkPath("write", "a")).rejects.toMatchObject({ code: "sandbox_unavailable" });
  await expect(c.write("a", "x")).rejects.toMatchObject({ code: "sandbox_unavailable" });
});

test("unexpected exit code on checkPath -> sandbox_unavailable", async () => {
  const c = client("exit 42");
  await expect(c.checkPath("read", "a")).rejects.toMatchObject({ code: "sandbox_unavailable" });
});

test("hanging binary -> watchdog fires", { timeout: 8000 }, async () => {
  const c = client("sleep 30", { watchdogMs: 300 });
  await expect(c.read("a")).rejects.toMatchObject({
    code: "sandbox_unavailable",
    message: expect.stringContaining("watchdog"),
  });
});

test("exec watchdog is timeoutMs + grace", { timeout: 8000 }, async () => {
  const c = client("sleep 30", { execGraceMs: 300 });
  await expect(c.exec(["x"], { timeoutMs: 100 })).rejects.toMatchObject({
    code: "sandbox_unavailable",
    message: expect.stringContaining("watchdog"),
  });
});

test("oversized output -> sandbox_unavailable", { timeout: 8000 }, async () => {
  const c = client("yes | head -c 100000", { maxOutputBytes: 1000 });
  await expect(c.read("a")).rejects.toMatchObject({
    code: "sandbox_unavailable",
    message: expect.stringContaining("output"),
  });
});

test("exec cwd outside root -> path_protected <outside-root>", async () => {
  const c = client("exit 0");
  const outside = tmp();
  await expect(c.exec(["x"], { timeoutMs: 1000, cwd: outside })).rejects.toMatchObject({
    code: "path_protected",
    message: expect.stringContaining(`${outside} is protected (rule <outside-root>)`),
  });
});

test("exec exit 3 is the child's plain exit code", async () => {
  const c = client("exit 3");
  expect(await c.exec(["x"], { timeoutMs: 1000 })).toMatchObject({ exitCode: 3 });
});

test("REWIRE_SANDBOX_BIN pointing at a missing file -> binary_missing", () => {
  const old = process.env.REWIRE_SANDBOX_BIN;
  process.env.REWIRE_SANDBOX_BIN = "/nonexistent/rewire-sandbox";
  try {
    expect(() => findSandboxBinary()).toThrow(expect.objectContaining({ code: "binary_missing" }));
  } finally {
    if (old === undefined) Reflect.deleteProperty(process.env, "REWIRE_SANDBOX_BIN");
    else process.env.REWIRE_SANDBOX_BIN = old;
  }
});

test("REWIRE_SANDBOX_BIN override is used", () => {
  const old = process.env.REWIRE_SANDBOX_BIN;
  const p = fake("exit 0");
  process.env.REWIRE_SANDBOX_BIN = p;
  try {
    expect(findSandboxBinary()).toBe(p);
  } finally {
    if (old === undefined) Reflect.deleteProperty(process.env, "REWIRE_SANDBOX_BIN");
    else process.env.REWIRE_SANDBOX_BIN = old;
  }
});

// I1: the run must find every binary `rewire doctor` reports.
test("findSandboxBinary searches absolute PATH entries after the source checkout", () => {
  const p = fake("exit 0");
  const dir = join(p, "..");
  const named = join(dir, "rewire-sandbox");
  writeFileSync(named, "#!/bin/sh\nexit 0\n");
  chmodSync(named, 0o755);
  expect(findSandboxBinary({ env: { PATH: `/nonexistent:${dir}` }, sourceRoot: null })).toBe(named);
  // Relative PATH entries are never searched (#25).
  expect(() => findSandboxBinary({ env: { PATH: "relative/dir" }, sourceRoot: null })).toThrow(
    expect.objectContaining({ code: "binary_missing" }),
  );
});

test("findSandboxBinary prefers the newer of target/release and target/debug", () => {
  const root = tmp("rewire-src-");
  const mk = (profile: string, mtime: number): string => {
    mkdirSync(join(root, "target", profile), { recursive: true });
    const p = join(root, "target", profile, "rewire-sandbox");
    writeFileSync(p, "#!/bin/sh\nexit 0\n");
    chmodSync(p, 0o755);
    utimesSync(p, mtime, mtime);
    return p;
  };
  mk("release", 1_000_000);
  const debug = mk("debug", 2_000_000);
  expect(findSandboxBinary({ env: {}, sourceRoot: root })).toBe(debug);
  const release = mk("release", 3_000_000);
  expect(findSandboxBinary({ env: {}, sourceRoot: root })).toBe(release);
});

test("expandHome handles bare ~", () => {
  expect(expandHome("~")).toBe(homedir());
});

test("exec cwd inside an extraWrite dir outside root -> path_protected <outside-root>", async () => {
  const scratch = tmp("rewire-scratch-");
  const c = new SandboxClient(profileFor("verify", tmp(), DEFAULT_POLICY, scratch), fake("exit 0"));
  await expect(c.exec(["x"], { timeoutMs: 1000, cwd: scratch })).rejects.toMatchObject({
    code: "path_protected",
    message: expect.stringContaining(`${scratch} is protected (rule <outside-root>)`),
  });
});

test("fake binary ignoring SIGTERM is SIGKILLed after the grace", { timeout: 8000 }, async () => {
  const mark = join(tmp("rewire-mark-"), "term");
  const c = client(`trap 'echo t > ${mark}' TERM; while :; do sleep 0.1; done`, {
    // generous: a freshly written executable can take a while to start on macOS
    watchdogMs: 1500,
    killGraceMs: 400,
  });
  const t0 = Date.now();
  const err = await c.read("a").catch((e: Error) => e);
  expect((err as Error).message).toContain("watchdog");
  expect((err as Error).message).toContain("SIGKILLed");
  expect(Date.now() - t0).toBeGreaterThanOrEqual(1850);
  expect(existsSync(mark)).toBe(true);
});

// I2/R40: CI sets REWIRE_REQUIRE_SANDBOX=1 so sandbox suites fail instead of skipping.
test("sandboxAvailable: false when missing, a hard failure when REWIRE_REQUIRE_SANDBOX=1", () => {
  const missing = { REWIRE_SANDBOX_BIN: "/nonexistent/rewire-sandbox" };
  expect(sandboxAvailable({ env: missing })).toBe(false);
  expect(() => sandboxAvailable({ env: { ...missing, REWIRE_REQUIRE_SANDBOX: "1" } })).toThrow(
    /REWIRE_REQUIRE_SANDBOX/,
  );
  expect(sandboxAvailable({ env: { REWIRE_SANDBOX_BIN: fake("exit 0") } })).toBe(true);
});

// The binary's own verdict comes on fd 3 (`--status-fd 3`), never from the exit code alone.
test("a command's own exit 124 with an exit verdict is not a timeout", async () => {
  const c = client(`echo out; echo '{"verdict":"exit","code":124}' >&3; exit 124`);
  expect(await c.exec(["x"], { timeoutMs: 1000 })).toMatchObject({
    exitCode: 124,
    stdout: "out\n",
    timedOut: false,
  });
});

test("a command's own exit 120 with an exit verdict keeps its output", async () => {
  const c = client(`echo out; echo err >&2; echo '{"verdict":"exit","code":120}' >&3; exit 120`);
  expect(await c.exec(["x"], { timeoutMs: 1000 })).toMatchObject({
    exitCode: 120,
    stdout: "out\n",
  });
});

test("a timeout verdict is a timeout", async () => {
  const c = client(`echo partial; echo '{"verdict":"timeout"}' >&3; exit 124`);
  expect(await c.exec(["x"], { timeoutMs: 1000 })).toMatchObject({
    timedOut: true,
    stdout: "partial\n",
  });
});

test("an escape verdict throws sandbox_escape carrying the command's output", async () => {
  const c = client(
    `echo built; echo 'sandbox: escaped descendant 9' >&2; echo '{"verdict":"escaped","pid":9}' >&3; exit 120`,
  );
  await expect(c.exec(["x"], { timeoutMs: 1000 })).rejects.toMatchObject({
    code: "sandbox_escape",
    stdout: "built\n",
  });
});

test("a verdict that disagrees with the exit code fails closed", async () => {
  const c = client(`echo '{"verdict":"exit","code":0}' >&3; exit 120`);
  await expect(c.exec(["x"], { timeoutMs: 1000 })).rejects.toMatchObject({
    code: "sandbox_unavailable",
  });
});

test("linux reaper 120: the escape line decides, else it is the command's own 120", async () => {
  const esc = client(
    `echo 'sandbox: escaped descendant 4' >&2; echo '{"verdict":"exit","code":120,"reaper":true}' >&3; exit 120`,
  );
  await expect(esc.exec(["x"], { timeoutMs: 1000 })).rejects.toMatchObject({
    code: "sandbox_escape",
  });
  const own = client(`echo '{"verdict":"exit","code":120,"reaper":true}' >&3; exit 120`);
  expect(await own.exec(["x"], { timeoutMs: 1000 })).toMatchObject({ exitCode: 120 });
});

test("exec over the output cap returns head and tail", { timeout: 8000 }, async () => {
  const c = client("echo FIRST; yes filler | head -c 100000; echo LAST; sleep 30", {
    maxOutputBytes: 1000,
    killGraceMs: 2000,
  });
  const r = await c.exec(["x"], { timeoutMs: 20000 });
  expect(r.outputCapped).toBe(true);
  expect(r.exitCode).not.toBe(0);
  expect(r.stdout.startsWith("FIRST\n")).toBe(true);
  expect(r.stdout).toContain("bytes of output omitted");
  expect(r.stderr).toContain("output exceeded 1000 bytes");
});

test("aborting exec SIGTERMs the binary and rejects exec_aborted", { timeout: 8000 }, async () => {
  const mark = join(tmp("rewire-mark-"), "term");
  const c = client(`trap 'echo t > ${mark}; exit 120' TERM; while :; do sleep 0.05; done`);
  const ac = new AbortController();
  const p = c.exec(["x"], { timeoutMs: 20000, signal: ac.signal });
  setTimeout(() => ac.abort(), 1500);
  await expect(p).rejects.toMatchObject({ code: "exec_aborted" });
  expect(existsSync(mark)).toBe(true);
  await expect(c.exec(["x"], { timeoutMs: 1000, signal: ac.signal })).rejects.toMatchObject({
    code: "exec_aborted",
  });
});
