import { lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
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

const str = (x: unknown, max: number) => typeof x === "string" && x.length <= max;
const num = (x: unknown) => typeof x === "number" && Number.isFinite(x);
const arr = (x: unknown, max: number): x is unknown[] => Array.isArray(x) && x.length <= max;

/** A stored record body of the shape the parser produces, within its caps. */
function validBody(b: unknown): boolean {
  if (!isObj(b) || !num(b.lines) || !num(b.chars) || typeof b.partial !== "boolean") return false;
  if (!arr(b.defs, 5_000) || !arr(b.refs, 5_000) || !arr(b.imports, 1_000)) return false;
  const opt = (x: unknown, max: number) => x === undefined || str(x, max);
  return (
    b.defs.every(
      (d) =>
        isObj(d) &&
        str(d.kind, 40) &&
        str(d.name, 200) &&
        str(d.signature, 200) &&
        num(d.start) &&
        num(d.end) &&
        opt(d.doc, 1_000) &&
        opt(d.parent, 200),
    ) &&
    b.refs.every((r) => isObj(r) && str(r.name, 200) && num(r.line) && opt(r.enclosing, 200)) &&
    b.imports.every(
      (i) =>
        isObj(i) &&
        str(i.source, 200) &&
        num(i.line) &&
        arr(i.names, 10_000) &&
        i.names.every((n) => str(n, 200)),
    )
  );
}

/**
 * Whether `dir` may be used: no component of it below `root` is a symlink (a cloned repo could
 * commit `.rewire` as a link elsewhere). Components that do not exist yet are fine.
 */
export async function storeDirSafe(dir: string, root: string | undefined): Promise<boolean> {
  if (root === undefined) return true;
  const rel = relative(root, dir);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return true;
  let cur = root;
  for (const part of rel.split(sep)) {
    cur = join(cur, part);
    try {
      if ((await lstat(cur)).isSymbolicLink()) return false;
    } catch {
      return true;
    }
  }
  return true;
}

/** The stored index, or an empty one when missing, corrupt, or of another version/grammar set. */
export async function loadStore(dir: string, assets: string, root?: string): Promise<StoreData> {
  if (!(await storeDirSafe(dir, root))) return emptyStore(assets);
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
  if (!Object.values(data.records).every(validBody)) return emptyStore(assets);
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
export async function saveStore(dir: string, data: StoreData, root?: string): Promise<void> {
  if (!(await storeDirSafe(dir, root))) return;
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
