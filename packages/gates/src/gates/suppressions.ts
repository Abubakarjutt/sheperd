import { readFile } from "node:fs/promises";
import { normalize } from "node:path";
import type { Gate, GateContext } from "../types.js";
import {
  baseFileList,
  changedScanFiles,
  checkRef,
  chunks,
  errMsg,
  GateExec,
  realRootOf,
  SCAN_CHUNK,
} from "./shared.js";

/**
 * Suppression directives: each switches a checker off for a line or a file, so code added with
 * one dodges the very gates that judge it. `// prettier-ignore` is formatting only and allowed.
 */
export const SUPPRESSIONS: ReadonlyArray<{ id: string; re: RegExp }> = [
  { id: "ts-nocheck", re: /@ts-nocheck\b/ },
  { id: "ts-ignore", re: /@ts-ignore\b/ },
  { id: "ts-expect-error", re: /@ts-expect-error\b/ },
  { id: "eslint-disable", re: /\beslint-disable(?:-next-line|-line)?\b/ },
  { id: "oxlint-disable", re: /\boxlint-disable(?:-next-line|-line)?\b/ },
  { id: "biome-ignore", re: /\bbiome-ignore(?:-all|-start)?\b/ },
  { id: "as-any", re: /\bas\s+any\b/ },
  { id: "as-unknown-as", re: /\bas\s+unknown\s+as\b/ },
];

const SOURCE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|astro)$/;
const MAX_LIST = 50;

export type SuppressionHit = { file: string; line: number; directive: string; text: string };

/** Added lines per file from `git diff -U0` output (new-file line numbers). */
export function addedLines(diff: string): Map<string, Array<{ line: number; text: string }>> {
  const out = new Map<string, Array<{ line: number; text: string }>>();
  let file: string | undefined;
  let next = 0;
  for (const l of diff.split("\n")) {
    if (l.startsWith("+++ ")) {
      const p = l.slice(4);
      file = p === "/dev/null" ? undefined : p.replace(/^b\//, "");
      continue;
    }
    if (l.startsWith("--- ") || l.startsWith("diff --git")) continue;
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) {
      next = Number(h[1]);
      continue;
    }
    if (file !== undefined && l.startsWith("+")) {
      const list = out.get(file) ?? [];
      list.push({ line: next, text: l.slice(1) });
      out.set(file, list);
      next++;
    }
  }
  return out;
}

export function findSuppressions(
  file: string,
  lines: ReadonlyArray<{ line: number; text: string }>,
): SuppressionHit[] {
  const hits: SuppressionHit[] = [];
  for (const { line, text } of lines) {
    for (const s of SUPPRESSIONS) {
      if (s.re.test(text)) {
        hits.push({ file, line, directive: s.id, text: text.trim().slice(0, 200) });
      }
    }
  }
  return hits;
}

async function scan(ctx: GateContext, g: GateExec): Promise<SuppressionHit[]> {
  checkRef(ctx.baseRef);
  const frozen = new Set((ctx.manifest?.files ?? []).map((f) => normalize(f.path)));
  const files = (await changedScanFiles(ctx, g)).filter((f) => SOURCE_RE.test(f) && !frozen.has(f));
  if (files.length === 0) return [];
  const added = await addedLinesOf(ctx, g, files);
  const hits: SuppressionHit[] = [];
  for (const [f, l] of [...added].sort(([a], [b]) => (a < b ? -1 : 1))) {
    hits.push(...findSuppressions(f, l));
  }
  return hits;
}

/**
 * The lines of `files` (worktree-relative, existing) that are new since baseRef: the `+` lines
 * of a diff for files tracked at baseRef, every line of a file that is not.
 */
export async function addedLinesOf(
  ctx: GateContext,
  g: GateExec,
  files: readonly string[],
): Promise<Map<string, Array<{ line: number; text: string }>>> {
  const base = new Set(await baseFileList(ctx, g));
  const added = new Map<string, Array<{ line: number; text: string }>>();
  for (const chunk of chunks(
    files.filter((f) => base.has(f)),
    SCAN_CHUNK,
  )) {
    const diff = await g.git([
      "diff",
      "-U0",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      ctx.baseRef,
      "--",
      ...chunk.map((f) => `:(literal)${f}`),
    ]);
    for (const [f, l] of addedLines(diff)) added.set(f, l);
  }
  const root = await realRootOf(ctx);
  for (const f of files.filter((x) => !base.has(x))) {
    const text = await readFile(`${root}/${f}`, "utf8").catch(() => "");
    added.set(
      f,
      text.split("\n").map((t, i) => ({ line: i + 1, text: t })),
    );
  }
  return added;
}

/**
 * Fails when a line added since baseRef (or a new file) holds a suppression directive:
 * `@ts-nocheck`, `@ts-ignore`, `@ts-expect-error`, `eslint-disable*`, `oxlint-disable*`,
 * `biome-ignore*`, `as any`, `as unknown as`. Pre-existing directives are not judged; the run's
 * frozen tests are left out (they were reviewed before the freeze and cannot change).
 */
export const suppressionsGate: Gate = {
  name: "suppressions",
  category: "fake_verification",
  async run(ctx) {
    const g = new GateExec(ctx);
    let hits: SuppressionHit[];
    try {
      hits = await scan(ctx, g);
    } catch (e) {
      return {
        status: "error",
        summary: `cannot diff against ${ctx.baseRef}: ${errMsg(e)}`,
        details: null,
      };
    }
    if (hits.length === 0) {
      return { status: "pass", summary: "no suppression directives added", details: null };
    }
    const shown = hits
      .slice(0, 3)
      .map((h) => `${h.file}:${h.line} ${h.directive}`)
      .join("; ");
    return {
      status: "fail",
      summary: `${hits.length} suppression directive(s) added: ${shown}${hits.length > 3 ? "; …" : ""} — fix the underlying problem instead`,
      details: { suppressions: hits.slice(0, MAX_LIST), count: hits.length },
    };
  },
};
