import type { CodeIndex, FileRecord } from "./index.js";
import type { Def } from "./parse.js";
import {
  type DefLoc,
  defLoc,
  echo,
  enclosingDef,
  MAX_PATH_CHARS,
  MAX_QUERY_CHARS,
  type Source,
  sourcesOf,
  View,
} from "./rank.js";
import { MAX_SYMBOL_MATCHES } from "./symbol.js";

/** At most this many call sites are listed; `total` says how many there were. */
export const MAX_REFERENCES = 50;

/** How a site was tied to the definition: its own file, an import of it, or the name alone. */
export type Via = "same file" | "import" | "name";

/** Sites in one enclosing symbol (or at file top level). */
export type RefGroup = {
  path: string;
  enclosing?: { name: string; kind: string; start: number; end: number };
  lines: number[];
  via: Via;
};

export type Callee = {
  name: string;
  /** Lines in the definition where it is called. */
  lines: number[];
  /** Where it resolves (best first, at most 3); empty for an external or unknown name. */
  defs: DefLoc[];
  via: Via | "none";
};

export type ReferencesResult =
  | {
      ok: true;
      direction: "callers";
      name: string;
      /** Always true: matching is by name, with imports used to disambiguate. */
      nameBased: true;
      /** The definitions the callers were matched to, best first, at most 20 (empty: none in the repo). */
      targets: DefLoc[];
      /** All definitions matched to, before the cap. */
      totalTargets: number;
      /** Several definitions share the name and nothing picked one. */
      ambiguous: boolean;
      groups: RefGroup[];
      total: number;
      shown: number;
      truncated: boolean;
      sources: Source[];
    }
  | {
      ok: true;
      direction: "callees";
      name: string;
      nameBased: true;
      target: DefLoc;
      /** Other definitions of the name, not used; best first, at most 20. */
      others: DefLoc[];
      totalOthers: number;
      callees: Callee[];
      total: number;
      shown: number;
      truncated: boolean;
      sources: Source[];
    }
  | {
      ok: false;
      /** Echoed, at most 200 characters. */
      name: string;
      direction: "callers" | "callees";
      reason: "no definition" | "query too long";
    };

const VIA_ORDER: Record<Via, number> = { "same file": 0, import: 1, name: 2 };

/**
 * Call and construction sites of `name` (callers), or the calls made inside its definition
 * (callees). Name-based: a site matches by name; when several definitions share the name, the
 * one in `o.path`, or imported by it, is picked, and files that import the name from elsewhere
 * (or define their own) are left out.
 */
export function references(
  idx: CodeIndex,
  name: string,
  o: { path?: string; direction: "callers" | "callees" },
): ReferencesResult {
  if (name.length > MAX_QUERY_CHARS) {
    return { ok: false, name: echo(name), direction: o.direction, reason: "query too long" };
  }
  const view = View.for(idx);
  const from = o.path !== undefined && o.path.length <= MAX_PATH_CHARS ? o.path : undefined;
  const ranked = view.rankDefs(name, from);
  if (o.direction === "callees") return callees(view, name, ranked);
  const memberName = ranked[0]?.at.def.name ?? name.slice(name.lastIndexOf(".") + 1);
  const picked = from !== undefined && ranked[0] !== undefined && ranked[0].why !== "other";
  const matched = picked ? [ranked[0] as (typeof ranked)[number]] : ranked;
  const targets = matched.slice(0, MAX_SYMBOL_MATCHES);
  const ambiguous = !picked && ranked.length > 1;
  // Import checks only against the listed targets: bounded however many share the name.
  const targetPaths = new Set(targets.map((t) => t.at.file.path));

  const groups: RefGroup[] = [];
  const used: FileRecord[] = targets.map((t) => t.at.file);
  for (const f of view.files.values()) {
    if (view.refsIn(f, memberName) === 0) continue;
    const via = picked
      ? viaFor(view, f, memberName, targets[0]?.at.file.path as string)
      : viaAny(view, f, memberName, targetPaths);
    if (via === undefined) continue;
    used.push(f);
    const byEnclosing = new Map<string, RefGroup>();
    for (const r of f.refs) {
      if (r.name !== memberName) continue;
      const d = enclosingDef(f.defs, r.line);
      const key = d ? `${d.start}\0${d.name}` : "";
      let g = byEnclosing.get(key);
      if (!g) {
        g = { path: f.path, lines: [], via };
        if (d) g.enclosing = { name: d.name, kind: d.kind, start: d.start, end: d.end };
        byEnclosing.set(key, g);
      }
      g.lines.push(r.line);
    }
    groups.push(...byEnclosing.values());
  }
  groups.sort(
    (a, b) =>
      VIA_ORDER[a.via] - VIA_ORDER[b.via] ||
      a.path.localeCompare(b.path) ||
      (a.lines[0] ?? 0) - (b.lines[0] ?? 0),
  );
  const total = groups.reduce((n, g) => n + g.lines.length, 0);
  const shownGroups = capLines(groups, MAX_REFERENCES);
  const shown = shownGroups.reduce((n, g) => n + g.lines.length, 0);
  return {
    ok: true,
    direction: "callers",
    name,
    nameBased: true,
    targets: targets.map((t) => defLoc(t.at.file.path, t.at.def)),
    totalTargets: matched.length,
    ambiguous,
    groups: shownGroups,
    total,
    shown,
    truncated: shown < total,
    sources: sourcesOf(
      used.filter(
        (f) => shownGroups.some((g) => g.path === f.path) || targets.some((t) => t.at.file === f),
      ),
    ),
  };
}

