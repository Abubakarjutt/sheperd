import { posix } from "node:path";
import type { CodeIndex, Estimator, FileRecord } from "./index.js";
import { estimateTokens, readIndexed, type Source, sourcesOf, View } from "./rank.js";

/** `code_map`'s default size. */
export const MAP_BUDGET_TOKENS = 1_500;
const MAX_PACKAGE_JSON = 256 * 1024;

export type MapDir = {
  /** Repo-relative directory, no trailing slash. */
  path: string;
  /** Files at any depth below it. */
  files: number;
  /** Files per language (`other` for unknown ones). */
  langs: Record<string, number>;
};

export type MapEntry = {
  path: string;
  /** `bin`/`main`/`exports` from a package.json (mapped to its source when built), or an `index`-like file. */
  why: "bin" | "main" | "exports" | "index";
  /** The package.json that declares it. */
  from?: string;
  /** The bin's command name. */
  name?: string;
};

export type MapHubFile = { path: string; importedBy: number };
/** `references`: sites in other files that import it. */
export type MapHubSymbol = {
  name: string;
  kind: string;
  path: string;
  start: number;
  references: number;
};

export type CodeMap = {
  files: number;
  langs: Record<string, number>;
  dirs: MapDir[];
  entries: MapEntry[];
  hubFiles: MapHubFile[];
  hubSymbols: MapHubSymbol[];
  /** What did not fit in the budget. */
  omitted: { dirs: number; entries: number; hubFiles: number; hubSymbols: number };
  budgetTokens: number;
  /** Tokens of `formatMap(this)`; never over `budgetTokens`. */
  tokens: number;
  /** The files the entries and hubs were taken from. */
  sources: Source[];
};

const langOf = (f: FileRecord) => f.lang ?? "other";
const countLangs = (langs: Record<string, number>, f: FileRecord) => {
  const l = langOf(f);
  langs[l] = (langs[l] ?? 0) + 1;
};
const langList = (langs: Record<string, number>) =>
  Object.entries(langs)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([l, n]) => `${l} ${n}`)
    .join(", ");

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** The map as text. Its size is what the budget bounds. */
export function formatMap(m: Omit<CodeMap, "tokens" | "sources">): string {
  const out = [`Repo map: ${plural(m.files, "file")} (${langList(m.langs)})`];
  if (m.dirs.length > 0) {
    out.push("Directories:");
    for (const d of [...m.dirs].sort((a, b) => a.path.localeCompare(b.path))) {
      const depth = d.path.split("/").length - 1;
      out.push(
        `${"  ".repeat(depth + 1)}${d.path}/ ${plural(d.files, "file")} (${langList(d.langs)})`,
      );
    }
  }
  if (m.entries.length > 0) {
    out.push("Entry points:");
    for (const e of m.entries) {
      const detail = [e.why === "bin" && e.name ? `bin ${e.name}` : e.why, e.from].filter(Boolean);
      out.push(`  ${e.path} (${detail.join(", ")})`);
    }
  }
  if (m.hubFiles.length > 0) {
    out.push("Most imported files:");
    for (const h of m.hubFiles) out.push(`  ${h.path} (imported by ${h.importedBy})`);
  }
  if (m.hubSymbols.length > 0) {
    out.push("Most referenced symbols:");
    for (const s of m.hubSymbols) {
      out.push(`  ${s.kind} ${s.name} ${s.path}:${s.start} (${s.references} refs)`);
    }
  }
  const o = m.omitted;
  const left = [
    [o.dirs, "directories"],
    [o.entries, "entry points"],
    [o.hubFiles, "hub files"],
    [o.hubSymbols, "hub symbols"],
  ].filter(([n]) => (n as number) > 0);
  if (left.length > 0) {
    out.push(
      `Not shown (budget ${m.budgetTokens} tokens): ${left.map(([n, w]) => `${n} ${w}`).join(", ")}`,
    );
  }
  return out.join("\n");
}

/**
 * A token-budgeted orientation: directories with file counts and languages, entry points
 * (package.json `bin`/`main`/`exports`, `index`/`main` files) and the most imported files and
 * most referenced symbols (references from other files, followed through imports; test and
 * fixture code after the rest). Items are added by priority
 * while the formatted map fits the budget.
 */
