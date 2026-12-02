import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { extname, isAbsolute, join, matchesGlob, relative, resolve } from "node:path";
import type { GateContext } from "../types.js";
import { baseText, checkRef, type GateExec, splitZ } from "./shared.js";

/**
 * The harness runner config. The tests gate and the red check never run the project's test
 * command as-is: they write their own config that (for vitest) imports the project's default
 * config (`vitest.config.*`, else `vite.config.*`) or (for jest) takes the project's transform
 * settings, and overrides only what decides what runs and how it is judged: the exact file list,
 * the reporters (from the CLI), snapshot updates, coverage/typecheck/watch off, and the
 * assertion rule. Everything else (plugins, aliases, environment, globals, setup files, pool,
 * timeouts) comes from the project, so the project's own tests run as they do for its users.
 *
 * Trust: the project config files are protected and drift-checked; the harness loads one only
 * when it is tracked at baseRef and unchanged in the worktree. A setup or global-setup file that
 * differs from baseRef (the implementer wrote it) makes the run fail closed. Tests of the
 * project that existed at baseRef are scoped by the project's own include/exclude (plus the
 * policy's `testGateExclude`); frozen tests always run.
 */

export const VITEST_CONFIGS = [
  "vitest.config.ts",
  "vitest.config.mts",
  "vitest.config.cts",
  "vitest.config.js",
  "vitest.config.mjs",
  "vitest.config.cjs",
  "vite.config.ts",
  "vite.config.mts",
  "vite.config.cts",
  "vite.config.js",
  "vite.config.mjs",
  "vite.config.cjs",
];
export const JEST_CONFIGS = [
  "jest.config.js",
  "jest.config.cjs",
  "jest.config.mjs",
  "jest.config.ts",
  "jest.config.mts",
  "jest.config.cts",
  "jest.config.json",
];

