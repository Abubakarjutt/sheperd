import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { posix } from "node:path";
import { readRepoFile } from "./files.js";
import type { CodeIndex, Estimator, FileRecord } from "./index.js";
import type { Def, Import } from "./parse.js";

/** A query, name or symbol longer than this is refused ("query too long"), never searched. */
export const MAX_QUERY_CHARS = 200;
/** A path argument longer than this is not indexed, by definition. */
export const MAX_PATH_CHARS = 1_024;

/** A caller's string as echoed in a result: never longer than `max`. */
export function echo(s: string, max = MAX_QUERY_CHARS): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

/** A file a result answered from, with its size, so a caller can say what a full read costs. */
export type Source = { path: string; chars: number };

/** Where a definition is. Lines are 1-based and inclusive. */
export type DefLoc = {
  path: string;
  kind: string;
  name: string;
  parent?: string;
  signature: string;
  start: number;
  end: number;
};

/** Why a definition was preferred: it is in the asking file, that file imports it, or neither. */
export type Why = "same file" | "imported" | "other";

/** Tokens a text of `chars` characters costs (chars / 4 times the estimator's ratio). */
export function estimateTokens(chars: number, estimator?: Estimator): number {
  return Math.ceil((chars / 4) * (estimator?.ratio ?? 1));
}

export function defLoc(path: string, d: Def): DefLoc {
  const out: DefLoc = {
    path,
    kind: d.kind,
    name: d.name,
    signature: d.signature,
    start: d.start,
    end: d.end,
  };
  if (d.parent !== undefined) out.parent = d.parent;
  return out;
}

