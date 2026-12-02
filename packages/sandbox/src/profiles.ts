import { homedir } from "node:os";
import { basename, dirname, isAbsolute } from "node:path";
import { RewireError } from "@rewire/core";
import type { Policy } from "@rewire/policy";

export type StageName =
  | "spec"
  | "test-writer"
  | "implementer"
  | "verify"
  | "chat"
  | "review"
  | "verify-registry";

/** Identical to the Rust profile JSON. */
export type CapabilityProfile = {
  root: string;
  write: string[];
  writeDeny: string[];
  readDeny: string[];
  network: "deny" | "registry";
  extraWrite: string[];
};

const dedupe = (xs: string[]): string[] => [...new Set(xs)];

/** Expand a leading `~/` (or bare `~`); any other leading `~` is invalid. */
export function expandHome(glob: string): string {
  if (glob === "~") return homedir();
  if (glob.startsWith("~/")) return homedir() + glob.slice(1);
  if (glob.startsWith("~")) {
    throw new RewireError("policy_invalid", `unsupported ~ pattern in policy glob: ${glob}`);
  }
  return glob;
}

/**
 * A run worktree lives at `<repo>/.rewire/worktrees/<id>`, so the repo's own `.env` files sit
 * outside the sandbox root, where `**\/.env*` does not reach (I3). Depth-limited like the HOME
 * globs (monorepo packages one or two levels down).
 */
function worktreeRepo(root: string): string | undefined {
  const wt = dirname(root);
  if (basename(wt) !== "worktrees" || basename(dirname(wt)) !== ".rewire") return undefined;
  return dirname(dirname(wt));
}

function repoEnvDeny(root: string): string[] {
  const repo = worktreeRepo(root);
  if (repo === undefined) return [];
  return [`${repo}/.env*`, `${repo}/*/.env*`, `${repo}/*/*/.env*`];
}

/**
 * rewire's own data in the repo's `.rewire/` (chat transcripts, run logs and events, plans,
 * caches, the code index store): nothing a model needs to read, and transcripts can quote
 * anything the user pasted. `worktrees/` (the run worktrees themselves) and `policy.toml` stay
 * readable. The repo is the worktree's repo, or the root itself (the chat's root is the repo).
 */
const REWIRE_DATA_DIRS = ["sessions", "runs", "plans", "cache", "index"];
function rewireDataDeny(root: string): string[] {
  const repo = worktreeRepo(root) ?? root;
  return REWIRE_DATA_DIRS.map((d) => `${repo}/.rewire/${d}/**`);
}

/**
 * The repo's git config (`<repo>/.git/config`, a run worktree's common config) often holds
 * credentials in remote URLs. Denied to the agent stages (spec, test-writer, implementer)
 * only: every git command reads that file and fails without it, and the gates, reviewers and
 * the chat run git in their sandboxes. In these three stages a model's own git commands fail;
 * the pipeline never runs git through their clients.
 */
const NO_GIT_CONFIG: ReadonlySet<StageName> = new Set(["spec", "test-writer", "implementer"]);
function gitConfigDeny(stage: StageName, root: string): string[] {
  const repo = worktreeRepo(root);
  if (repo === undefined || !NO_GIT_CONFIG.has(stage)) return [];
  return [`${repo}/.git/config`];
}

/**
 * The real rewire config dir when `$XDG_CONFIG_HOME` moves it away from `~/.config` (the
 * policy's `~/.config/rewire/**` covers only the default): trust stores, publish settings and
 * the user's AGENTS.md.
 */
export function xdgConfigDeny(env: NodeJS.ProcessEnv = process.env): string[] {
  const x = env.XDG_CONFIG_HOME;
  if (!x || !isAbsolute(x)) return [];
  return [`${x.endsWith("/") ? x.slice(0, -1) : x}/rewire/**`];
}

export function profileFor(
  stage: StageName,
  root: string,
  policy: Policy,
  scratch: string,
): CapabilityProfile {
  if (!isAbsolute(root)) {
    throw new RewireError("policy_invalid", `sandbox root must be absolute: ${root}`);
  }
  let write: string[] = [];
  let writeDeny: string[] = [];
  let extraWrite: string[] = [];
  switch (stage) {
    case "spec":
    case "review":
      break;
    case "verify":
    case "chat":
    case "verify-registry":
      extraWrite = [scratch];
      break;
    case "test-writer":
      write = policy.testGlobs;
      writeDeny = policy.protectedGlobs;
      break;
    case "implementer":
      write = ["**"];
      writeDeny = [...policy.testGlobs, ...policy.protectedGlobs];
      // A writable temp/cache dir for its bash (mktemp, test-runner and linter caches, npx).
      // Callers pass a scratch dir of the implementer's own, never one a gate reads.
      extraWrite = [scratch];
      break;
  }
  if (extraWrite.some((p) => !isAbsolute(p))) {
    throw new RewireError("policy_invalid", `scratch must be absolute: ${scratch}`);
  }
  return {
    root,
    write: dedupe(write),
    writeDeny: dedupe(writeDeny),
    readDeny: dedupe([
      ...policy.credentialDenyGlobs.map(expandHome),
      ...repoEnvDeny(root),
      ...rewireDataDeny(root),
      ...gitConfigDeny(stage, root),
      ...xdgConfigDeny(),
    ]),
    network: stage === "verify-registry" ? "registry" : "deny",
    extraWrite: dedupe(extraWrite),
  };
}
