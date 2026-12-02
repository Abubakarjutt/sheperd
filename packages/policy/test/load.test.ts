import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { DEFAULT_POLICY, loadPolicy, mergeTightenOnly } from "../src/index.js";

async function repoWith(toml?: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "rewire-policy-"));
  if (toml !== undefined) {
    await mkdir(join(dir, ".rewire"));
    await writeFile(join(dir, ".rewire", "policy.toml"), toml);
  }
  return dir;
}

test("no policy file yields defaults", async () =>
  expect(await loadPolicy(await repoWith())).toEqual(DEFAULT_POLICY));
test("loadPolicy rejects a toml that loosens", async () => {
  await expect(loadPolicy(await repoWith('gates = ["tsc"]'))).rejects.toMatchObject({
    code: "policy_loosening",
  });
});
test("valid overlay merges", async () => {
  const p = await loadPolicy(
    await repoWith(
      'maxFixRounds = 3\n[[commandRules]]\npattern = ["git", "push"]\ndecision = "forbidden"\nmatch = ["git push origin"]\n',
    ),
  );
  expect(p.maxFixRounds).toBe(3);
  expect(p.commandRules).toHaveLength(1);
});
test("unknown key is rejected", async () => {
  await expect(loadPolicy(await repoWith("maxFixRound = 3"))).rejects.toThrow();
});
test("failing self-test is rejected", async () => {
  await expect(
    loadPolicy(
      await repoWith(
        '[[commandRules]]\npattern = ["git"]\ndecision = "forbidden"\nmatch = ["ls"]\n',
      ),
    ),
  ).rejects.toMatchObject({ code: "policy_selftest_failed" });
});
test("a repo policy raising reviewerMinConfidence is policy_loosening (R39)", async () => {
  await expect(loadPolicy(await repoWith("reviewerMinConfidence = 1"))).rejects.toMatchObject({
    code: "policy_loosening",
  });
});
test("malformed TOML is policy_invalid (row 3)", async () => {
  await expect(loadPolicy(await repoWith("gates = [\n"))).rejects.toMatchObject({
    code: "policy_invalid",
  });
});
test("numeric guards: non-positive, non-integer and out-of-range values are policy_invalid (row 3)", async () => {
  for (const toml of [
    "maxFixRounds = 0",
    "maxFixRounds = 1.5",
    "noProgressRounds = -1",
    "gateTimeoutMs = 0",
    "reviewerMinConfidence = 1.5",
    "reviewerMinConfidence = -0.1",
    'maxFixRounds = "3"',
  ]) {
    await expect(loadPolicy(await repoWith(toml)), toml).rejects.toMatchObject({
      code: "policy_invalid",
    });
  }
});
test("the repo layer may raise gateTimeoutMs up to the 30-minute cap", async () => {
  expect((await loadPolicy(await repoWith("gateTimeoutMs = 1200000"))).gateTimeoutMs).toBe(
    1_200_000,
  );
  expect((await loadPolicy(await repoWith("gateTimeoutMs = 1800000"))).gateTimeoutMs).toBe(
    1_800_000,
  );
  expect((await loadPolicy(await repoWith("gateTimeoutMs = 60000"))).gateTimeoutMs).toBe(60_000);
  await expect(loadPolicy(await repoWith("gateTimeoutMs = 1800001"))).rejects.toMatchObject({
    code: "policy_loosening",
  });
});
test("the repo layer may set testGateExclude; a later layer may only drop entries", async () => {
  const p = await loadPolicy(await repoWith('testGateExclude = ["e2e/**", "tests/ai/**"]'));
  expect(p.testGateExclude).toEqual(["e2e/**", "tests/ai/**"]);
  expect(mergeTightenOnly(p, { testGateExclude: ["e2e/**"] }).testGateExclude).toEqual([
    "e2e/**",
  ]);
  expect(() => mergeTightenOnly(p, { testGateExclude: ["src/**"] })).toThrow(/testGateExclude/);
  expect(() => mergeTightenOnly(DEFAULT_POLICY, { testGateExclude: ["x/**"] })).toThrow(
    /testGateExclude/,
  );
});
test("unknown key is rejected with policy_invalid", async () => {
  await expect(loadPolicy(await repoWith("maxFixRound = 3"))).rejects.toMatchObject({
    code: "policy_invalid",
  });
});
