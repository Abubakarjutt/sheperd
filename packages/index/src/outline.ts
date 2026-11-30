import type { CodeIndex } from "./index.js";
import type { LangId } from "./languages.js";
import type { Def } from "./parse.js";
import { depths, echo, MAX_PATH_CHARS, type Source } from "./rank.js";

/** `outline` lists at most this many definitions and says when it cut. */
export const MAX_OUTLINE_ENTRIES = 400;

export type OutlineEntry = {
  kind: string;
  name: string;
  /** Enclosing definition's name, as the record has it. */
  parent?: string;
  signature: string;
  start: number;
  end: number;
  /** 0 for top level; one more per enclosing definition. */
  depth: number;
  /** First line of the doc comment. */
  doc?: string;
};

export type OutlineResult =
  | {
      ok: true;
      path: string;
      lang: LangId;
      lines: number;
      entries: OutlineEntry[];
      /** Definitions in the file; more than `entries.length` when cut. */
      total: number;
      truncated: boolean;
      /** The file had syntax errors; the outline is what parsed. */
      partial: boolean;
      sources: Source[];
    }
  | {
      ok: false;
      path: string;
      reason: "not indexed" | "no outline for this language";
      /** Why a listed file has no record (over 1 MB, binary, parse timed out). */
      detail?: string;
    };

/** Entries for `defs` (source order, outer first), depth relative to the outermost. */
export function outlineEntries(defs: Def[], max = MAX_OUTLINE_ENTRIES): OutlineEntry[] {
  const ds = depths(defs);
  const out: OutlineEntry[] = [];
  for (let i = 0; i < defs.length && out.length < max; i++) {
    const d = defs[i] as Def;
    const e: OutlineEntry = {
      kind: d.kind,
      name: d.name,
      signature: d.signature,
      start: d.start,
      end: d.end,
      depth: ds[i] as number,
    };
    if (d.parent !== undefined) e.parent = d.parent;
    const doc = d.doc?.split("\n").find((l) => l.trim() !== "");
    if (doc !== undefined) e.doc = doc.trim();
    out.push(e);
  }
  return out;
}

/** Every definition in a file, nested, from its record (call after `refresh`). */
export function outline(idx: CodeIndex, path: string): OutlineResult {
  if (path.length > MAX_PATH_CHARS) {
    return { ok: false, path: echo(path), reason: "not indexed" };
  }
  const rec = idx.file(path);
  if (!rec) {
    const skip = idx.skipped().find((s) => s.path === path.replace(/^\.\//, ""));
    const r: OutlineResult = { ok: false, path: echo(path, MAX_PATH_CHARS), reason: "not indexed" };
    if (skip) r.detail = skip.reason;
    return r;
  }
  if (rec.lang === null) {
    return { ok: false, path: rec.path, reason: "no outline for this language" };
  }
  const entries = outlineEntries(rec.defs);
  return {
    ok: true,
    path: rec.path,
    lang: rec.lang,
    lines: rec.lines,
    entries,
    total: rec.defs.length,
    truncated: entries.length < rec.defs.length,
    partial: rec.partial,
    sources: [{ path: rec.path, chars: rec.chars }],
  };
}
