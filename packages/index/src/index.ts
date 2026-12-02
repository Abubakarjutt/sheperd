import { realpathSync } from "node:fs";
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import type { Policy } from "@rewire/policy";
import { deniedPaths, MAX_FILE_BYTES } from "./files.js";
import { type Assets, assetsDigest, DEFAULT_ASSETS, type LangId } from "./languages.js";
import { Extractor, PARSE_TIMEOUT_MS } from "./parse.js";
import { type ScanProgress, scan } from "./refresh.js";
import { emptyStore, loadStore, recordKey, type StoreData, saveStore } from "./store.js";

export { deniedPaths, MAX_FILE_BYTES } from "./files.js";
export {
  type Assets,
  assetsFor,
  DEFAULT_ASSETS,
  LANGUAGES,
  type LangId,
  langForPath,
  RUNTIME_WASM,
} from "./languages.js";
export {
  type CodeMap,
  codeMap,
  formatMap,
  MAP_BUDGET_TOKENS,
  type MapDir,
  type MapEntry,
  type MapHubFile,
  type MapHubSymbol,
} from "./map.js";
export { MAX_OUTLINE_ENTRIES, type OutlineEntry, type OutlineResult, outline } from "./outline.js";
export { type Def, Extractor, type Import, type ParseOutcome, type Ref } from "./parse.js";
export { type DefLoc, estimateTokens, type Source, type Why } from "./rank.js";
export {
  type Callee,
  MAX_REFERENCES,
  type ReferencesResult,
  type RefGroup,
  references,
  type Via,
} from "./references.js";
export { RG_SCOPE_ARGS, rgDeniedOnly } from "./rg.js";
export {
  codeSearch,
  MAX_SEARCH_RESULTS,
  MAX_TEXT_LINE_CHARS,
  MAX_TEXT_LINES,
  type Match,
  type SearchHit,
  type SearchResult,
  type TextSearch,
} from "./search.js";
export {
  MAX_SPAN_CHARS,
  MAX_SPAN_LINES,
  MAX_SYMBOL_MATCHES,
  type SymbolMatch,
  type SymbolResult,
  symbol,
} from "./symbol.js";

/** The first build answers after this, with `partial: true`, and goes on in the background. */
export const REFRESH_BUDGET_MS = 20_000;

/** One indexed file. Unknown languages have `lang: null` and no defs, refs or imports. */
export type FileRecord = {
  /** Repo-relative, `/`-separated. */
  path: string;
  lang: LangId | null;
  /** sha256 of the content. */
  hash: string;
  lines: number;
  /** Length of the content as a string (UTF-16 units), for token estimates. */
  chars: number;
  defs: import("./parse.js").Def[];
  refs: import("./parse.js").Ref[];
  imports: import("./parse.js").Import[];
  /** The file had syntax errors; what parsed is kept. */
  partial: boolean;
};

export type RefreshResult = {
  /** Files with a record after this refresh. */
  indexed: number;
  /** Files added or whose content changed. */
  changed: number;
  removed: number;
  /** The budget ran out (or the signal fired) first; indexing goes on in the background. */
  partial: boolean;
};

/** The session's token estimator, or anything with its correction ratio. */
export type Estimator = { readonly ratio: number };

export type IndexOptions = {
  policy: Policy;
  estimator?: Estimator;
  /** Where records live (default `<repo>/.rewire/index`). */
  storeDir?: string;
  /** Grammars and queries (default: the package's own). */
  assets?: Assets;
  /** How long `refresh` waits before answering `partial` (default 20 s). */
  budgetMs?: number;
  /** Per-file parse budget (default 2 s); a file over it is skipped with a reason. */
  parseTimeoutMs?: number;
  maxBytes?: number;
  /** The rewire-sandbox binary (default: the same lookup as every sandboxed stage). */
  sandboxBin?: string;
  /**
   * Another index's store (its dir and root, e.g. the repo's `.rewire/index` for a run
   * worktree) whose parsed records seed this one when its own store is empty. Records are keyed
   * by content hash, so only files whose content matches are spared a parse; no path or verdict
   * is taken over (every file is still listed, checked by the sandbox binary and hashed).
   */
  seed?: { dir: string; root: string };
};

