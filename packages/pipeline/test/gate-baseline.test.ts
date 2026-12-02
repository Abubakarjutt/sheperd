import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Gate, GateContext } from "@rewire/gates";
import type { TsPack } from "@rewire/pack-typescript";
import { DEFAULT_POLICY } from "@rewire/policy";
import type { SandboxClient } from "@rewire/sandbox";
import { afterAll, expect, test } from "vitest";
import { gateBaselines } from "../src/gate-baseline.js";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
  });

function repo(): { root: string; head: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rewire-baseline-")));
  dirs.push(root);
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "marker.txt"), "base\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  return { root, head: git(root, "rev-parse", "HEAD").trim() };
}

const pack = { testRunner: "vitest", packageManager: "pnpm" } as unknown as TsPack;
const client = { dispose() {} } as unknown as SandboxClient;

test("baselines run in a checkout of the base commit, are cached per commit and reused", async () => {
  const { root, head } = repo();
  const seen: string[] = [];
  const gate: Gate = {
    name: "probe",
    category: "broken",
    async run() {
      return { status: "pass", summary: "", details: null };
    },
    async baseline(ctx: GateContext) {
      seen.push(ctx.worktree);
      expect(existsSync(join(ctx.worktree, "marker.txt"))).toBe(true);
      expect(ctx.baseRef).toBe(head);
      return { keys: ["a|b|c"], failed: true };
    },
  };
  const plain: Gate = { ...gate, name: "plain", baseline: undefined };
  const o = {
    repo: root,
    runId: "r1",
    head,
    policy: DEFAULT_POLICY,
    pack,
    gates: [gate, plain],
    build: () => client,
  };
  expect(await gateBaselines(o)).toEqual({ probe: { keys: ["a|b|c"], failed: true } });
  expect(seen).toHaveLength(1);
  // The checkout is removed again; the cache holds the result.
  expect(existsSync(seen[0] as string)).toBe(false);
  expect(existsSync(join(root, ".rewire", "cache", "baselines", head, "probe.json"))).toBe(true);
  expect(await gateBaselines({ ...o, runId: "r2" })).toEqual({
    probe: { keys: ["a|b|c"], failed: true },
  });
  expect(seen).toHaveLength(1);
  // A policy change that alters what runs invalidates the entry.
  await gateBaselines({
    ...o,
    runId: "r3",
    policy: { ...DEFAULT_POLICY, testGateExclude: ["e2e/**"] },
  });
  expect(seen).toHaveLength(2);
});

test("a gate whose baseline throws or gives none has no entry", async () => {
  const { root, head } = repo();
  const notes: string[] = [];
  const bad: Gate = {
    name: "bad",
    category: "broken",
    async run() {
      return { status: "pass", summary: "", details: null };
    },
    async baseline() {
      throw new Error("boom");
    },
  };
  const none: Gate = { ...bad, name: "none", baseline: async () => undefined };
  const r = await gateBaselines({
    repo: root,
    runId: "r1",
    head,
    policy: DEFAULT_POLICY,
    pack,
    gates: [bad, none],
    build: () => client,
    onNote: (n) => notes.push(n),
  });
  expect(r).toEqual({});
  expect(notes.join("\n")).toContain("boom");
});
