import { posix } from "node:path";
import type { ExecResult } from "@rewire/sandbox";
import type { CodeIndex, FileRecord } from "./index.js";
import type { LangId } from "./languages.js";
import type { Def } from "./parse.js";
import {
  echo,
  enclosingDef,
  MAX_QUERY_CHARS,
  readIndexed,
  type Source,
  sourcesOf,
  View,
} from "./rank.js";
import { RG_SCOPE_ARGS, rgDeniedOnly } from "./rg.js";

/** At most this many results; `total` says how many matched. */
export const MAX_SEARCH_RESULTS = 30;
/** Lines kept per text group, and characters per line. */
export const MAX_TEXT_LINES = 5;
export const MAX_TEXT_LINE_CHARS = 200;
const RG_TIMEOUT_MS = 30_000;
const RG_MAX_PER_FILE = 20;

export type Match = "exact" | "prefix" | "substring" | "fuzzy";

export type SearchHit =
  | {
      kind: "symbol";
      match: Match;
      name: string;
      defKind: string;
      parent?: string;
      path: string;
      start: number;
      end: number;
      signature: string;
    }
  | { kind: "file"; match: Exclude<Match, "fuzzy">; path: string; lang: LangId | null }
  | {
      kind: "doc";
      match: "substring";
      name: string;
      defKind: string;
      path: string;
      start: number;
      end: number;
      /** The doc comment's line that matched. */
      doc: string;
    }
  | {
      /** A ripgrep hit (in the sandbox), grouped by the symbol around it. */
      kind: "text";
      path: string;
      enclosing?: { name: string; kind: string; start: number; end: number };
      lines: { line: number; text: string }[];
    };

export type SearchResult =
  | SearchHits
  | {
      ok: false;
      /** Echoed, at most 200 characters. */
      query: string;
      reason: "query too long";
    };

export type SearchHits = {
  ok: true;
  query: string;
  hits: SearchHit[];
  total: number;
  truncated: boolean;
  /** Whether the ripgrep fallback ran. */
  textSearched: boolean;
  /** Why it could not (no ripgrep, rg failed); hits are then from the index only. */
  textError?: string;
  sources: Source[];
};

/**
 * Runs ripgrep for the text fallback: the same sandbox client and rg path the `grep` tool
 * gets (a `SandboxClient` satisfies it). Never ripgrep on the host.
 */
export type TextSearch = {
  client: { exec(argv: string[], opts: { timeoutMs: number }): Promise<ExecResult> };
  rg: string | undefined;
};

type Scored = { hit: SearchHit; tier: number; score: number; pop: number };

/** Tier order: exact name, exact file, prefix name, prefix file, substring, path, fuzzy, doc, text. */
const TIER = {
  exactName: 0,
  exactFile: 1,
  prefixName: 2,
  prefixFile: 3,
  substringName: 4,
  substringPath: 5,
  fuzzyName: 6,
  doc: 7,
  text: 8,
} as const;

/** Gap-weighted subsequence score (lower is better), or undefined when `q` is not one. */
function fuzzy(q: string, s: string): number | undefined {
  let qi = 0;
  let gaps = 0;
  let last = -1;
  for (let i = 0; i < s.length && qi < q.length; i++) {
    if (s[i] === q[qi]) {
      if (last >= 0) gaps += i - last - 1;
      last = i;
      qi++;
    }
  }
  return qi === q.length ? gaps : undefined;
}

/**
 * Ranked search over the index: symbol names (exact > prefix > substring > fuzzy), file paths
 * and doc comments. When no symbol name matches exactly or by prefix and `o.text` is given,
 * ripgrep runs in the sandbox for the literal text; its hits are kept only in indexed files and
 * grouped by the symbol around them.
 */
