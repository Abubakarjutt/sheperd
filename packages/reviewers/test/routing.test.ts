import { HARD_BLOCK_CATEGORIES, SlopCategory } from "@rewire/core";
import { DEFAULT_POLICY } from "@rewire/policy";
import { FauxProvider, type ScriptEntry, text } from "@rewire/providers";
import { expect, test } from "vitest";
import {
  checkIndependence,
  type DiffSummary,
  REVIEWERS,
  runPanel,
  selectReviewers,
} from "../src/index.js";
import { hostClient, makeRepo, put } from "./helpers.js";

const model = { provider: "ollama", model: "faux" } as const;
const contract = {
  id: "c1",
  title: "t",
  criteria: [{ id: "AC-1", kind: "change" as const, statement: "does a thing" }],
  nonGoals: [],
  affectedAreas: [],
  openQuestions: [],
};

const patchOf = (added: string[]): string =>
  `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,0 +1,${added.length} @@\n${added.map((l) => `+${l}`).join("\n")}\n`;
const diffOf = (added: string[], over: Partial<DiffSummary> = {}): DiffSummary => ({
  files: [{ path: "a.ts", addedLines: added.map((_, i) => i + 1) }],
  patch: patchOf(added),
  truncated: false,
  omitted: [],
  forced: [],
  ...over,
});
const names = (d: DiffSummary) => selectReviewers(d).map((r) => r.name);

test("security, spec-compliance and correctness always selected; quality when lines are added", () => {
  const docs = diffOf(["# hello docs"]);
  expect(names(docs)).toEqual(["security", "spec-compliance", "correctness", "quality"]);
  expect(names(diffOf([], { files: [], patch: "" }))).toEqual([
    "security",
    "spec-compliance",
    "correctness",
  ]);
});

test("silent-failure selected when diff adds catch; order follows REVIEWERS", () => {
  expect(names(diffOf(["try { x() } catch (e) {}"]))).toEqual([
    "security",
    "spec-compliance",
    "correctness",
    "silent-failure",
    "quality",
  ]);
  expect(REVIEWERS.map((r) => r.name)).toEqual([
    "security",
    "spec-compliance",
    "correctness",
    "silent-failure",
    "quality",
  ]);
});

test("#6: correctness owns `broken`; #5: quality owns the soft categories, capped and non-blocking", () => {
  const by = (n: string) => REVIEWERS.find((r) => r.name === n);
  expect(by("correctness")?.categories).toEqual(["broken"]);
  const q = by("quality");
  expect(q?.categories).toEqual(["bloat", "convention_drift", "maintainability", "entropy"]);
  expect(q?.maxSeverity).toBe(1);
  expect(q?.seesRelated).toBe(true);
  for (const c of q?.categories ?? []) expect(HARD_BLOCK_CATEGORIES.has(c)).toBe(false);
  // Every category has an owner.
  const owned = new Set(REVIEWERS.flatMap((r) => r.categories));
  for (const c of SlopCategory.options) expect(owned.has(c)).toBe(true);
  // Only spec-compliance sees the frozen tests and the task.
  expect(REVIEWERS.filter((r) => r.seesTests).map((r) => r.name)).toEqual(["spec-compliance"]);
  expect(by("spec-compliance")?.categories).toContain("fake_verification");
});

test("#7: checkIndependence reports shared families and a false cross-family claim", () => {
  const claude = { provider: "anthropic", model: "claude-sonnet-4-5" };
  const gpt = { provider: "openai", model: "gpt-5" };
  const ok = checkIndependence(
    { implementer: claude, reviewer: gpt, verifier: gpt },
    "cross-family",
  );
  expect(ok).toEqual({ shared: [], falseClaim: false });
  const bad = checkIndependence(
    { implementer: claude, reviewer: gpt, verifier: claude },
    "cross-family",
  );
  expect(bad).toEqual({ shared: ["verifier"], falseClaim: true });
  expect(
    checkIndependence({ implementer: claude, reviewer: claude, verifier: claude }, "same-family"),
  ).toEqual({ shared: ["reviewer", "verifier"], falseClaim: false });
});

test.each([
  "} catch (e) {",
  "const a = b ?? 0;",
  "const a = b || 0;",
  "// TODO later",
  "// FIXME later",
  "console.error(e);",
  "console.warn(e);",
  "p.catch(() => {});",
  "await Promise.allSettled(ps);",
])("silent-failure triggers on %s", (line) => {
  expect(names(diffOf([line]))).toContain("silent-failure");
});

test("silent-failure ignores removed and context lines, and plain code", () => {
  expect(names(diffOf(["const a = 1 + 2;"]))).not.toContain("silent-failure");
  const removedOnly: DiffSummary = {
    ...diffOf(["const a = 1;"]),
    patch:
      "--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,1 @@\n-try {} catch {}\n context catch\n+const a = 1;\n",
  };
  expect(names(removedOnly)).not.toContain("silent-failure");
});

test("hunk-aware scanning: an added line starting with ++ still counts (I1)", () => {
  expect(names(diffOf(["++n; try { f() } catch {}"]))).toContain("silent-failure");
});

test("a +++ file header alone does not select silent-failure (I1)", () => {
  const d: DiffSummary = {
    ...diffOf(["const a = 1;"]),
    patch:
      "diff --git a/catch.ts b/catch.ts\n--- a/catch.ts\n+++ b/catch.ts\n@@ -1,0 +1,1 @@\n+const a = 1;\n",
  };
  expect(names(d)).not.toContain("silent-failure");
  const headerOnly: DiffSummary = { ...d, patch: "--- a/x\n+++ b/x || y ?? catch\n" };
  expect(names(headerOnly)).not.toContain("silent-failure");
});

