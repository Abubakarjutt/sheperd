import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { RewireError } from "@rewire/core";
import { type Assets, deniedPaths, Extractor, LANGUAGES } from "@rewire/index";
import type { Policy } from "@rewire/policy";
import { oneLine } from "./sanitize.js";

/** The `index` line of `rewire doctor`. */
export type IndexLine = { ok: boolean; detail: string; hint?: string };

/** The index store's file (`.rewire/index/index.json`), relative to the repo. */
export const STORE_FILE = join(".rewire", "index", "index.json");

const OLD_BINARY_HINT =
  "the rewire-sandbox binary is older than this rewire (it has no check-paths, which decides what the code index may read): reinstall shepherd-ai (npm i -g shepherd-ai@next), rebuild it with cargo build -p rewire-sandbox, or point REWIRE_SANDBOX_BIN at a current build";

/** `1.2 MB`, `340 kB`, `812 B`. */
export function formatBytes(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)} MB`;
  if (n >= 1_000) return `${Math.round(n / 1_000)} kB`;
  return `${n} B`;
}

/** `just now`, `5 min ago`, `3 h ago`, `2 d ago`. */
export function formatAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86_400)} d ago`;
}

/** The store's size and age, from its metadata only (its content is never read here). */
function storeState(repo: string, now: number): string {
  try {
    const st = lstatSync(join(repo, STORE_FILE));
    if (!st.isFile()) return "the index store is not a regular file (rewire index --rebuild)";
    return `store ${formatBytes(st.size)}, updated ${formatAge(now - st.mtimeMs)}`;
  } catch {
    return "no index yet for this repo (rewire index builds it; the code tools build it on first use)";
  }
}

/**
 * Whether the code index can work here: every grammar and the Tree-sitter runtime match their
 * pinned sha256 and load; the located sandbox binary has `check-paths` (the only authority on
 * what the index may read; an older platform binary lacks it); and the repo's store size and age.
 * Never prints file contents.
 */
export async function indexLine(
  repo: string,
  policy: Policy,
  sandboxBin: string | undefined,
  o: { assets?: Assets; now?: number } = {},
): Promise<IndexLine> {
  const langs = `${LANGUAGES.length} languages (${LANGUAGES.map((l) => l.id).join(", ")})`;
  try {
    await Extractor.create(o.assets ? { assets: o.assets } : {});
  } catch (e) {
    return {
      ok: false,
      detail: oneLine(e instanceof Error ? e.message : String(e), 300),
      ...(e instanceof RewireError && e.hint ? { hint: e.hint } : {}),
    };
  }
  if (sandboxBin === undefined) {
    return { ok: false, detail: "needs rewire-sandbox (see its line above)" };
  }
  try {
    const root = realpathSync(repo);
    await deniedPaths(root, policy, [join(root, ".rewire-doctor-probe")], sandboxBin);
  } catch (e) {
    const why = oneLine(e instanceof Error ? e.message : String(e), 200);
    return {
      ok: false,
      detail: `rewire-sandbox cannot run check-paths (${why})`,
      hint: OLD_BINARY_HINT,
    };
  }
  return {
    ok: true,
    detail: `${langs}, grammars verified, check-paths ok · ${storeState(repo, o.now ?? Date.now())}`,
  };
}