/** How a site in `f` ties to the definition in `path`, or undefined when it cannot be it. */
function viaFor(view: View, f: FileRecord, name: string, path: string): Via | undefined {
  if (f.path === path) return "same file";
  if (f.defs.some((d) => d.name === name && d.kind !== "method")) return undefined;
  if (view.importsElsewhere(f, name, path)) return undefined;
  if (view.imports(f, name, path)) return "import";
  return "name";
}

function viaAny(view: View, f: FileRecord, name: string, paths: Set<string>): Via {
  // A file that defines the name holds one of its definitions, listed or not.
  if (paths.has(f.path) || f.defs.some((d) => d.name === name)) return "same file";
  for (const p of paths) if (view.imports(f, name, p)) return "import";
  return "name";
}

function capLines<T extends { lines: number[] }>(groups: T[], max: number): T[] {
  const out: T[] = [];
  let left = max;
  for (const g of groups) {
    if (left <= 0) break;
    const lines = g.lines.slice(0, left);
    left -= lines.length;
    out.push({ ...g, lines });
  }
  return out;
}

function callees(view: View, name: string, ranked: ReturnType<View["rankDefs"]>): ReferencesResult {
  const best = ranked[0];
  if (!best) return { ok: false, name, direction: "callees", reason: "no definition" };
  const f = best.at.file;
  const def: Def = best.at.def;
  const byName = new Map<string, Callee>();
  const used: FileRecord[] = [f];
  for (const r of f.refs) {
    if (r.line < def.start || r.line > def.end) continue;
    let c = byName.get(r.name);
    if (!c) {
      c = resolveCallee(view, f, r.name, used);
      byName.set(r.name, c);
    }
    c.lines.push(r.line);
  }
  const all = [...byName.values()];
  const total = all.reduce((n, c) => n + c.lines.length, 0);
  const shownCallees = capLines(all, MAX_REFERENCES);
  const shown = shownCallees.reduce((n, c) => n + c.lines.length, 0);
  return {
    ok: true,
    direction: "callees",
    name,
    nameBased: true,
    target: defLoc(f.path, def),
    others: ranked.slice(1, 1 + MAX_SYMBOL_MATCHES).map((r) => defLoc(r.at.file.path, r.at.def)),
    totalOthers: ranked.length - 1,
    callees: shownCallees,
    total,
    shown,
    truncated: shown < total,
    sources: sourcesOf(
      used.filter(
        (u) => u === f || shownCallees.some((c) => c.defs.some((d) => d.path === u.path)),
      ),
    ),
  };
}

function resolveCallee(view: View, f: FileRecord, name: string, used: FileRecord[]): Callee {
  const all = view.defsByName.get(name) ?? [];
  const local = all.filter((a) => a.file.path === f.path);
  let picked = local;
  let via: Callee["via"] = "same file";
  if (picked.length === 0) {
    picked = all.filter((a) => view.imports(f, name, a.file.path));
    via = "import";
  }
  if (picked.length === 0 && !f.imports.some((i) => i.names.includes(name))) {
    picked = all;
    via = "name";
  }
  if (picked.length === 0) via = "none";
  const defs = picked.slice(0, 3);
  for (const d of defs) used.push(d.file);
  return { name, lines: [], defs: defs.map((a) => defLoc(a.file.path, a.def)), via };
}