export async function codeMap(
  idx: CodeIndex,
  o: { budgetTokens?: number; estimator?: Estimator } = {},
): Promise<CodeMap> {
  const budgetTokens = o.budgetTokens ?? MAP_BUDGET_TOKENS;
  const view = View.for(idx);
  // Derived once per index generation; only the budgeted selection is per call.
  const { all, langs, top, second, entries, hubFiles, hubSymbols } = await view.derived(
    "code_map",
    async () => {
      const all = [...view.files.values()];
      const langs: Record<string, number> = {};
      for (const f of all) countLangs(langs, f);

      // Directories, to depth 2.
      const dirMap = new Map<string, MapDir>();
      for (const f of all) {
        const parts = f.path.split("/").slice(0, -1);
        for (let k = 1; k <= Math.min(2, parts.length); k++) {
          const p = parts.slice(0, k).join("/");
          const d = dirMap.get(p) ?? { path: p, files: 0, langs: {} };
          dirMap.set(p, d);
          d.files++;
          countLangs(d.langs, f);
        }
      }
      const bySize = (a: MapDir, b: MapDir) => b.files - a.files || a.path.localeCompare(b.path);
      const top = [...dirMap.values()].filter((d) => !d.path.includes("/")).sort(bySize);
      const second = [...dirMap.values()].filter((d) => d.path.includes("/")).sort(bySize);

      const entries = await entryPoints(idx, view);
      const usage = view.usage();
      const hubFiles: MapHubFile[] = [...usage.importers]
        .map(([path, s]) => ({ path, importedBy: s.size }))
        .sort(
          (a, b) =>
            testish(a.path) - testish(b.path) ||
            b.importedBy - a.importedBy ||
            a.path.localeCompare(b.path),
        )
        .slice(0, 20);
      const hubSymbols: MapHubSymbol[] = [];
      for (const f of all) {
        for (const d of f.defs) {
          if (d.kind === "method" || d.kind === "constructor") continue;
          const references = view.crossReferences(f.path, d);
          if (references >= 2) {
            hubSymbols.push({
              name: d.name,
              kind: d.kind,
              path: f.path,
              start: d.start,
              references,
            });
          }
        }
      }
      hubSymbols.sort(
        (a, b) =>
          testish(a.path) - testish(b.path) ||
          b.references - a.references ||
          a.path.localeCompare(b.path) ||
          a.start - b.start,
      );
      hubSymbols.splice(20);
      return { all, langs, top, second, entries, hubFiles, hubSymbols };
    },
  );

  // Candidates in priority order.
  type Item =
    | { s: "dirs"; v: MapDir }
    | { s: "entries"; v: MapEntry }
    | { s: "hubFiles"; v: MapHubFile }
    | { s: "hubSymbols"; v: MapHubSymbol };
  const bins = entries.filter((e) => e.why === "bin");
  const mains = entries.filter((e) => e.why === "main" || e.why === "exports");
  const indexes = entries.filter((e) => e.why === "index");
  const items: Item[] = [
    ...top.map((v) => ({ s: "dirs" as const, v })),
    ...bins.slice(0, 5).map((v) => ({ s: "entries" as const, v })),
    ...hubFiles.slice(0, 5).map((v) => ({ s: "hubFiles" as const, v })),
    ...hubSymbols.slice(0, 5).map((v) => ({ s: "hubSymbols" as const, v })),
    ...mains.slice(0, 10).map((v) => ({ s: "entries" as const, v })),
    ...second.slice(0, 15).map((v) => ({ s: "dirs" as const, v })),
    ...hubFiles.slice(5).map((v) => ({ s: "hubFiles" as const, v })),
    ...hubSymbols.slice(5).map((v) => ({ s: "hubSymbols" as const, v })),
    ...bins.slice(5).map((v) => ({ s: "entries" as const, v })),
    ...mains.slice(10).map((v) => ({ s: "entries" as const, v })),
    ...indexes.slice(0, 15).map((v) => ({ s: "entries" as const, v })),
    ...second.slice(15, 40).map((v) => ({ s: "dirs" as const, v })),
  ];
  const totals = {
    dirs: top.length + second.length,
    entries: entries.length,
    hubFiles: hubFiles.length,
    hubSymbols: hubSymbols.length,
  };
  const m = {
    files: all.length,
    langs,
    dirs: [] as MapDir[],
    entries: [] as MapEntry[],
    hubFiles: [] as MapHubFile[],
    hubSymbols: [] as MapHubSymbol[],
    omitted: { ...totals },
    budgetTokens,
  };
  const fits = () => estimateTokens(formatMap(m).length, o.estimator) <= budgetTokens;
  for (const it of items) {
    const list = m[it.s] as unknown[];
    list.push(it.v);
    m.omitted[it.s]--;
    if (!fits()) {
      list.pop();
      m.omitted[it.s]++;
    }
  }
  // Keep entries in priority order (bins, mains, index files) for reading.
  const rank = { bin: 0, main: 1, exports: 1, index: 2 } as const;
  m.entries.sort((a, b) => rank[a.why] - rank[b.why]);
  // Even the header can be over a tiny budget: then nothing at all.
  if (!fits()) {
    m.dirs = [];
    m.entries = [];
    m.hubFiles = [];
    m.hubSymbols = [];
    m.omitted = { ...totals };
  }
  let text = formatMap(m);
  let tokens = estimateTokens(text.length, o.estimator);
  if (tokens > budgetTokens) {
    text = "";
    tokens = 0;
  }
  const used = new Set<string>([
    ...m.entries.map((e) => e.path),
    ...m.hubFiles.map((h) => h.path),
    ...m.hubSymbols.map((h) => h.path),
  ]);
  const sources = sourcesOf(
    [...used].map((p) => view.files.get(p)).filter((f): f is FileRecord => !!f),
  );
  return { ...m, tokens, sources };
}