export async function codeSearch(
  idx: CodeIndex,
  query: string,
  o: { text?: TextSearch } = {},
): Promise<SearchResult> {
  const q = query.trim();
  if (q.length > MAX_QUERY_CHARS) return { ok: false, query: echo(q), reason: "query too long" };
  const view = View.for(idx);
  const scored: Scored[] = [];
  if (q !== "") {
    const ql = q.toLowerCase();
    const popOf = (name: string) => view.refTotal(name);
    for (const f of view.files.values()) {
      scoreFile(f, ql, scored);
      for (const d of f.defs) scoreDef(f, d, q, ql, scored, popOf);
    }
  }
  // One hit per definition: its best.
  const best = new Map<string, Scored>();
  for (const s of scored) {
    const h = s.hit;
    const key =
      h.kind === "file"
        ? `f\0${h.path}`
        : h.kind === "text"
          ? ""
          : `d\0${h.path}\0${h.start}\0${h.name}`;
    const prev = best.get(key);
    if (!prev || s.tier < prev.tier) best.set(key, s);
  }
  const ranked = [...best.values()].sort(
    (a, b) =>
      a.tier - b.tier ||
      a.score - b.score ||
      b.pop - a.pop ||
      hitPath(a.hit).localeCompare(hitPath(b.hit)) ||
      hitLine(a.hit) - hitLine(b.hit),
  );
  let textSearched = false;
  let textError: string | undefined;
  const strong = ranked.some((s) => s.tier === TIER.exactName || s.tier === TIER.prefixName);
  if (o.text && q !== "" && !strong) {
    if (o.text.rg === undefined) {
      textError = "ripgrep (rg) was not found on PATH when the tools were created";
    } else {
      textSearched = true;
      const r = await textHits(view, q, o.text);
      if (typeof r === "string") textError = r;
      else ranked.push(...(await fresh(idx, view, r, MAX_SEARCH_RESULTS - ranked.length)));
    }
  }
  const hits = ranked.slice(0, MAX_SEARCH_RESULTS).map((s) => s.hit);
  const files = hits
    .map((h) => view.files.get(hitPath(h)))
    .filter((f): f is FileRecord => f !== undefined);
  const out: SearchHits = {
    ok: true,
    query: q,
    hits,
    total: ranked.length,
    truncated: ranked.length > hits.length,
    textSearched,
    sources: sourcesOf(files),
  };
  if (textError !== undefined) out.textError = textError;
  return out;
}

/**
 * Text hits in files still holding the indexed content: rg reads the working tree, which may
 * have changed since the refresh (lines and enclosing symbols would be wrong). The hits that
 * can be shown (`slots`) are checked, each file once, through the index's safe read; the rest
 * are only counted.
 */
async function fresh(idx: CodeIndex, view: View, hits: Scored[], slots: number): Promise<Scored[]> {
  const ok = new Map<string, boolean>();
  const out: Scored[] = [];
  let kept = 0;
  for (const h of hits) {
    if (kept >= slots) {
      out.push(h);
      continue;
    }
    const path = h.hit.path;
    let good = ok.get(path);
    if (good === undefined) {
      const rec = view.files.get(path);
      good = rec !== undefined && (await readIndexed(idx, rec)).ok;
      ok.set(path, good);
    }
    if (good) {
      out.push(h);
      kept++;
    }
  }
  return out;
}

const hitPath = (h: SearchHit) => h.path;
const hitLine = (h: SearchHit) =>
  h.kind === "file" ? 0 : h.kind === "text" ? (h.lines[0]?.line ?? 0) : h.start;

function scoreFile(f: FileRecord, ql: string, out: Scored[]): void {
  const pl = f.path.toLowerCase();
  const base = posix.basename(pl);
  const stem = base.replace(/\.[^.]+$/, "");
  let tier: number | undefined;
  let match: Exclude<Match, "fuzzy"> = "substring";
  if (stem === ql || base === ql || pl === ql) {
    tier = TIER.exactFile;
    match = "exact";
  } else if (base.startsWith(ql)) {
    tier = TIER.prefixFile;
    match = "prefix";
  } else if (pl.includes(ql)) {
    tier = TIER.substringPath;
  }
  if (tier === undefined) return;
  out.push({
    hit: { kind: "file", match, path: f.path, lang: f.lang },
    tier,
    score: f.path.length,
    pop: 0,
  });
}