export interface CodeIndex {
  readonly root: string;
  /**
   * Bring the index up to date with the working tree: (mtime, size) first, then content hash;
   * only new content is parsed. Answers within the budget; past it, `partial: true` and the
   * pass continues in the background (the next refresh waits on it, then checks again).
   * Rejects with `binary_missing` when a grammar does not match its pinned sha256.
   */
  refresh(signal?: AbortSignal): Promise<RefreshResult>;
  /** The record for a repo-relative path, or undefined (not indexed, denied, skipped, gone). */
  file(path: string): FileRecord | undefined;
  /** Every record, by path. */
  files(): FileRecord[];
  /** Listed files that are not indexed, with why (over 1 MB, binary, parse timed out). */
  skipped(): { path: string; reason: string }[];
  /** Estimated tokens of a full `read` of the file (chars / 4, times the estimator's ratio). */
  fullReadTokens(path: string): number | undefined;
  /** Parses run by this index (unchanged files are never re-parsed). */
  readonly parses: number;
  /**
   * Changes whenever what `file()`/`files()` return may have changed (a record added, changed
   * or dropped, the store loaded, a failed pass). Equal generations mean equal answers.
   */
  readonly generation: number;
  /** Wait for any background pass and persist. */
  close(): Promise<void>;
}

export function openIndex(repo: string, o: IndexOptions): CodeIndex {
  return new Index(repo, o);
}

class Index implements CodeIndex {
  readonly root: string;
  private readonly storeDir: string;
  private readonly assets: Assets;
  private readonly digest: string;
  private data: StoreData;
  /** Set once a pass has dropped every entry the binary did not allow; cleared on failure. */
  private verified = false;
  private realRoot: string | undefined;
  private loaded: Promise<void> | undefined;
  private extractor: Promise<Extractor> | undefined;
  private running: Promise<ScanProgress> | undefined;
  private queued: Promise<ScanProgress> | undefined;
  private progress: ScanProgress = { changed: 0, removed: 0 };
  private mutations = 0;

  constructor(
    repo: string,
    private readonly o: IndexOptions,
  ) {
    this.root = normalize(repo).replace(/[/\\]+$/, "") || "/";
    this.storeDir = o.storeDir ?? join(this.root, ".rewire", "index");
    this.assets = o.assets ?? DEFAULT_ASSETS;
    this.digest = assetsDigest(this.assets);
    this.data = emptyStore(this.digest);
  }

  get generation(): number {
    return this.mutations;
  }

  get parses(): number {
    return this.ex?.parses ?? 0;
  }
  private ex: Extractor | undefined;

  private getExtractor(): Promise<Extractor> {
    this.extractor ??= Extractor.create({ assets: this.assets }).then((ex) => {
      this.ex = ex;
      return ex;
    });
    // A failed load (a tampered grammar) is retried on the next pass, and refused again.
    this.extractor.catch(() => {
      this.extractor = undefined;
    });
    return this.extractor;
  }

  private load(): Promise<void> {
    this.loaded ??= loadStore(this.storeDir, this.digest, this.root).then(async (d) => {
      const seed = this.o.seed;
      if (seed && Object.keys(d.files).length === 0 && Object.keys(d.records).length === 0) {
        const from = await loadStore(seed.dir, this.digest, seed.root).catch(() => undefined);
        if (from) d.records = from.records;
      }
      this.data = d;
      this.mutations++;
    });
    return this.loaded;
  }