const ENTRY_FILE =
  /^(?:index\.(?:[cm]?[jt]sx?)|main\.(?:[cm]?[jt]sx?|py|go|rs)|__main__\.py|lib\.rs)$/;
const SOURCE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/** Entry points declared in package.json files (read through the index), then index-like files. */
async function entryPoints(idx: CodeIndex, view: View): Promise<MapEntry[]> {
  const out: MapEntry[] = [];
  const seen = new Set<string>();
  const add = (e: MapEntry) => {
    if (seen.has(e.path)) return;
    seen.add(e.path);
    out.push(e);
  };
  const pkgs = [...view.files.values()]
    .filter((f) => posix.basename(f.path) === "package.json" && f.chars <= MAX_PACKAGE_JSON)
    .sort((a, b) => depth(a.path) - depth(b.path) || a.path.localeCompare(b.path));
  for (const f of pkgs) {
    const r = await readIndexed(idx, f);
    if (!r.ok) continue;
    let pkg: unknown;
    try {
      pkg = JSON.parse(r.text);
    } catch {
      continue;
    }
    if (typeof pkg !== "object" || pkg === null) continue;
    const p = pkg as Record<string, unknown>;
    const dir = posix.dirname(f.path);
    const resolve = (decl: unknown) =>
      typeof decl === "string"
        ? sourceFor(view, posix.normalize(posix.join(dir, decl)))
        : undefined;
    const bins: [string, unknown][] =
      typeof p.bin === "string"
        ? [[typeof p.name === "string" ? (p.name.split("/").pop() ?? "") : "", p.bin]]
        : typeof p.bin === "object" && p.bin !== null
          ? Object.entries(p.bin as Record<string, unknown>)
          : [];
    for (const [name, decl] of bins) {
      const path = resolve(decl);
      if (path)
        add({ path, why: "bin", from: f.path, ...(name ? { name: name.slice(0, 100) } : {}) });
    }
    const main = resolve(p.main);
    if (main) add({ path: main, why: "main", from: f.path });
    const exp = p.exports;
    const dot =
      typeof exp === "string"
        ? exp
        : typeof exp === "object" && exp !== null
          ? firstString((exp as Record<string, unknown>)["."] ?? exp)
          : undefined;
    const exported = resolve(dot);
    if (exported) add({ path: exported, why: "exports", from: f.path });
  }
  const files = [...view.files.values()]
    .filter((f) => f.lang !== null && ENTRY_FILE.test(posix.basename(f.path)))
    .sort(
      (a, b) =>
        testish(a.path) - testish(b.path) ||
        depth(a.path) - depth(b.path) ||
        a.path.localeCompare(b.path),
    );
  for (const f of files) add({ path: f.path, why: "index" });
  return out;
}

/** Test and fixture code: listed after everything else. */
const TESTISH =
  /(?:^|\/)(?:tests?|__tests__|fixtures?|testdata|examples?)\/|\.(?:test|spec)\.[^/]+$/;
const testish = (p: string) => Number(TESTISH.test(p));
const depth = (p: string) => p.split("/").length;

/** A string at `v`, or the first one in a conditional-exports object (default/import/require first). */
function firstString(v: unknown, d = 0): string | undefined {
  if (typeof v === "string") return v;
  if (typeof v !== "object" || v === null || d > 4) return undefined;
  const o = v as Record<string, unknown>;
  for (const k of ["default", "import", "require", "node"]) {
    const s = firstString(o[k], d + 1);
    if (s) return s;
  }
  for (const val of Object.values(o)) {
    const s = firstString(val, d + 1);
    if (s) return s;
  }
  return undefined;
}

/** The indexed file a declared entry is, or its source when it points at build output. */
function sourceFor(view: View, decl: string): string | undefined {
  if (decl.startsWith("..")) return undefined;
  if (view.files.has(decl)) return decl;
  const stem = decl.replace(/\.[^./]+$/, "");
  const candidates = [stem, stem.replace(/(^|\/)(?:dist|build|lib|out)\//, "$1src/")];
  for (const c of candidates) {
    for (const ext of SOURCE_EXTS) if (view.files.has(c + ext)) return c + ext;
  }
  return undefined;
}
