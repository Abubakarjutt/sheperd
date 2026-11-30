import type { CodeIndex, FileRecord } from "./index.js";
import { type OutlineEntry, outlineEntries } from "./outline.js";
import {
  type DefLoc,
  defLoc,
  echo,
  MAX_PATH_CHARS,
  MAX_QUERY_CHARS,
  readIndexed,
  type Source,
  View,
  type Why,
} from "./rank.js";

/** A span longer than this is not returned; its outline and line range are, instead. */
export const MAX_SPAN_LINES = 200;
/** Nor a span of more characters than this (a minified line counts as one line). */
export const MAX_SPAN_CHARS = 24_000;
/** Other matches listed after the best one. */
export const MAX_SYMBOL_MATCHES = 20;

export type SymbolMatch = DefLoc & {
  /** Why it ranks where it does, relative to the asking file. */
  why: Why;
  /** References that resolve to it (same file, or in files importing it). */
  references: number;
};

export type SymbolResult =
  | {
      ok: true;
      name: string;
      match: SymbolMatch;
      /** The span's exact text, read fresh; absent when the span is over the caps. */
      text?: string;
      /** For a capped span: the definitions inside it, depth relative to the match. */
      spanOutline?: OutlineEntry[];
      /** For a capped span: the lines to `read` for all of it. */
      readLines?: { start: number; end: number };
      /** The other definitions of the name, best first. */
      others: SymbolMatch[];
      totalMatches: number;
      sources: Source[];
    }
  | {
      ok: false;
      /** Echoed, at most 200 characters. */
      name: string;
      reason: "no definition" | "changed since indexed" | "unreadable" | "query too long";
    };

/**
 * The definition of `name` (or `Parent.name`), best match first: in `o.path`, then imported by
 * it, then by reference count. Its span is read fresh from disk through the index's safe read,
 * and only served when the file still has the content that was indexed.
 */
export async function symbol(
  idx: CodeIndex,
  name: string,
  o: { path?: string } = {},
): Promise<SymbolResult> {
  if (name.length > MAX_QUERY_CHARS)
    return { ok: false, name: echo(name), reason: "query too long" };
  const view = View.for(idx);
  const from = o.path !== undefined && o.path.length <= MAX_PATH_CHARS ? o.path : undefined;
  const ranked = view.rankDefs(name, from);
  const best = ranked[0];
  if (!best) return { ok: false, name, reason: "no definition" };
  const toMatch = (r: (typeof ranked)[number]): SymbolMatch => ({
    ...defLoc(r.at.file.path, r.at.def),
    why: r.why,
    references: r.references,
  });
  const match = toMatch(best);
  const rec: FileRecord = best.at.file;
  const others = ranked.slice(1, 1 + MAX_SYMBOL_MATCHES).map(toMatch);
  const base = {
    ok: true as const,
    name,
    match,
    others,
    totalMatches: ranked.length,
    sources: [{ path: rec.path, chars: rec.chars }],
  };
  const fresh = await readIndexed(idx, rec);
  if (!fresh.ok) return { ok: false, name, reason: fresh.reason };
  const lines = fresh.text.split("\n");
  const span = lines.slice(match.start - 1, match.end);
  const text = span.join("\n");
  if (span.length <= MAX_SPAN_LINES && text.length <= MAX_SPAN_CHARS) return { ...base, text };
  const inside = rec.defs.filter((d) => d.start >= match.start && d.end <= match.end);
  return {
    ...base,
    spanOutline: outlineEntries(inside),
    readLines: { start: match.start, end: match.end },
  };
}
