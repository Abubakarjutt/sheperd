import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LangId } from "./languages.js";
import type { Def, Import, Ref } from "./parse.js";

/** Bump on any change to the stored shape; a mismatch rebuilds. */
export const STORE_VERSION = 1;
const FILE = "index.json";

/** What a file's content yields; shared by every path with the same language and hash. */
export type RecordBody = {
  lines: number;
  chars: number;
  defs: Def[];
  refs: Ref[];
  imports: Import[];
  /** The file had syntax errors; what parsed is kept. */
  partial: boolean;
};

export type Entry = {
  mtimeMs: number;
  size: number;
  lang: LangId | null;
  /** sha256 of the content; absent when skipped before hashing. */
  hash?: string;
  /** Why the file is not indexed (over 1 MB, binary, parse timed out, ...). */
  skip?: string;
  /** mtime was within the clock's granularity of when it was recorded: re-hash next time. */
  racy?: boolean;
};

export type StoreData = {
  version: number;
  /** Digest of grammar pins and queries; a change rebuilds. */
  assets: string;
  files: Record<string, Entry>;
  records: Record<string, RecordBody>;
};

export const recordKey = (lang: LangId | null, hash: string) => `${lang ?? "none"}:${hash}`;

export const emptyStore = (assets: string): StoreData => ({
  version: STORE_VERSION,
  assets,
  files: {},
  records: {},
});

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

/** The stored index, or an empty one when missing, corrupt, or of another version/grammar set. */
export async function loadStore(dir: string, assets: string): Promise<StoreData> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(dir, FILE), "utf8"));
  } catch {
    return emptyStore(assets);
  }
  if (
    !isObj(raw) ||
    raw.version !== STORE_VERSION ||
    raw.assets !== assets ||
    !isObj(raw.files) ||
    !isObj(raw.records)
  ) {
    return emptyStore(assets);
  }
  const data = raw as StoreData;
  // An entry whose record is missing is dropped, so it re-parses.
  for (const [p, e] of Object.entries(data.files)) {
    const ok =
      isObj(e) &&
      typeof e.mtimeMs === "number" &&
      typeof e.size === "number" &&
      (e.skip !== undefined ||
        (typeof e.hash === "string" && data.records[recordKey(e.lang, e.hash)]));
    if (!ok) delete data.files[p];
  }
  return data;
}

/** Write atomically (temp file + rename), dropping records no path refers to. */
export async function saveStore(dir: string, data: StoreData): Promise<void> {
  const used = new Set<string>();
  for (const e of Object.values(data.files)) {
    if (e.hash !== undefined && e.skip === undefined) used.add(recordKey(e.lang, e.hash));
  }
  for (const k of Object.keys(data.records)) if (!used.has(k)) delete data.records[k];
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `${FILE}.${process.pid}.${Date.now()}.tmp`);
  await writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
  await rename(tmp, join(dir, FILE));
}