function scoreDef(
  f: FileRecord,
  d: Def,
  q: string,
  ql: string,
  out: Scored[],
  popOf: (name: string) => number,
): void {
  const nl = d.name.toLowerCase();
  const symbolHit = (match: Match) => {
    const hit: SearchHit = {
      kind: "symbol",
      match,
      name: d.name,
      defKind: d.kind,
      path: f.path,
      start: d.start,
      end: d.end,
      signature: d.signature,
    };
    if (d.parent !== undefined) hit.parent = d.parent;
    return hit;
  };
  if (d.name === q || nl === ql) {
    // Case-exact first within the tier.
    out.push({
      hit: symbolHit("exact"),
      tier: TIER.exactName,
      score: d.name === q ? 0 : 1,
      pop: popOf(d.name),
    });
  } else if (nl.startsWith(ql)) {
    out.push({
      hit: symbolHit("prefix"),
      tier: TIER.prefixName,
      score: d.name.length,
      pop: popOf(d.name),
    });
  } else if (nl.includes(ql)) {
    out.push({
      hit: symbolHit("substring"),
      tier: TIER.substringName,
      score: d.name.length,
      pop: popOf(d.name),
    });
  } else if (ql.length >= 3) {
    const g = fuzzy(ql, nl);
    if (g !== undefined && g <= ql.length * 2) {
      out.push({ hit: symbolHit("fuzzy"), tier: TIER.fuzzyName, score: g, pop: popOf(d.name) });
    }
  }
  if (d.doc !== undefined && ql.length >= 3) {
    const line = d.doc.split("\n").find((l) => l.toLowerCase().includes(ql));
    if (line !== undefined) {
      out.push({
        hit: {
          kind: "doc",
          match: "substring",
          name: d.name,
          defKind: d.kind,
          path: f.path,
          start: d.start,
          end: d.end,
          doc: line.trim().slice(0, MAX_TEXT_LINE_CHARS),
        },
        tier: TIER.doc,
        score: 0,
        pop: popOf(d.name),
      });
    }
  }
}

/** ripgrep for the literal text, in the sandbox; hits outside the index are dropped. */
async function textHits(view: View, q: string, t: TextSearch): Promise<Scored[] | string> {
  const argv = [
    t.rg as string,
    "--line-number",
    "--no-heading",
    "--null",
    "--color",
    "never",
    "--fixed-strings",
    "--smart-case",
    "--max-count",
    String(RG_MAX_PER_FILE),
    "--max-filesize",
    "1M",
    ...RG_SCOPE_ARGS,
    "-e",
    q,
    "--",
    ".",
  ];
  let r: ExecResult;
  try {
    r = await t.client.exec(argv, { timeoutMs: RG_TIMEOUT_MS });
  } catch (e) {
    return `text search failed: ${(e as Error).message}`;
  }
  if (r.exitCode === 1) return [];
  // Exit 2 with only refused paths (a whitelisted `.env.example` on macOS): the rest was searched.
  if (r.exitCode !== 0 && !(r.exitCode === 2 && rgDeniedOnly(r.stderr) !== undefined)) {
    return `rg failed (exit code ${r.exitCode})`;
  }
  const groups = new Map<string, Scored>();
  const order: string[] = [];
  for (const raw of r.stdout.split("\n")) {
    const nul = raw.indexOf("\0");
    if (nul < 0) continue;
    const path = raw.slice(0, nul).replace(/^\.\//, "");
    const rest = raw.slice(nul + 1);
    const colon = rest.indexOf(":");
    const line = Number(rest.slice(0, colon));
    if (colon < 0 || !Number.isInteger(line)) continue;
    // Only files the index holds: what the sandbox let rg read is never more than that.
    const f = view.files.get(path);
    if (!f) continue;
    const d = enclosingDef(f.defs, line);
    const key = `${path}\0${d ? `${d.start}\0${d.name}` : ""}`;
    let g = groups.get(key);
    if (!g) {
      const hit: SearchHit = { kind: "text", path, lines: [] };
      if (d) hit.enclosing = { name: d.name, kind: d.kind, start: d.start, end: d.end };
      g = { hit, tier: TIER.text, score: 0, pop: 0 };
      groups.set(key, g);
      order.push(key);
    }
    const lines = (g.hit as Extract<SearchHit, { kind: "text" }>).lines;
    if (lines.length < MAX_TEXT_LINES) {
      lines.push({
        line,
        text: rest
          .slice(colon + 1)
          .replace(/\r$/, "")
          .slice(0, MAX_TEXT_LINE_CHARS),
      });
    }
  }
  // rg searches in parallel: order by path, then line, so results are stable.
  return order
    .map((k) => groups.get(k) as Scored)
    .sort(
      (a, b) => hitPath(a.hit).localeCompare(hitPath(b.hit)) || hitLine(a.hit) - hitLine(b.hit),
    );
}
