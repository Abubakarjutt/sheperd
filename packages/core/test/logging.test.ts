import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import {
  addLogContext,
  ensureRewireDir,
  LOG_RETENTION_DAYS,
  logEvent,
  REWIRE_GITIGNORE,
  startLogging,
  stopLogging,
  timed,
  trackedRewireFiles,
  trackedRewireWarning,
  withLogContext,
} from "../src/index.js";

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "rewire-log-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  stopLogging();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const lines = (dir: string): Array<Record<string, unknown>> =>
  readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n"))
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l));

test("nothing is logged before startLogging, or with REWIRE_LOG=off", () => {
  logEvent("x");
  const dir = tmp();
  expect(startLogging({ dir, env: { REWIRE_LOG: "off" } })).toBe(false);
  logEvent("x");
  expect(readdirSync(dir)).toEqual([]);
});

test("a line carries the base fields, the async context, and redacted, capped fields", async () => {
  const dir = tmp();
  expect(startLogging({ dir, base: { version: "v1" }, env: {} })).toBe(true);
  await withLogContext({ runId: "r1" }, async () => {
    addLogContext({ stage: "spec" });
    await Promise.resolve();
    logEvent("model_call", {
      key: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789",
      long: "x".repeat(5000),
      error: Object.assign(new Error("boom"), { code: "ollama_timeout" }),
    });
  });
  logEvent("outside");
  const [a, b] = lines(dir);
  expect(a).toMatchObject({ kind: "model_call", version: "v1", runId: "r1", stage: "spec" });
  expect(JSON.stringify(a)).not.toContain("abcdefghijklmnop");
  expect(String(a?.long).length).toBeLessThan(2100);
  expect(a?.error).toEqual({ error: "boom", code: "ollama_timeout" });
  expect(b).not.toHaveProperty("runId");
});

test("timed logs how long a call took and whether it threw, and passes the result through", async () => {
  const dir = tmp();
  startLogging({ dir, env: {} });
  expect(
    await timed(
      "op",
      { a: 1 },
      async () => 42,
      (v) => ({ v }),
    ),
  ).toBe(42);
  await expect(timed("op", {}, async () => Promise.reject(new Error("no")))).rejects.toThrow("no");
  const [ok, bad] = lines(dir);
  expect(ok).toMatchObject({ kind: "op", a: 1, ok: true, v: 42 });
  expect(typeof ok?.ms).toBe("number");
  expect(bad).toMatchObject({ kind: "op", ok: false, error: { error: "no" } });
});

test("day files older than the retention are removed when logging starts", () => {
  const dir = tmp();
  const old = join(dir, "2020-01-01.jsonl");
  writeFileSync(old, "{}\n");
  const t = (Date.now() - (LOG_RETENTION_DAYS + 1) * 86_400_000) / 1000;
  utimesSync(old, t, t);
  writeFileSync(join(dir, "notes.txt"), "kept");
  startLogging({ dir, env: {} });
  expect(readdirSync(dir).sort()).toEqual(["notes.txt"]);
});

test(".rewire gets its own .gitignore, so git add -A never commits a transcript", async () => {
  const repo = tmp();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-q");
  const dir = await ensureRewireDir(repo);
  expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe(REWIRE_GITIGNORE);
  writeFileSync(join(dir, "session.jsonl"), "secret talk\n");
  git("add", "-A");
  expect(git("status", "--porcelain")).toBe("");
  // A user's own file is never replaced.
  writeFileSync(join(dir, ".gitignore"), "mine\n");
  await ensureRewireDir(repo);
  expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("mine\n");
});

test("files already tracked under .rewire are found and named in the warning", async () => {
  const repo = tmp();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-q");
  expect(await trackedRewireFiles(repo)).toEqual([]);
  execFileSync("mkdir", ["-p", join(repo, ".rewire", "sessions")]);
  writeFileSync(join(repo, ".rewire", "sessions", "a.jsonl"), "x\n");
  git("add", "-f", ".rewire");
  const tracked = await trackedRewireFiles(repo);
  expect(tracked).toEqual([".rewire/sessions/a.jsonl"]);
  expect(trackedRewireWarning(tracked)).toMatch(/git rm -r --cached \.rewire/);
  expect(trackedRewireWarning([])).toBeUndefined();
});
