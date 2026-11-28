import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { listRepoFiles, readRepoFile } from "./files.js";
import { langForPath } from "./languages.js";
import type { Extractor } from "./parse.js";
import { type Entry, type RecordBody, recordKey, type StoreData } from "./store.js";

/** Within this of the recording time an mtime cannot be trusted to change on an edit. */
const RACY_MS = 2_000;
/** Yield to the event loop this often, so a long build runs in the background. */
const YIELD_MS = 15;

export type ScanProgress = { changed: number; removed: number };

export type ScanContext = {
  root: string;
  data: StoreData;
  extractor: () => Promise<Extractor>;
  denied: (abs: string) => string | undefined;
  maxBytes: number;
  parseTimeoutMs: number;
  progress: ScanProgress;
};

const countLines = (s: string) =>
  s === "" ? 0 : s.split("\n").length - (s.endsWith("\n") ? 1 : 0);

/**
 * One pass over the repo: drop what is gone or now denied, re-hash what changed by
 * (mtime, size) or was racy, re-parse only content whose (language, hash) has no record.
 * Mutates `ctx.data` as it goes, so a caller that stops waiting sees what is done so far.
 */
export async function scan(ctx: ScanContext): Promise<ScanProgress> {
  const { root, data, progress } = ctx;
  const listed = await listRepoFiles(root);
  const seen = new Set<string>();
  let lastYield = performance.now();
  for (const rel of listed) {
    if (performance.now() - lastYield > YIELD_MS) {
      await new Promise((r) => setImmediate(r));
      lastYield = performance.now();
    }
    if (ctx.denied(join(root, rel)) !== undefined) continue;
    let st: Awaited<ReturnType<typeof lstat>>;
    try {
      st = await lstat(join(root, rel));
    } catch {
      continue; // deleted but still in git's index
    }
    if (!st.isFile()) continue; // symlinks, submodules
    seen.add(rel);
    const prev = data.files[rel];
    const lang = langForPath(rel) ?? null;
    if (
      prev &&
      !prev.racy &&
      prev.lang === lang &&
      prev.mtimeMs === st.mtimeMs &&
      prev.size === st.size
    ) {
      continue;
    }
    const now = Date.now();
    const base = { mtimeMs: st.mtimeMs, size: st.size, lang, racy: st.mtimeMs > now - RACY_MS };
    const read = await readRepoFile(root, rel, ctx.maxBytes);
    if (!read.ok) {
      if (read.reason === "unreadable") {
        seen.delete(rel);
        continue;
      }
      const entry: Entry = { ...base, skip: read.reason };
      if (!prev || prev.skip !== entry.skip || prev.hash !== undefined) progress.changed++;
      data.files[rel] = entry;
      continue;
    }
    const hash = createHash("sha256").update(read.bytes).digest("hex");
    if (prev && prev.hash === hash && prev.lang === lang) {
      // Touched, not changed (or a racy re-check): keep the record, or the earlier skip.
      const skip = prev.skip;
      data.files[rel] = skip === undefined ? { ...base, hash } : { ...base, hash, skip };
      continue;
    }
    const key = recordKey(lang, hash);
    let entry: Entry = { ...base, hash };
    if (!data.records[key]) {
      const text = read.bytes.toString("utf8");
      const body: RecordBody = {
        lines: countLines(text),
        chars: text.length,
        defs: [],
        refs: [],
        imports: [],
        partial: false,
      };
      if (lang) {
        const out = (await ctx.extractor()).parse(lang, text, { timeoutMs: ctx.parseTimeoutMs });
        if (out.ok) {
          body.defs = out.defs;
          body.refs = out.refs;
          body.imports = out.imports;
          body.partial = out.partial;
        } else {
          entry = { ...entry, skip: out.reason };
        }
      }
      if (entry.skip === undefined) data.records[key] = body;
    }
    if (!prev || prev.hash !== hash || prev.lang !== lang || prev.skip !== entry.skip) {
      progress.changed++;
    }
    data.files[rel] = entry;
  }
  for (const p of Object.keys(data.files)) {
    if (!seen.has(p)) {
      delete data.files[p];
      progress.removed++;
    }
  }
  return progress;
}
