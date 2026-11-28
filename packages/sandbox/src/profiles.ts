import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, sep } from "node:path";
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
function repoEnvDeny(root: string): string[] {
  const wt = dirname(root);
  if (basename(wt) !== "worktrees" || basename(dirname(wt)) !== ".rewire") return [];
  const repo = dirname(dirname(wt));
  return [`${repo}/.env*`, `${repo}/*/.env*`, `${repo}/*/*/.env*`];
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
      break;
  }
  if (extraWrite.some((p) => !isAbsolute(p))) {
    throw new RewireError("policy_invalid", `scratch must be absolute: ${scratch}`);
  }
  return {
    root,
    write: dedupe(write),
    writeDeny: dedupe(writeDeny),
    readDeny: dedupe([...policy.credentialDenyGlobs.map(expandHome), ...repoEnvDeny(root)]),
    network: stage === "verify-registry" ? "registry" : "deny",
    extraWrite: dedupe(extraWrite),
  };
}

/** Code points HFS+ ignores in names; the binary's `is_default_ignorable` list. */
const IGNORABLE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u206A-\u206F\uFEFF]/gu;

/** The binary's `fold`: drop ignorables, case-fold, strip combining marks. */
function fold(s: string): string {
  return s
    .replace(IGNORABLE, "")
    .normalize("NFD")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(IGNORABLE, "");
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A glob as a regex body, as the binary's `glob_to_regex`: `**\/` matches zero or more
 * directories, a trailing `/**` also matches the directory itself, `*` and `?` never cross `/`,
 * `{a,b}` alternates, `[..]` is a class (a negated class never matches `/`), `\\x` is literal.
 * Unsupported syntax throws, as the binary refuses such a profile.
 */
function globBody(glob: string): string {
  let out = "";
  let inBrace = false;
  let i = 0;
  while (i < glob.length) {
    const c = glob[i] as string;
    if (c === "*" && glob[i + 1] === "*") {
      const segStart = i === 0 || glob[i - 1] === "/";
      const segEnd = i + 2 === glob.length || glob[i + 2] === "/";
      if (segStart && segEnd && !inBrace) {
        if (i + 2 === glob.length) {
          if (out.endsWith("/")) out = `${out.slice(0, -1)}(?:/.*)?`;
          else out += ".*";
          i += 2;
        } else {
          out += "(?:.*/)?";
          i += 3;
        }
      } else {
        out += "[^/]*";
        i += 2;
      }
    } else if (c === "*") {
      out += "[^/]*";
      i++;
    } else if (c === "?") {
      out += "[^/]";
      i++;
    } else if (c === "[") {
      const close = glob.indexOf("]", i + 2);
      if (close < 0) throw new RewireError("policy_invalid", `unclosed [ in glob ${glob}`);
      let inner = glob.slice(i + 1, close);
      const negated = inner.startsWith("!") || inner.startsWith("^");
      if (negated) inner = inner.slice(1);
      if (inner.includes("[") || inner.includes("\\") || inner.includes("/")) {
        throw new RewireError("policy_invalid", `unsupported character class in glob ${glob}`);
      }
      const members = inner.replace(/[\]\\^]/g, "\\$&");
      out += negated ? `[^/${members}]` : `[${members}]`;
      i = close + 1;
    } else if (c === "{") {
      if (inBrace) throw new RewireError("policy_invalid", `nested braces in glob ${glob}`);
      inBrace = true;
      out += "(?:";
      i++;
    } else if (c === "," && inBrace) {
      out += "|";
      i++;
    } else if (c === "}" && inBrace) {
      inBrace = false;
      out += ")";
      i++;
    } else if (c === "\\") {
      const lit = glob[i + 1];
      if (lit === undefined) throw new RewireError("policy_invalid", `dangling escape in ${glob}`);
      out += escapeRe(lit);
      i += 2;
    } else {
      out += escapeRe(c);
      i++;
    }
  }
  if (inBrace) throw new RewireError("policy_invalid", `unclosed brace in glob ${glob}`);
  return out;
}

/** `realpath` of the longest existing prefix of `p`, with the rest appended. */
function canonicalMaybeMissing(p: string): string {
  let head = p;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(head);
      return tail.length === 0 ? real : `${real === "/" ? "" : real}/${tail.reverse().join("/")}`;
    } catch {
      const parent = dirname(head);
      if (parent === head) return p;
      tail.push(basename(head));
      head = parent;
    }
  }
}

type DenySource = { rule: string; abs: boolean; re: RegExp };

/**
 * A host-side check of a profile's `readDeny`, for code that reads repo files outside the
 * sandbox on an agent's behalf (the code index): it returns the matching rule for an absolute
 * path, or undefined. It mirrors the binary's deny matching (`Rule::deny` in profile.rs): the
 * same globs, folded spellings, `**\/` rules also matched absolutely, a glob's literal directory
 * prefix also matched canonicalized, and the path checked both as given and canonicalized.
 * Callers must still not follow symlinks out of the root; this checks names, not contents.
 */
export function readDenyMatcher(
  profile: CapabilityProfile,
): (absPath: string) => string | undefined {
  const root = profile.root;
  const roots = [...new Set([root, canonicalMaybeMissing(root)])];
  const sources: DenySource[] = [];
  const add = (rule: string, abs: boolean, glob: string) => {
    sources.push({ rule, abs, re: new RegExp(`^${globBody(fold(glob))}$`, "u") });
  };
  for (const g of profile.readDeny) {
    const abs = g.startsWith("/");
    add(g, abs, g);
    if (!abs && g.startsWith("**/")) add(g, true, g);
    const segs = g.split("/");
    let first = segs.findIndex((s) => /[*?[\]{}\\]/.test(s));
    if (first < 0) first = segs.length;
    const prefix = segs.slice(0, first).join("/");
    if (!abs && prefix === "") continue;
    const literal = abs ? prefix || "/" : `${root}/${prefix}`;
    const canon = canonicalMaybeMissing(literal);
    if (canon === literal) continue;
    const rest = segs.slice(first).join("/");
    const rel = relative(root, canon);
    const inRoot = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
    const base = (inRoot ? rel : canon).replace(/[*?[\]{}\\]/g, "\\$&");
    add(g, !inRoot, rest === "" ? base : `${base}/${rest}`);
  }
  return (absPath: string) => {
    const spellings = [...new Set([absPath, canonicalMaybeMissing(absPath)])];
    const cands: { abs: string; rel: string[] }[] = spellings.map((s) => ({
      abs: fold(s),
      rel: roots
        .map((r) => relative(r, s))
        .filter((r) => r !== "" && !r.startsWith(`..${sep}`) && r !== ".." && !isAbsolute(r))
        .map(fold),
    }));
    for (const src of sources) {
      for (const c of cands) {
        if (src.abs ? src.re.test(c.abs) : c.rel.some((r) => src.re.test(r))) return src.rule;
      }
    }
    return undefined;
  };
}