/** The installed vitest's version, read from the package the worktree resolves. */
export function vitestVersion(root: string): { major: number; minor: number } | undefined {
  try {
    const req = createRequire(join(root, "package.json"));
    const pj = req.resolve("vitest/package.json");
    const v = (JSON.parse(readFileSync(pj, "utf8")) as { version?: unknown }).version;
    const m = typeof v === "string" ? /^(\d+)\.(\d+)/.exec(v) : null;
    return m ? { major: Number(m[1]), minor: Number(m[2]) } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The snapshot update mode for the harness config: never write snapshots. vitest >= 5 takes
 * `"none"`; older majors take a boolean only (the CLI's `--update=none` is read as a file filter
 * there) and get `false`, with `CI=1` in the environment so new snapshots are not written either.
 */
export const vitestUpdateMode = (v: { major: number } | undefined): false | "none" =>
  v !== undefined && v.major >= 5 ? "none" : false;

/** vitest has `expect.requireAssertions` from 3.2 on. */
export const vitestHasRequireAssertions = (v: { major: number; minor: number } | undefined) =>
  v === undefined || v.major > 3 || (v.major === 3 && v.minor >= 2);

/** Files that differ from baseRef (modified, added, deleted, staged or untracked). */
export async function changedPaths(ctx: GateContext, g: GateExec): Promise<string[]> {
  checkRef(ctx.baseRef);
  const diff = await g.git(["diff", "--name-only", "-z", "--no-renames", ctx.baseRef, "--"]);
  // Gitignored files count too (ignoring a setup file cannot hide a change to it).
  const others = await g.git(["ls-files", "--others", "-z"]);
  return [...new Set([...splitZ(diff), ...splitZ(others)])].sort();
}

/** Strip JSONC comments and trailing commas (tsconfig.json is JSONC). */
export function parseJsonc(text: string): unknown {
  let out = "";
  let i = 0;
  let inStr = false;
  while (i < text.length) {
    const c = text[i] as string;
    const n = text[i + 1];
    if (inStr) {
      out += c;
      if (c === "\\") {
        out += n ?? "";
        i += 2;
        continue;
      }
      if (c === '"') inStr = false;
      i++;
    } else if (c === '"') {
      inStr = true;
      out += c;
      i++;
    } else if (c === "/" && n === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
    } else {
      out += c;
      i++;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

export type AliasEntry = { find: string; replacement: string };

/**
 * Module aliases from the base tsconfig.json's `compilerOptions.paths` (first target of each,
 * relative to `baseUrl` or the config's directory): `@/*` -> `<root>/*` as a regex alias.
 */
export function tsconfigAliases(text: string, root: string): AliasEntry[] {
  let cfg: { compilerOptions?: { paths?: unknown; baseUrl?: unknown } };
  try {
    cfg = parseJsonc(text) as typeof cfg;
  } catch {
    return [];
  }
  const paths = cfg?.compilerOptions?.paths;
  if (typeof paths !== "object" || paths === null) return [];
  const baseUrl = cfg.compilerOptions?.baseUrl;
  const base = resolve(root, typeof baseUrl === "string" ? baseUrl : ".");
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const out: AliasEntry[] = [];
  for (const [key, targets] of Object.entries(paths as Record<string, unknown>)) {
    const target = Array.isArray(targets) ? targets[0] : undefined;
    if (typeof target !== "string") continue;
    const star = key.indexOf("*");
    if (star >= 0) {
      if (key.indexOf("*", star + 1) >= 0 || !target.includes("*")) continue;
      const [tPre, tPost] = [
        target.slice(0, target.indexOf("*")),
        target.slice(target.indexOf("*") + 1),
      ];
      out.push({
        find: `^${esc(key.slice(0, star))}(.*)${esc(key.slice(star + 1))}$`,
        replacement: `${resolve(base, tPre || ".")}${tPre.endsWith("/") || tPre === "" ? "/" : ""}$1${tPost}`,
      });
    } else {
      out.push({ find: `^${esc(key)}$`, replacement: resolve(base, target) });
    }
  }
  return out;
}

/** The project's default vitest config at baseRef, if it is unchanged in the worktree. */
export function projectConfigFile(
  candidates: readonly string[],
  baseList: readonly string[],
  changed: readonly string[],
): { file?: string; changed?: string } {
  const file = candidates.find((c) => baseList.includes(c));
  if (file === undefined) return {};
  if (changed.includes(file)) return { changed: file };
  return { file };
}

/** Aliases from the base tsconfig.json (empty when there is none or it is not JSON). */
export async function baseAliases(
  ctx: GateContext,
  g: GateExec,
  baseList: readonly string[],
  root: string,
): Promise<AliasEntry[]> {
  if (!baseList.includes("tsconfig.json")) return [];
  try {
    return tsconfigAliases(await baseText(ctx, g, "tsconfig.json"), root);
  } catch {
    return [];
  }
}

export type HarnessParams = {
  root: string;
  /** Absolute paths or escaped globs that always run (frozen tests, the probe). */
  always: string[];
  /** Worktree-relative base tests, kept only when the project's own include/exclude select them. */
  scoped: string[];
  /** Worktree-relative paths that differ from baseRef: setup files among them fail the run. */
  changed: string[];
  aliases: AliasEntry[];
  requireAssertions: boolean;
  cacheDir: string;
  /** Where the harness writes which scoped files it selected (diagnostics only). */
  scopeOut: string;
};

const HELPERS = `
import { matchesGlob, relative, resolve, isAbsolute, extname } from "node:path";
import { writeFileSync } from "node:fs";
const RUNNABLE = /\\.(?:test|spec)\\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const esc = (p) => p.replace(/[\\\\*?[\\]{}()!+@]/g, "\\\\$&");
const noExt = (p) => p.slice(0, p.length - extname(p).length);
const list = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
function checkSetup(P, key, value, rootDir) {
  for (const s of list(value)) {
    if (typeof s !== "string") throw new Error("rewire harness: " + key + " has a non-path entry");
    const at = s.replace(/^<rootDir>/, rootDir);
    if (!at.startsWith(".") && !isAbsolute(at) && !s.startsWith("<rootDir>")) continue; // a package
    const rel = relative(P.root, resolve(P.root, at));
    if (P.changed.some((c) => c === rel || noExt(c) === rel || noExt(c) === noExt(rel))) {
      throw new Error("rewire harness: " + key + " file " + rel + " differs from the base commit");
    }
  }
}
`;

/**
 * The vitest harness config (an ES module vitest bundles and loads). `projectConfig` is imported
 * statically so vite bundles it (TypeScript, `__dirname` and relative imports as in a normal
 * run). It may export an object, a promise or a function of the config env.
 */
export function vitestHarnessSource(
  p: HarnessParams & { projectConfig?: string; update: false | "none" },
): string {
  const imp = p.projectConfig
    ? `import * as projectModule from ${JSON.stringify(p.projectConfig)};\n`
    : "const projectModule = {};\n";
  return `${imp}${HELPERS}
const P = ${JSON.stringify(p)};
export default async (env) => {
  let user = projectModule.default ?? {};
  if (typeof user === "function") user = await user(env);
  user = (await user) ?? {};
  const t = { ...(user.test ?? {}) };
  const inc = Array.isArray(t.include) && t.include.length > 0 ? t.include : undefined;
  const exc = list(t.exclude);
  const dir = typeof t.dir === "string" ? relative(P.root, resolve(P.root, t.dir)) : "";
  const rels = (f) => (dir ? [f, relative(dir, f)] : [f]);
  const scoped = P.scoped.filter((f) => {
    const picked = inc ? rels(f).some((r) => inc.some((g) => matchesGlob(r, g))) : RUNNABLE.test(f);
    return picked && !rels(f).some((r) => exc.some((g) => typeof g === "string" && matchesGlob(r, g)));
  });
  try { writeFileSync(P.scopeOut, JSON.stringify({ selected: scoped, hasInclude: inc !== undefined })); } catch {}
  checkSetup(P, "setupFiles", t.setupFiles, P.root);
  checkSetup(P, "globalSetup", t.globalSetup, P.root);
  for (const k of ["projects", "workspace", "reporters", "outputFile", "testNamePattern", "dir", "root", "shard", "related", "benchmark", "includeSource", "changed"]) delete t[k];
  t.include = [...P.always, ...scoped.map(esc)];
  t.exclude = [];
  t.watch = false;
  t.passWithNoTests = false;
  t.bail = 0;
  t.update = P.update;
  t.ui = false;
  t.open = false;
  t.api = false;
  t.coverage = { ...(t.coverage ?? {}), enabled: false };
  t.typecheck = { ...(t.typecheck ?? {}), enabled: false };
  if (P.requireAssertions) t.expect = { ...(t.expect ?? {}), requireAssertions: true };
  const own = user.resolve?.alias;
  const alias = Array.isArray(own) ? [...own] : Object.entries(own ?? {}).map(([find, replacement]) => ({ find, replacement }));
  for (const a of P.aliases) alias.push({ find: new RegExp(a.find), replacement: a.replacement });
  const out = { ...user, cacheDir: P.cacheDir, resolve: { ...(user.resolve ?? {}), alias }, test: t };
  delete out.root;
  return out;
};
`;
}

/** Project jest config keys the harness keeps (how files are transformed and run, not which). */
const JEST_KEEP = [
  "preset",
  "transform",
  "transformIgnorePatterns",
  "testEnvironment",
  "testEnvironmentOptions",
  "moduleNameMapper",
  "moduleFileExtensions",
  "moduleDirectories",
  "modulePaths",
  "setupFiles",
  "setupFilesAfterEnv",
  "globals",
  "extensionsToTreatAsEsm",
  "snapshotSerializers",
  "testTimeout",
  "fakeTimers",
  "injectGlobals",
  "resolver",
];

export type JestParams = HarnessParams & {
  roots: string[];
  harnessSetup: string[];
  keep: string[];
};

/**
 * The jest config the harness runs, as plain JavaScript source (one definition): evaluated on the
 * host for a JSON config, and inlined into the generated ES module when a jest.config file must
 * be imported inside the runner. It keeps the project's transform/environment/module settings
 * (`P.keep` keys only), applies its testMatch/testRegex/testPathIgnorePatterns/roots to the base
 * tests, always runs the frozen tests, and owns roots, cache and setup. A setup file that differs
 * from baseRef throws. `h` carries node:path's matchesGlob/resolve/relative/isAbsolute/extname
 * and node:fs's writeFileSync.
 */
const JEST_BUILDER = `function buildJestConfig(P, input, h) {
  const RUNNABLE = /\\.(?:test|spec)\\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
  const esc = (p) => p.replace(/[\\\\*?[\\]{}()!+@]/g, "\\\\$&");
  const list = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
  const noExt = (p) => p.slice(0, p.length - h.extname(p).length);
  const user = typeof input === "object" && input !== null ? input : {};
  const rootDir = P.root;
  const checkSetup = (key, value) => {
    for (const s of list(value)) {
      if (typeof s !== "string") throw new Error("rewire harness: " + key + " has a non-path entry");
      const at = s.replace(/^<rootDir>/, rootDir);
      if (!at.startsWith(".") && !h.isAbsolute(at) && !s.startsWith("<rootDir>")) continue;
      const rel = h.relative(P.root, h.resolve(P.root, at));
      if (P.changed.some((c) => c === rel || noExt(c) === rel || noExt(c) === noExt(rel))) {
        throw new Error("rewire harness: " + key + " file " + rel + " differs from the base commit");
      }
    }
  };
  const sub = (s) => (typeof s === "string" ? s.split("<rootDir>").join(rootDir) : s);
  const match = list(user.testMatch).map(sub);
  const regex = list(user.testRegex).map((r) => new RegExp(String(r)));
  const ignore = list(user.testPathIgnorePatterns).map((r) => new RegExp(String(sub(r))));
  const roots = list(user.roots).map((r) => h.resolve(rootDir, String(sub(r))));
  const hasInclude = match.length > 0 || regex.length > 0;
  const scoped = P.scoped.filter((f) => {
    const abs = h.resolve(rootDir, f);
    if (roots.length > 0 && !roots.some((r) => abs === r || abs.startsWith(r + "/"))) return false;
    if (ignore.some((r) => r.test(abs))) return false;
    if (match.length > 0) return match.some((g) => h.matchesGlob(abs, g) || h.matchesGlob(f, g));
    if (regex.length > 0) return regex.some((r) => r.test(abs));
    return RUNNABLE.test(f);
  });
  try { h.writeFileSync(P.scopeOut, JSON.stringify({ selected: scoped, hasInclude })); } catch {}
  const kept = {};
  for (const k of P.keep) if (user[k] !== undefined) kept[k] = user[k];
  checkSetup("setupFiles", kept.setupFiles);
  checkSetup("setupFilesAfterEnv", kept.setupFilesAfterEnv);
  const mapper = { ...(kept.moduleNameMapper ?? {}) };
  for (const a of P.aliases) if (!(a.find in mapper)) mapper[a.find] = a.replacement;
  const setup = [...list(kept.setupFilesAfterEnv), ...P.harnessSetup];
  const dirOf = (f) => (f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : ".");
  return {
    testEnvironment: "node",
    ...kept,
    ...(Object.keys(mapper).length > 0 ? { moduleNameMapper: mapper } : {}),
    ...(setup.length > 0 ? { setupFilesAfterEnv: setup } : {}),
    rootDir,
    testMatch: [...P.always, ...scoped.map((f) => "<rootDir>/" + esc(f))],
    roots: [...new Set([...P.roots, ...scoped.map((f) => "<rootDir>/" + dirOf(f))])],
    cacheDirectory: P.cacheDir,
  };
}`;

type Builder = (p: JestParams, input: unknown, h: unknown) => Record<string, unknown>;
// Our own constant source, evaluated once (never anything from the project).
const builder = new Function(`return ${JEST_BUILDER}`)() as Builder;

/** The jest config for `P` and the project's config object (see JEST_BUILDER). */
export function buildJestConfig(P: JestParams, input: unknown): Record<string, unknown> {
  return builder(P, input, { matchesGlob, resolve, relative, isAbsolute, extname, writeFileSync });
}

/**
 * A jest.config file (js/ts/mjs/cjs/json) must be loaded inside the runner: this ES module
 * imports it and applies the same builder.
 */
export function jestHarnessSource(p: JestParams & { projectConfig: string }): string {
  return `import { pathToFileURL } from "node:url";
import { matchesGlob, relative, resolve, isAbsolute, extname } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
${JEST_BUILDER}
const P = ${JSON.stringify(p)};
export default async () => {
  let user;
  if (P.projectConfig.endsWith(".json")) user = JSON.parse(readFileSync(P.projectConfig, "utf8"));
  else {
    const m = await import(pathToFileURL(P.projectConfig).href);
    user = m.default ?? m;
  }
  if (typeof user === "function") user = await user();
  return buildJestConfig(P, (await user) ?? {}, { matchesGlob, resolve, relative, isAbsolute, extname, writeFileSync });
};
`;
}
export { JEST_KEEP };