export function sourcesOf(files: Iterable<FileRecord>): Source[] {
  const seen = new Map<string, Source>();
  for (const f of files) if (!seen.has(f.path)) seen.set(f.path, { path: f.path, chars: f.chars });
  return [...seen.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** The innermost definition whose span holds `line` (later in source order = inner). */
export function enclosingDef(defs: Def[], line: number): Def | undefined {
  let best: Def | undefined;
  for (const d of defs) {
    if (d.start <= line && line <= d.end && (!best || d.start >= best.start)) best = d;
  }
  return best;
}

/** Nesting depth of each def (defs come outer before inner, in source order). */
export function depths(defs: Def[]): number[] {
  const stack: Def[] = [];
  return defs.map((d) => {
    while (stack.length > 0) {
      const top = stack[stack.length - 1] as Def;
      if (d.start >= top.start && d.end <= top.end) break;
      stack.pop();
    }
    stack.push(d);
    return stack.length - 1;
  });
}

const JS_EXT = /\.(?:[cm]?[jt]sx?|d\.ts)$/;
const stripExt = (p: string) => p.replace(/\.[^./]+$/, "");

/** Where an import points: exact files, files directly in a directory, or a package's tree. */
type Target = { files: Set<string>; dirs: Set<string>; trees: string[] };
const NOWHERE: Target = { files: new Set(), dirs: new Set(), trees: [] };

type DefAt = { file: FileRecord; def: Def };

const CACHE = new WeakMap<CodeIndex, { generation: number; view: View }>();

/**
 * Derived lookups over one snapshot of the index: definitions by name, import resolution
 * (name-based, best effort: relative paths exactly, packages and module paths by suffix) and
 * reference counts that follow imports. Built per query; nothing is cached across refreshes.
 */
export class View {
  readonly files = new Map<string, FileRecord>();
  readonly defsByName = new Map<string, DefAt[]>();
  private readonly byStem = new Map<string, string[]>();
  private readonly dirFiles = new Map<string, string[]>();
  private readonly pkgDirs = new Map<string, string[]>();
  private readonly pkgRoots = new Set<string>();
  private readonly targetMemo = new Map<string, Target>();
  private readonly refCounts = new Map<string, Map<string, number>>();
  private usageMemo: Usage | undefined;

  private refTotalMemo: Map<string, number> | undefined;
  private readonly memo = new Map<string, unknown>();

  /**
   * The view for the index as it is now: reused while `idx.generation` is unchanged (nothing
   * indexed changed since), rebuilt otherwise.
   */
  static for(idx: CodeIndex): View {
    const hit = CACHE.get(idx);
    if (hit && hit.generation === idx.generation) return hit.view;
    const view = new View(idx);
    CACHE.set(idx, { generation: idx.generation, view });
    return view;
  }

  /** A value derived from this view, computed once (the map's hubs, for one). */
  derived<T>(key: string, make: () => T): T {
    if (!this.memo.has(key)) this.memo.set(key, make());
    return this.memo.get(key) as T;
  }

  /** References named `name` in the whole repo. */
  refTotal(name: string): number {
    if (!this.refTotalMemo) {
      const m = new Map<string, number>();
      for (const f of this.files.values())
        for (const r of f.refs) m.set(r.name, (m.get(r.name) ?? 0) + 1);
      this.refTotalMemo = m;
    }
    return this.refTotalMemo.get(name) ?? 0;
  }

  private constructor(readonly index: CodeIndex) {
    for (const f of index.files()) {
      this.files.set(f.path, f);
      const stem = stripExt(f.path);
      push(this.byStem, stem, f.path);
      push(this.dirFiles, posix.dirname(f.path), f.path);
      if (posix.basename(f.path) === "package.json") {
        const dir = posix.dirname(f.path);
        push(this.pkgDirs, posix.basename(dir), dir);
        this.pkgRoots.add(dir);
      }
      for (const d of f.defs) push(this.defsByName, d.name, { file: f, def: d });
    }
  }

  /** How many refs named `name` the file has. */
  refsIn(f: FileRecord, name: string): number {
    let m = this.refCounts.get(f.path);
    if (!m) {
      m = new Map();
      for (const r of f.refs) m.set(r.name, (m.get(r.name) ?? 0) + 1);
      this.refCounts.set(f.path, m);
    }
    return m.get(name) ?? 0;
  }

  /** Files whose path without extension is `suffix` or ends with `/suffix`. */
  private stemsEnding(suffix: string): string[] {
    if (suffix === "") return [];
    const exact = this.byStem.get(suffix) ?? [];
    const out = [...exact];
    const tail = `/${suffix}`;
    for (const [stem, paths] of this.byStem) if (stem.endsWith(tail)) out.push(...paths);
    return out;
  }

  private dirsEnding(suffix: string): string[] {
    const tail = `/${suffix}`;
    return [...this.dirFiles.keys()].filter((d) => d === suffix || d.endsWith(tail));
  }

  /** Where `imp`, written in `from`, points inside this repo (nowhere for externals). */
  target(from: FileRecord, imp: Import): Target {
    const key = `${from.lang}\0${posix.dirname(from.path)}\0${imp.source}`;
    let t = this.targetMemo.get(key);
    if (!t) {
      t = this.resolve(from, imp.source);
      this.targetMemo.set(key, t);
    }
    return t;
  }

  private resolve(from: FileRecord, source: string): Target {
    const dir = posix.dirname(from.path);
    const files = new Set<string>();
    const dirs = new Set<string>();
    const trees: string[] = [];
    const addStems = (paths: string[]) => {
      for (const p of paths) files.add(p);
    };
    switch (from.lang) {
      case "typescript":
      case "tsx":
      case "javascript": {
        if (source.startsWith(".")) {
          const base = posix.normalize(posix.join(dir, source)).replace(JS_EXT, "");
          addStems(this.byStem.get(base) ?? []);
          addStems(this.byStem.get(`${base}/index`) ?? []);
        } else if (/^[@~]\//.test(source)) {
          // The usual `@/` / `~/` alias (tsconfig `paths` are not read): the root of the
          // nearest enclosing package (a directory with a package.json), or its src/, then the
          // repo's. A pure lookup among indexed files.
          const rest = source.slice(2).replace(JS_EXT, "");
          const roots: string[] = [];
          for (let d = dir; ; d = posix.dirname(d)) {
            if (d === "." || this.pkgRoots.has(d)) roots.push(d);
            if (d === "." || d === "/" || d === "") break;
          }
          for (const r of roots) {
            for (const base of [
              r === "." ? rest : `${r}/${rest}`,
              r === "." ? `src/${rest}` : `${r}/src/${rest}`,
            ]) {
              addStems(this.byStem.get(base) ?? []);
              addStems(this.byStem.get(`${base}/index`) ?? []);
            }
            if (files.size > 0) break;
          }
        } else if (!source.startsWith("node:")) {
          const parts = source.split("/");
          const name = source.startsWith("@") ? parts[1] : parts[0];
          for (const d of this.pkgDirs.get(name ?? "") ?? []) trees.push(d === "." ? "" : `${d}/`);
        }
        break;
      }
      case "python": {
        const dots = /^\.*/.exec(source)?.[0].length ?? 0;
        const rest = source.slice(dots).split(".").filter(Boolean).join("/");
        if (dots > 0) {
          let base = dir;
          for (let i = 1; i < dots; i++) base = posix.dirname(base);
          const stem = rest === "" ? base : posix.join(base, rest);
          if (rest === "") dirs.add(stem);
          addStems(this.byStem.get(stem) ?? []);
          addStems(this.byStem.get(`${stem}/__init__`) ?? []);
        } else {
          addStems(this.stemsEnding(rest));
          addStems(this.stemsEnding(`${rest}/__init__`));
        }
        break;
      }
      case "go": {
        const segs = source.split("/").filter(Boolean);
        for (let k = segs.length; k >= 1; k--) {
          const found = this.dirsEnding(segs.slice(-k).join("/"));
          if (found.length > 0) {
            for (const d of found) dirs.add(d);
            break;
          }
        }
        break;
      }
      case "rust": {
        const path = source.replace(/::\{.*$/s, "").split("::");
        const segs = path.filter((s) => s !== "crate" && s !== "self" && s !== "super");
        if (["std", "core", "alloc"].includes(segs[0] ?? "")) break;
        for (let k = segs.length; k >= 1; k--) {
          const stem = segs.slice(0, k).join("/");
          const found = [...this.stemsEnding(stem), ...this.stemsEnding(`${stem}/mod`)];
          if (found.length > 0) {
            addStems(found);
            break;
          }
        }
        break;
      }
      case "java": {
        const segs = source.split(".").filter(Boolean);
        const pkg = this.dirsEnding(segs.join("/"));
        for (const d of pkg) dirs.add(d);
        for (let k = segs.length; k >= 1 && files.size === 0; k--) {
          addStems(this.stemsEnding(segs.slice(0, k).join("/")));
        }
        break;
      }
      default:
        return NOWHERE;
    }
    return { files, dirs, trees };
  }

  static inTarget(t: Target, path: string): boolean {
    return (
      t.files.has(path) ||
      t.dirs.has(posix.dirname(path)) ||
      t.trees.some((p) => path.startsWith(p))
    );
  }

  /** Does `from` import `name` from a module that holds `path`? */
  imports(from: FileRecord, name: string, path: string): boolean {
    return from.imports.some(
      (imp) =>
        (imp.names.includes(name) || imp.names.includes("*")) &&
        View.inTarget(this.target(from, imp), path),
    );
  }

  /** `from` names `name` in an import that points elsewhere (an external, or another file). */
  importsElsewhere(from: FileRecord, name: string, path: string): boolean {
    return from.imports.some(
      (imp) => imp.names.includes(name) && !View.inTarget(this.target(from, imp), path),
    );
  }

  /** Who imports what, and how often each definition is referenced, following imports. */
  usage(): Usage {
    this.usageMemo ??= this.computeUsage();
    return this.usageMemo;
  }

  private computeUsage(): Usage {
    const defRefs = new Map<string, number>();
    const crossRefs = new Map<string, number>();
    const importers = new Map<string, Set<string>>();
    const credit = (file: FileRecord, def: Def, n: number, cross = true) => {
      if (n === 0) return;
      const k = defKey(file.path, def);
      defRefs.set(k, (defRefs.get(k) ?? 0) + n);
      if (cross) crossRefs.set(k, (crossRefs.get(k) ?? 0) + n);
    };
    for (const f of this.files.values()) {
      // Same-file references.
      for (const d of f.defs) credit(f, d, this.refsIn(f, d.name), false);
      for (const imp of f.imports) {
        const t = this.target(f, imp);
        if (t === NOWHERE || (t.files.size === 0 && t.dirs.size === 0 && t.trees.length === 0)) {
          continue;
        }
        const credited = new Set<string>();
        for (const name of imp.names) {
          if (name === "*" || name === "default") continue;
          const n = this.refsIn(f, name);
          for (const at of this.defsByName.get(name) ?? []) {
            if (at.file.path === f.path || !View.inTarget(t, at.file.path)) continue;
            credit(at.file, at.def, n);
            credited.add(at.file.path);
          }
        }
        if (imp.names.includes("*")) {
          // A whole module (namespace import, Python/Go package): its top-level names.
          const holders = [...t.files, ...[...t.dirs].flatMap((d) => this.dirFiles.get(d) ?? [])];
          for (const p of holders) {
            const holder = this.files.get(p);
            if (!holder || p === f.path) continue;
            credited.add(p);
            for (const d of holder.defs)
              if (d.kind !== "method") credit(holder, d, this.refsIn(f, d.name));
          }
        }
        if (credited.size === 0) {
          // An import with no matched definition still makes its file(s) a dependency.
          for (const p of t.files) credited.add(p);
        }
        for (const p of credited) {
          if (p === f.path) continue;
          const s = importers.get(p) ?? new Set<string>();
          importers.set(p, s);
          s.add(f.path);
        }
      }
    }
    return { defRefs, crossRefs, importers };
  }

  /** References to this definition: same-file ones plus those in files that import it. */
  references(path: string, def: Def): number {
    return this.usage().defRefs.get(defKey(path, def)) ?? 0;
  }

  /** References to this definition from files that import it. */
  crossReferences(path: string, def: Def): number {
    return this.usage().crossRefs.get(defKey(path, def)) ?? 0;
  }

  /**
   * Definitions of `name` (or `Parent.name`), best first: in the asking file, then imported by
   * it, then by reference count; ties by path, then line.
   */
  rankDefs(name: string, from?: string): { at: DefAt; why: Why; references: number }[] {
    let matches = this.defsByName.get(name) ?? [];
    if (matches.length === 0 && name.includes(".")) {
      const dot = name.lastIndexOf(".");
      const parent = name.slice(0, dot);
      const member = name.slice(dot + 1);
      matches = (this.defsByName.get(member) ?? []).filter((m) => m.def.parent === parent);
    }
    const asker = from === undefined ? undefined : this.files.get(normalizePath(from));
    const order: Record<Why, number> = { "same file": 0, imported: 1, other: 2 };
    return matches
      .map((at) => {
        let why: Why = "other";
        if (asker && at.file.path === asker.path) why = "same file";
        else if (asker && this.imports(asker, at.def.name, at.file.path)) why = "imported";
        return { at, why, references: this.references(at.file.path, at.def) };
      })
      .sort(
        (a, b) =>
          order[a.why] - order[b.why] ||
          b.references - a.references ||
          a.at.file.path.localeCompare(b.at.file.path) ||
          a.at.def.start - b.at.def.start,
      );
  }
}

type Usage = {
  /** `path\0start\0name` to the references that resolve to that definition. */
  defRefs: Map<string, number>;
  /** The same, counting only references from other files. */
  crossRefs: Map<string, number>;
  /** File path to the files that import from it. */
  importers: Map<string, Set<string>>;
};

const defKey = (path: string, d: Def) => `${path}\0${d.start}\0${d.name}`;

function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const a = m.get(k);
  if (a) a.push(v);
  else m.set(k, [v]);
}

export function normalizePath(p: string): string {
  return posix.normalize(p.split("\\").join("/")).replace(/^\.\//, "");
}

export type FreshRead =
  | { ok: true; text: string }
  | { ok: false; reason: "changed since indexed" | "unreadable" };

/**
 * The content of an indexed file, through the index's own safe read (real directories only,
 * `O_NOFOLLOW`, dev/inode re-check), and only when it is still the content the record was
 * built from (same sha256). Never a looser way to read a file.
 */
export async function readIndexed(idx: CodeIndex, rec: FileRecord): Promise<FreshRead> {
  let root: string;
  try {
    root = realpathSync(idx.root);
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  const r = await readRepoFile(root, rec.path);
  // Gone, replaced by a link, swapped mid-read, grown past the cap: not what was indexed.
  if (!r.ok) {
    return {
      ok: false,
      reason: r.reason === "unreadable" ? "unreadable" : "changed since indexed",
    };
  }
  if (createHash("sha256").update(r.bytes).digest("hex") !== rec.hash) {
    return { ok: false, reason: "changed since indexed" };
  }
  return { ok: true, text: r.bytes.toString("utf8") };
}