  /** A pass that starts after any running one, so it sees every edit made before the call. */
  private nextPass(): Promise<ScanProgress> {
    if (this.queued) return this.queued;
    const prior = this.running ?? Promise.resolve();
    const pass = prior
      .catch(() => undefined)
      .then(async () => {
        if (this.queued === pass) this.queued = undefined;
        this.running = pass;
        this.progress = { changed: 0, removed: 0 };
        // Fail before any work when a grammar is tampered with.
        let ok = false;
        try {
          await this.getExtractor();
          await this.load();
          const root = realpathSync(this.root);
          this.realRoot = root;
          const r = await scan({
            root,
            data: this.data,
            extractor: () => this.getExtractor(),
            denied: (abs) => deniedPaths(root, this.o.policy, abs, this.o.sandboxBin),
            verified: () => {
              if (!this.verified) this.mutations++;
              this.verified = true;
            },
            changed: () => {
              this.mutations++;
            },
            maxBytes: this.o.maxBytes ?? MAX_FILE_BYTES,
            parseTimeoutMs: this.o.parseTimeoutMs ?? PARSE_TIMEOUT_MS,
            progress: this.progress,
          });
          ok = true;
          return r;
        } finally {
          if (!ok) {
            // Refuse rather than serve what can no longer be checked (no sandbox binary, a
            // tampered grammar, git failing): forget it all; the next pass starts from disk.
            this.verified = false;
            this.mutations++;
            this.data = emptyStore(this.digest);
            this.loaded = undefined;
          } else if (this.progress.changed > 0 || this.progress.removed > 0) {
            await saveStore(this.storeDir, this.data, this.root).catch(() => undefined);
          }
        }
      })
      .finally(() => {
        if (this.running === pass) this.running = undefined;
      });
    this.queued = pass;
    // An unobserved rejection of a pass nobody waits for must not crash the process.
    pass.catch(() => undefined);
    return pass;
  }

  async refresh(signal?: AbortSignal): Promise<RefreshResult> {
    const pass = this.nextPass();
    const budget = this.o.budgetMs ?? REFRESH_BUDGET_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const stop = new Promise<"stop">((resolve) => {
      timer = setTimeout(() => resolve("stop"), budget);
      timer.unref?.();
      if (signal) {
        onAbort = () => resolve("stop");
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
    });
    try {
      const r = await Promise.race([pass, stop]);
      const indexed = this.files().length;
      if (r === "stop") return { indexed, ...this.progress, partial: true };
      return { indexed, changed: r.changed, removed: r.removed, partial: false };
    } finally {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  private rel(path: string): string | undefined {
    let p = normalize(path);
    if (isAbsolute(path)) {
      p = relative(this.root, path);
      if ((p.startsWith("..") || isAbsolute(p)) && this.realRoot) p = relative(this.realRoot, path);
    }
    if (p === "" || p === "." || p.startsWith(`..${sep}`) || p === ".." || isAbsolute(p)) {
      return undefined;
    }
    return p.split(sep).join("/");
  }

  file(path: string): FileRecord | undefined {
    const rel = this.rel(path);
    if (rel === undefined) return undefined;
    if (!this.verified) return undefined;
    const e = this.data.files[rel];
    if (!e || e.skip !== undefined || e.hash === undefined) return undefined;
    const body = this.data.records[recordKey(e.lang, e.hash)];
    if (!body) return undefined;
    return { path: rel, lang: e.lang, hash: e.hash, ...body };
  }

  files(): FileRecord[] {
    const out: FileRecord[] = [];
    for (const p of Object.keys(this.data.files).sort()) {
      const r = this.file(p);
      if (r) out.push(r);
    }
    return out;
  }

  skipped(): { path: string; reason: string }[] {
    if (!this.verified) return [];
    return Object.entries(this.data.files)
      .filter(([, e]) => e.skip !== undefined)
      .map(([path, e]) => ({ path, reason: e.skip as string }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  fullReadTokens(path: string): number | undefined {
    const r = this.file(path);
    if (!r) return undefined;
    return Math.ceil((r.chars / 4) * (this.o.estimator?.ratio ?? 1));
  }

  async close(): Promise<void> {
    await (this.queued ?? this.running)?.catch(() => undefined);
  }
}