test("a new file's header after a hunk is not treated as hunk content", () => {
  const d: DiffSummary = {
    ...diffOf(["x"]),
    patch:
      "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -0,0 +1 @@\n+x\ndiff --git a/b b/b\n--- a/b\n+++ b/b catch\n@@ -0,0 +1 @@\n+y\n",
  };
  expect(names(d)).not.toContain("silent-failure");
});

test.each([
  "except ValueError:",
  "rescue StandardError => e",
  "} finally {",
  "fetch(u).then(r => r.json())",
  "let n = x.unwrap_or(0);",
  "_ = err",
  "if err != nil {",
])("silent-failure triggers on non-JS token %s", (line) => {
  expect(names(diffOf([line]))).toContain("silent-failure");
});

test.each(["const catchment = 1;", "a?.b", "const x = c ? 1 : 2;", "exceptional()", "rescued = 1"])(
  "silent-failure negative: %s",
  (line) => {
    expect(names(diffOf([line]))).not.toContain("silent-failure");
  },
);

test("silent-failure is selected when the patch was truncated (cannot prove absence)", () => {
  expect(names(diffOf(["const a = 1;"], { truncated: true }))).toContain("silent-failure");
});

async function panelSetup(
  script: (string | ScriptEntry)[],
  over: Partial<DiffSummary> = {},
  added = ["const a = b ?? 0;"],
) {
  const root = makeRepo({ "a.ts": "x\n" });
  put(root, "a.ts", `x\n${added.join("\n")}\n`);
  const { buildDiffSummary } = await import("../src/index.js");
  const client = hostClient();
  const built = await buildDiffSummary(root, "HEAD", { client });
  const diff = { ...built, ...over };
  const provider = new FauxProvider(script.map((s) => (typeof s === "string" ? text(s) : s)));
  const run = (d: DiffSummary = diff) =>
    runPanel({
      diff: d,
      contract,
      worktree: root,
      model,
      provider,
      policy: DEFAULT_POLICY,
      emit: () => {},
      runId: "r1",
      client,
    });
  return { run, provider, diff };
}
const none = JSON.stringify({ findings: [] });
const forcedOne = {
  file: "a.ts",
  lineStart: 2,
  lineEnd: 2,
  evidence: "NUL byte in added line",
  failureScenario: "binary content hidden",
};

test("panel rejection names the failing reviewer, keeps code and cause (I2)", async () => {
  const bySystem: ScriptEntry = (req) => ({
    text: req.system?.includes("## Your focus: silent failure") ? "garbage" : none,
  });
  const { run } = await panelSetup(Array.from({ length: 12 }, () => bySystem));
  const err = await run().then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toContain('reviewer "silent-failure"');
  expect((err as { code?: string }).code).toBe("structured_output_invalid");
  expect((err as { cause?: unknown }).cause).toBeInstanceOf(Error);
});

test("dropped findings are deduped by (id, reason); reviewer omissions are unioned", async () => {
  const bad = {
    category: "security",
    severity: 2,
    file: "a.ts",
    lineStart: 2,
    lineEnd: 2,
    evidence: "const hallucinated = true;",
    failureScenario: "x then y",
    confidence: 0.9,
    suggestedFix: "f",
  };
  const twice = JSON.stringify({ findings: [bad, bad] });
  const { run, diff } = await panelSetup([twice, twice, twice, twice, twice]);
  const r = await run({ ...diff, files: [...diff.files, { path: "ghost.ts", addedLines: [1] }] });
  // 5 reviewers x 2 identical drops collapse to one (id, reason)
  expect(r.dropped).toHaveLength(1);
  expect(r.omitted.some((o) => o.startsWith("ghost.ts"))).toBe(true);
  expect(r.escalate).toBe(true);
});

test("clean panel does not escalate", async () => {
  const { run } = await panelSetup([none, none, none, none, none]);
  const r = await run();
  expect(r).toMatchObject({
    kept: [],
    dropped: [],
    omitted: [],
    truncated: false,
    escalate: false,
    escalationReasons: [],
  });
});

test("panel escalates on truncated diff, even when reviewers report nothing", async () => {
  const { run, diff } = await panelSetup([none, none, none, none, none]);
  const r = await run({ ...diff, truncated: true });
  expect(r.escalate).toBe(true);
  expect(r.truncated).toBe(true);
  expect(r.escalationReasons.join(" ")).toMatch(/truncated/);
});

test("panel escalates on omitted files from the diff", async () => {
  const { run, diff } = await panelSetup([none, none, none, none, none]);
  const r = await run({ ...diff, omitted: ["img.png (binary)"] });
  expect(r.escalate).toBe(true);
  expect(r.omitted).toContain("img.png (binary)");
  expect(r.escalationReasons.join(" ")).toMatch(/omitted/);
});

test("panel escalates on forced findings and dedupes them across reviewers", async () => {
  const { run, diff } = await panelSetup([none, none, none, none, none]);
  const r = await run({ ...diff, forced: [forcedOne] });
  expect(r.escalate).toBe(true);
  expect(r.escalationReasons.join(" ")).toMatch(/forced/);
  expect(r.kept).toHaveLength(1);
  expect(r.kept[0]?.evidence).toBe("NUL byte in added line");
});

test("forced findings are not re-filtered and not dropped for synthetic evidence", async () => {
  const { run, diff } = await panelSetup([none, none, none, none, none]);
  const r = await run({ ...diff, forced: [forcedOne] });
  expect(r.dropped).toEqual([]);
});

test("a skipped-only forced finding still escalates (no model verdict needed)", async () => {
  const { run, diff } = await panelSetup([none, none, none, none], {}, ["const a = 1 + 2;"]);
  const r = await run({ ...diff, forced: [forcedOne] });
  expect(r.escalate).toBe(true);
  expect(r.kept).toHaveLength(1);
});
