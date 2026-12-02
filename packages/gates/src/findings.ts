import { isAbsolute, relative, sep } from "node:path";

/**
 * One diagnostic a checker printed (tsc, a linter), as structured data: what the fix loop gets
 * to work from, and what the baseline compares. `line`/`col` are informational; the baseline
 * key leaves them out, so an edit that shifts a pre-existing diagnostic down the file does not
 * make it new.
 */
export type Diagnostic = {
  file: string;
  line?: number;
  col?: number;
  /** tsc `TS2322`, an eslint rule id, a biome category. */
  rule?: string;
  severity?: string;
  message: string;
};

/** Cap for the diagnostics a gate puts into its details. */
export const MAX_DIAGNOSTICS = 50;

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escapes
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
export const stripAnsi = (s: string): string => s.replace(ANSI, "");

/**
 * A tool's path as worktree-relative POSIX. Absolute paths under any of `roots` (the worktree's
 * given and real path) are made relative, so a base checkout and the run's worktree give the
 * same key for the same file; `./` is dropped.
 */
export function relPath(p: string, roots: readonly string[]): string {
  let out = p.trim();
  if (isAbsolute(out)) {
    for (const r of roots) {
      const rel = relative(r, out);
      if (!rel.startsWith("..") && !isAbsolute(rel)) {
        out = rel;
        break;
      }
    }
  }
  if (sep !== "/") out = out.split(sep).join("/");
  return out.replace(/^\.\//, "");
}

/** The key a baseline compares: the file, the rule and the message, never the position. */
export const diagKey = (d: Diagnostic): string =>
  `${d.file}|${d.rule ?? ""}|${d.message.replace(/\s+/g, " ").trim()}`;

const TSC_RE = /^(.+?)\((\d+),(\d+)\): (error|warning) (TS\d+): (.*)$/;
const TSC_GLOBAL_RE = /^(error|warning) (TS\d+): (.*)$/;

/** `file(line,col): error TS1234: message` lines (continuation lines are folded into the message). */
export function parseTsc(output: string, roots: readonly string[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  let last: Diagnostic | undefined;
  for (const raw of stripAnsi(output).split("\n")) {
    const line = raw.trimEnd();
    const m = TSC_RE.exec(line);
    if (m) {
      last = {
        file: relPath(m[1] ?? "", roots),
        line: Number(m[2]),
        col: Number(m[3]),
        severity: m[4] ?? "error",
        rule: m[5] ?? "",
        message: m[6] ?? "",
      };
      out.push(last);
      continue;
    }
    const g = TSC_GLOBAL_RE.exec(line.trim());
    if (g) {
      last = { file: "(config)", severity: g[1] ?? "error", rule: g[2] ?? "", message: g[3] ?? "" };
      out.push(last);
      continue;
    }
    // tsc indents the chained "Type X is not assignable…" lines under their diagnostic.
    if (last && /^\s{2,}\S/.test(raw) && last.message.length < 600) {
      last.message = `${last.message} ${line.trim()}`;
    }
  }
  return out;
}

// eslint stylish / next lint: a file header line, then "  12:5  error  message  rule-id".
const STYLISH_ROW_RE =
  /^\s*(\d+):(\d+)\s+(error|warning|Error|Warning):?\s+(.*?)(?:\s{2,}(\S+))?\s*$/;
// eslint compact/unix and many others: "path:12:5: message [rule]" or "path:12:5 - message".
const UNIX_RE = /^(\S[^:]*?):(\d+):(\d+):?\s*(?:-\s*)?(.*?)\s*(?:\[([^\]]+)\])?$/;
// biome: "src/a.ts:3:7 lint/style/useConst  FIXABLE  ━━━━" (the message follows on later lines).
const BIOME_RE = /^(\S+?):(\d+):(\d+)\s+((?:lint|format|assist|parse|organizeImports)[\w/-]*)\b/;
const HEADER_RE = /^(?:\.{0,2}\/)?[\w@.\-/ ]+\.[A-Za-z]{1,5}$/;

/**
 * Lint output from eslint (stylish, compact, unix), `next lint` and biome, as diagnostics. Lines
 * no parser recognizes are returned in `other` (normalized: digits replaced, so counts and
 * timings do not differ between runs), which the baseline compares as a fallback.
 */
export function parseLint(
  output: string,
  roots: readonly string[],
): { diagnostics: Diagnostic[]; other: string[] } {
  const diagnostics: Diagnostic[] = [];
  const other: string[] = [];
  let header: string | undefined;
  let biome: Diagnostic | undefined;
  for (const raw of stripAnsi(output).split("\n")) {
    const line = raw.trimEnd();
    if (line.trim() === "") {
      header = header && biome === undefined ? header : undefined;
      continue;
    }
    const b = BIOME_RE.exec(line);
    if (b) {
      biome = {
        file: relPath(b[1] ?? "", roots),
        line: Number(b[2]),
        col: Number(b[3]),
        rule: b[4] ?? "",
        message: "",
      };
      diagnostics.push(biome);
      continue;
    }
    if (biome) {
      // The first "× message" / "! message" line after a biome header is its message.
      const msg = /^\s*[×!ℹ✖]\s+(.*)$/.exec(line);
      if (msg && biome.message === "") {
        biome.message = msg[1] ?? "";
        biome.severity = line.includes("×") || line.includes("✖") ? "error" : "warning";
        continue;
      }
      if (/^\s/.test(raw) || /^\s*[│|>]/.test(line)) continue; // code frame
      biome = undefined;
    }
    const s = STYLISH_ROW_RE.exec(line);
    if (s && header !== undefined) {
      diagnostics.push({
        file: header,
        line: Number(s[1]),
        col: Number(s[2]),
        severity: (s[3] ?? "error").toLowerCase(),
        message: s[4] ?? "",
        ...(s[5] ? { rule: s[5] } : {}),
      });
      continue;
    }
    const u = UNIX_RE.exec(line);
    if (u && !/^\s/.test(raw)) {
      diagnostics.push({
        file: relPath(u[1] ?? "", roots),
        line: Number(u[2]),
        col: Number(u[3]),
        message: u[4] ?? "",
        ...(u[5] ? { rule: u[5] } : {}),
      });
      continue;
    }
    if (!/^\s/.test(raw) && HEADER_RE.test(line.trim())) {
      header = relPath(line.trim(), roots);
      continue;
    }
    other.push(normalizeLine(line, roots));
  }
  return { diagnostics, other };
}

/** A line with digits and the worktree paths taken out, for an order-free fallback comparison. */
export function normalizeLine(line: string, roots: readonly string[] = []): string {
  let out = line;
  for (const r of [...roots].sort((a, b) => b.length - a.length)) {
    if (r !== "") out = out.split(r).join("<root>");
  }
  return out
    .replace(/\d+(?:\.\d+)?/g, "N")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The entries of `now` that are not in `before`, as a multiset: a key seen twice now and once
 * before is new once.
 */
export function newEntries<T>(
  now: readonly T[],
  before: readonly string[],
  key: (t: T) => string,
): T[] {
  const left = new Map<string, number>();
  for (const k of before) left.set(k, (left.get(k) ?? 0) + 1);
  const out: T[] = [];
  for (const t of now) {
    const k = key(t);
    const n = left.get(k) ?? 0;
    if (n > 0) left.set(k, n - 1);
    else out.push(t);
  }
  return out;
}

/** `file:line:col rule message`, the one-line form for summaries and the fix loop. */
export function diagText(d: Diagnostic): string {
  const pos = d.line !== undefined ? `:${d.line}${d.col !== undefined ? `:${d.col}` : ""}` : "";
  return `${d.file}${pos}${d.rule ? ` ${d.rule}` : ""}${d.message ? ` ${d.message}` : ""}`.slice(
    0,
    400,
  );
}
