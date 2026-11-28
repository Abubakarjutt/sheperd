import { homedir } from "node:os";
import { DEFAULT_POLICY } from "@rewire/policy";
import { expect, test } from "vitest";
import { profileFor, readDenyMatcher } from "../src/index.js";

test("implementer profile denies test globs and protected globs", () => {
  const p = profileFor("implementer", "/w", DEFAULT_POLICY, "/tmp/s");
  expect(p.writeDeny).toEqual(
    expect.arrayContaining([
      "**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
      ".github/**",
      "**/pnpm-lock.yaml",
      "**/node_modules/**",
    ]),
  );
  expect(p.write).toEqual(["**"]);
});

test("test-writer cannot write src", () => {
  const p = profileFor("test-writer", "/w", DEFAULT_POLICY, "/tmp/s");
  expect(p.write).not.toContain("**");
  expect(p.write).toEqual(DEFAULT_POLICY.testGlobs);
  expect(p.writeDeny).toEqual(DEFAULT_POLICY.protectedGlobs);
});

test("spec and review are read-only; verify stages get scratch", () => {
  for (const s of ["spec", "review"] as const) {
    const p = profileFor(s, "/w", DEFAULT_POLICY, "/tmp/s");
    expect(p.write).toEqual([]);
    expect(p.extraWrite).toEqual([]);
  }
  const v = profileFor("verify", "/w", DEFAULT_POLICY, "/tmp/s");
  expect(v).toMatchObject({ write: [], extraWrite: ["/tmp/s"], network: "deny" });
  expect(profileFor("verify-registry", "/w", DEFAULT_POLICY, "/tmp/s")).toMatchObject({
    write: [],
    extraWrite: ["/tmp/s"],
    network: "registry",
  });
});

test("~ is expanded in readDeny", () => {
  const p = profileFor("spec", "/w", DEFAULT_POLICY, "/tmp/s");
  expect(p.readDeny).toContain(`${homedir()}/.ssh/**`);
  expect(p.readDeny).toContain("**/.env*");
  expect(p.readDeny.some((g) => g.startsWith("~"))).toBe(false);
});

test("odd ~ pattern is policy_invalid; relative root rejected; dedupes", () => {
  expect(() =>
    profileFor("spec", "/w", { ...DEFAULT_POLICY, credentialDenyGlobs: ["~root/x"] }, "/s"),
  ).toThrow(expect.objectContaining({ code: "policy_invalid" }));
  expect(() => profileFor("spec", "w", DEFAULT_POLICY, "/s")).toThrow(
    expect.objectContaining({ code: "policy_invalid" }),
  );
  const p = profileFor("spec", "/w", { ...DEFAULT_POLICY, credentialDenyGlobs: ["a", "a"] }, "/s");
  expect(p.readDeny).toEqual(["a"]);
});

test("a run worktree's own repo .env files are read-denied (I3: outside the worktree)", () => {
  const p = profileFor("implementer", "/r/repo/.rewire/worktrees/run-1", DEFAULT_POLICY, "/tmp/s");
  expect(p.readDeny).toEqual(
    expect.arrayContaining(["/r/repo/.env*", "/r/repo/*/.env*", "/r/repo/*/*/.env*"]),
  );
  // Any other root gets no repo-derived entries.
  const q = profileFor("implementer", "/w", DEFAULT_POLICY, "/tmp/s");
  expect(q.readDeny.filter((g) => g.startsWith("/r/"))).toEqual([]);
});

test("chat profile equals verify (read-only root, scratch, no network)", () => {
  const chat = profileFor("chat", "/w", DEFAULT_POLICY, "/tmp/s");
  expect(chat).toEqual(profileFor("verify", "/w", DEFAULT_POLICY, "/tmp/s"));
  expect(chat).toMatchObject({ write: [], writeDeny: [], extraWrite: ["/tmp/s"], network: "deny" });
});

test("readDenyMatcher applies a profile's readDeny like the binary", () => {
  const home = homedir();
  const p = profileFor("chat", "/w", DEFAULT_POLICY, "/tmp/s");
  const denied = readDenyMatcher(p);
  expect(denied("/w/.env")).toBe("**/.env*");
  expect(denied("/w/a/b/.env.local")).toBe("**/.env*");
  expect(denied("/w/pkg/.ENV")).toBe("**/.env*"); // folded like the binary
  expect(denied("/w/certs/server.key")).toBe("**/*.key");
  expect(denied("/w/x/my-key.pem")).toBe("**/*key*.pem");
  expect(denied(`${home}/.ssh`)).toBe(`${home}/.ssh/**`); // `X/**` also denies X itself
  expect(denied(`${home}/.ssh/id_rsa`)).toBe(`${home}/.ssh/**`);
  expect(denied("/elsewhere/.env")).toBe("**/.env*"); // `**/` rules also apply absolutely
  expect(denied("/w/src/a.ts")).toBeUndefined();
  expect(denied("/w/src/key.ts")).toBeUndefined();
  expect(denied("/w/environment.ts")).toBeUndefined();
  expect(denied(`${home}/projects/x/src/a.ts`)).toBeUndefined();
});

test("readDenyMatcher covers the repo's own .env from a worktree profile", () => {
  const p = profileFor("implementer", "/r/.rewire/worktrees/abc", DEFAULT_POLICY, "/tmp/s");
  const denied = readDenyMatcher(p);
  expect(denied("/r/.env")).toBeDefined();
  expect(denied("/r/.rewire/worktrees/abc/src/a.ts")).toBeUndefined();
});

test("readDenyMatcher handles braces, classes and ? like the binary", () => {
  const denied = readDenyMatcher({
    root: "/w",
    write: [],
    writeDeny: [],
    readDeny: ["secrets/{a,b}.txt", "k[0-9].pem", "q?.txt", "/abs/**"],
    network: "deny",
    extraWrite: [],
  });
  expect(denied("/w/secrets/a.txt")).toBe("secrets/{a,b}.txt");
  expect(denied("/w/secrets/c.txt")).toBeUndefined();
  expect(denied("/w/k7.pem")).toBe("k[0-9].pem");
  expect(denied("/w/kx.pem")).toBeUndefined();
  expect(denied("/w/q1.txt")).toBe("q?.txt");
  expect(denied("/w/q/1.txt")).toBeUndefined();
  expect(denied("/w/sub/q1.txt")).toBeUndefined(); // relative globs are anchored at root
  expect(denied("/abs")).toBe("/abs/**");
  expect(denied("/abs/x/y")).toBe("/abs/**");
  expect(denied("/absent")).toBeUndefined();
});
