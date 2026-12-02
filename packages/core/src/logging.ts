import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { redact } from "./redact.js";

/**
 * The diagnostics log (design decision #55): one JSON line per thing rewire does, so behaviour
 * can be studied and improved over time. It lives outside every repo, in
 * `$XDG_STATE_HOME/rewire/logs/<YYYY-MM-DD>.jsonl` (default `~/.local/state`), so it can never be
 * committed, and is kept for `LOG_RETENTION_DAYS`.
 *
 * What is logged is metadata: what ran, for how long, how big, with what result and error code.
 * Never prompts, replies, file contents or tool output; short summaries (a tool's own one-line
 * summary, an error message) are capped and pass through `redact`. Logging never throws and
 * never changes behaviour: with no `startLogging`, `logEvent` does nothing.
 *
 * Context (`withLogContext`) follows async calls (AsyncLocalStorage), so a model call made deep
 * inside a run's stage carries that run's id and stage without any plumbing.
 */

export type LogFields = Record<string, unknown>;

export const LOG_RETENTION_DAYS = 30;
/** Past this many bytes in one day's file, one `log_capped` line is written and logging stops. */
export const LOG_DAY_CAP_BYTES = 200 * 1024 * 1024;
const LINE_CAP = 16 * 1024;
const STRING_CAP = 2000;

type Sink = { dir: string; base: LogFields; bytes: number; day: string; capped: boolean };

let sink: Sink | undefined;
const context = new AsyncLocalStorage<LogFields>();

/** `$XDG_STATE_HOME/rewire/logs`, or `~/.local/state/rewire/logs` (absolute values only). */
export function logDir(env: NodeJS.ProcessEnv = process.env): string {
  const state = env.XDG_STATE_HOME;
  const base =
    state && isAbsolute(state)
      ? state
      : join(env.HOME && isAbsolute(env.HOME) ? env.HOME : homedir(), ".local", "state");
  return join(base, "rewire", "logs");
}

const today = (): string => new Date().toISOString().slice(0, 10);

/**
 * Starts the process's log in `dir` with `base` fields on every line (version, pid, command…),
 * and removes day files older than the retention. Returns false when the directory cannot be
 * made (then nothing is logged). `REWIRE_LOG=off` turns logging off.
 */
export function startLogging(
  o: { dir?: string; base?: LogFields; env?: NodeJS.ProcessEnv } = {},
): boolean {
  const env = o.env ?? process.env;
  if ((env.REWIRE_LOG ?? "").toLowerCase() === "off") return false;
  const dir = o.dir ?? logDir(env);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return false;
  }
  sink = {
    dir,
    base: { pid: process.pid, host: hostname(), ...(o.base ?? {}) },
    bytes: 0,
    day: "",
    capped: false,
  };
  prune(dir);
  return true;
}

/** Stops logging (tests). */
export function stopLogging(): void {
  sink = undefined;
}

export const loggingActive = (): boolean => sink !== undefined;

function prune(dir: string): void {
  const cutoff = Date.now() - LOG_RETENTION_DAYS * 86_400_000;
  try {
    for (const f of readdirSync(dir)) {
      if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)) continue;
      const p = join(dir, f);
      if (statSync(p).mtimeMs < cutoff) unlinkSync(p);
    }
  } catch {}
}

/** Strings capped, errors reduced to their code and message, nested values kept small. */
function clean(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return v.length > STRING_CAP ? `${v.slice(0, STRING_CAP)}…` : v;
  if (v instanceof Error) {
    const code = (v as { code?: unknown }).code;
    return { error: clean(v.message), ...(typeof code === "string" ? { code } : {}) };
  }
  if (v === null || typeof v !== "object") return v;
  if (depth > 4) return "[nested]";
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => clean(x, depth + 1));
  const out: LogFields = {};
  for (const [k, x] of Object.entries(v as LogFields)) {
    if (x !== undefined) out[k] = clean(x, depth + 1);
  }
  return out;
}

/** Appends one line: `{ts, kind, ...base, ...context, ...fields}`. Never throws. */
export function logEvent(kind: string, fields: LogFields = {}): void {
  const s = sink;
  if (!s) return;
  try {
    const day = today();
    if (day !== s.day) {
      s.day = day;
      s.capped = false;
      try {
        s.bytes = statSync(join(s.dir, `${day}.jsonl`)).size;
      } catch {
        s.bytes = 0;
      }
    }
    if (s.capped) return;
    const record = {
      ts: new Date().toISOString(),
      kind,
      ...s.base,
      ...(context.getStore() ?? {}),
      ...(clean(fields) as LogFields),
    };
    let line = redact(JSON.stringify(record));
    if (line.length > LINE_CAP) {
      line = redact(
        JSON.stringify({
          ts: record.ts,
          kind,
          ...s.base,
          truncated: true,
          keys: Object.keys(fields),
        }),
      );
    }
    if (s.bytes + line.length > LOG_DAY_CAP_BYTES) {
      s.capped = true;
      line = JSON.stringify({
        ts: record.ts,
        kind: "log_capped",
        ...s.base,
        capBytes: LOG_DAY_CAP_BYTES,
      });
    }
    appendFileSync(join(s.dir, `${day}.jsonl`), `${line}\n`, { mode: 0o600 });
    s.bytes += line.length + 1;
  } catch {
    // A full disk or a removed directory must never break rewire.
  }
}

/** Runs `fn` with `fields` added to every line logged inside it (nested contexts merge). */
export function withLogContext<T>(fields: LogFields, fn: () => T): T {
  return context.run({ ...(context.getStore() ?? {}), ...fields }, fn);
}

/** Logs `<kind>` with how long `fn` took and whether it threw; returns or rethrows its result. */
export async function timed<T>(
  kind: string,
  fields: LogFields,
  fn: () => Promise<T>,
  after?: (value: T) => LogFields,
): Promise<T> {
  const started = Date.now();
  try {
    const value = await fn();
    logEvent(kind, { ...fields, ms: Date.now() - started, ok: true, ...(after?.(value) ?? {}) });
    return value;
  } catch (e) {
    logEvent(kind, { ...fields, ms: Date.now() - started, ok: false, error: e });
    throw e;
  }
}

/**
 * Adds `fields` to the current context in place (e.g. a run id known only after the context
 * began); contexts created later inside it inherit them. No-op outside a context.
 */
export function addLogContext(fields: LogFields): void {
  const store = context.getStore();
  if (store) Object.assign(store, fields);
}
