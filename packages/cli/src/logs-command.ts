import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { logDir, RewireError } from "@rewire/core";
import { oneLine } from "./sanitize.js";

export const LOGS_USAGE = `usage: rewire logs [--days <n>] [--path]
  Summarises rewire's diagnostics log (the last 7 days by default): model calls per model
  (count, time, slowest, errors), tool and sandbox timings, chat turns, runs and how they ended,
  crashes, signals and abandoned runs. --path prints where the log is. The log holds metadata only (never prompts, replies or file contents) and
  lives in $XDG_STATE_HOME/rewire/logs (~/.local/state/rewire/logs), one file a day, 30 days.
  REWIRE_LOG=off turns it off.
`;

type Line = Record<string, unknown> & { ts: string; kind: string };

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

function pct(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0;
}

const secs = (ms: number): string =>
  ms >= 60_000 ? `${(ms / 60_000).toFixed(1)}m` : `${(ms / 1000).toFixed(1)}s`;

/** Reads the log lines of the last `days` days (oldest first). */
export async function readLogLines(dir: string, days: number): Promise<Line[]> {
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
  } catch {
    return [];
  }
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const out: Line[] = [];
  for (const f of files) {
    if (f.slice(0, 10) < since) continue;
    const text = await readFile(join(dir, f), "utf8");
    for (const l of text.split("\n")) {
      if (l.trim() === "") continue;
      try {
        const o = JSON.parse(l) as Line;
        if (typeof o.ts === "string" && typeof o.kind === "string") out.push(o);
      } catch {}
    }
  }
  return out;
}

/** The summary text for `lines`. */
export function summarise(lines: readonly Line[]): string {
  if (lines.length === 0) return "no log lines in this period";
  const out: string[] = [];
  const first = lines[0]?.ts ?? "";
  const last = lines.at(-1)?.ts ?? "";
  out.push(`${lines.length} lines, ${first.slice(0, 16)} to ${last.slice(0, 16)} (UTC)`);

  const starts = lines.filter((l) => l.kind === "process_start");
  const byCommand = new Map<string, number>();
  for (const s of starts) byCommand.set(str(s.command), (byCommand.get(str(s.command)) ?? 0) + 1);
  out.push(
    "",
    `processes: ${starts.length} (${[...byCommand].map(([c, n]) => `${c} ${n}`).join(", ")})`,
  );
  const crashes = lines.filter((l) => l.kind === "process_crash" || l.kind === "process_error");
  const signals = lines.filter((l) => l.kind === "process_signal");
  if (crashes.length > 0 || signals.length > 0) {
    out.push(`  crashes or fatal errors: ${crashes.length}, ended by a signal: ${signals.length}`);
    for (const c of crashes.slice(-5)) {
      const e = c.error as { error?: unknown; code?: unknown } | undefined;
      out.push(
        `  ${c.ts.slice(0, 16)} ${c.kind}: ${oneLine(`${str(e?.code)} ${str(e?.error)}`, 160)}`,
      );
    }
  }

  const calls = lines.filter((l) => l.kind === "model_call");
  if (calls.length > 0) {
    out.push("", "model calls:");
    const models = new Map<string, Line[]>();
    for (const c of calls) {
      const k = `${str(c.provider)}:${str(c.model)}`;
      models.set(k, [...(models.get(k) ?? []), c]);
    }
    for (const [m, cs] of models) {
      const ms = cs.map((c) => num(c.ms));
      const failed = cs.filter((c) => c.ok === false);
      const first = cs.map((c) => num(c.firstChunkMs)).filter((x) => x > 0);
      const inTok = cs.reduce((n, c) => n + num(c.inputTokens), 0);
      const outTok = cs.reduce((n, c) => n + num(c.outputTokens), 0);
      const cut = cs.filter((c) => c.stopReason === "length").length;
      out.push(
        `  ${m}: ${cs.length} calls, ${secs(ms.reduce((a, b) => a + b, 0))} total, median ${secs(pct(ms, 50))}, p95 ${secs(pct(ms, 95))}, slowest ${secs(Math.max(...ms))}; ${inTok} in / ${outTok} out tokens${first.length ? `; first output median ${secs(pct(first, 50))}` : ""}${cut ? `; ${cut} cut off at the output limit` : ""}`,
      );
      if (failed.length > 0) {
        const codes = new Map<string, number>();
        for (const f of failed) {
          const code = str((f.error as { code?: unknown } | undefined)?.code) || "error";
          codes.set(code, (codes.get(code) ?? 0) + 1);
        }
        out.push(
          `    failed: ${failed.length} (${[...codes].map(([c, n]) => `${c} ${n}`).join(", ")})`,
        );
      }
    }
  }

  const tools = lines.filter((l) => l.kind === "tool_exec");
  if (tools.length > 0) {
    out.push("", "tools:");
    const by = new Map<string, Line[]>();
    for (const t of tools) by.set(str(t.tool), [...(by.get(str(t.tool)) ?? []), t]);
    for (const [t, ts] of [...by].sort((a, b) => b[1].length - a[1].length)) {
      const ms = ts.map((x) => num(x.ms));
      const errs = ts.filter((x) => x.isError === true).length;
      out.push(
        `  ${t}: ${ts.length}, median ${secs(pct(ms, 50))}, slowest ${secs(Math.max(...ms))}${errs ? `, ${errs} errors` : ""}`,
      );
    }
  }

  const runs = lines.filter((l) => l.kind === "run");
  const abandoned = lines.filter((l) => l.kind === "run_abandoned");
  if (runs.length > 0 || abandoned.length > 0) {
    out.push("", "runs:");
    const status = new Map<string, number>();
    for (const r of runs) {
      const k =
        r.ok === false ? "threw" : `${str(r.status)}${r.reason ? ` (${str(r.reason)})` : ""}`;
      status.set(k, (status.get(k) ?? 0) + 1);
    }
    out.push(`  ${runs.length} finished: ${[...status].map(([k, n]) => `${k} ${n}`).join(", ")}`);
    if (runs.length > 0) {
      const ms = runs.map((r) => num(r.ms));
      out.push(`  duration median ${secs(pct(ms, 50))}, longest ${secs(Math.max(...ms))}`);
    }
    if (abandoned.length > 0) out.push(`  abandoned (process ended mid-run): ${abandoned.length}`);
    const stages = new Map<string, number[]>();
    const open = new Map<string, number>();
    for (const e of lines.filter((l) => l.kind === "run_event")) {
      const key = `${str(e.runId)} ${str(e.stage)}`;
      if (e.type === "stage_start") open.set(key, Date.parse(e.ts));
      if (e.type === "stage_end" && open.has(key)) {
        const d = Date.parse(e.ts) - (open.get(key) as number);
        stages.set(str(e.stage), [...(stages.get(str(e.stage)) ?? []), d]);
        open.delete(key);
      }
    }
    for (const [s, ds] of stages) {
      out.push(
        `  stage ${s}: ${ds.length}, median ${secs(pct(ds, 50))}, longest ${secs(Math.max(...ds))}`,
      );
    }
  }

  const turns = lines.filter((l) => l.kind === "chat_turn");
  if (turns.length > 0) {
    const ms = turns.map((t) => num(t.ms));
    const failed = turns.filter((t) => t.ok === false).length;
    const proposals = turns.filter((t) => t.proposal !== undefined).length;
    out.push(
      "",
      `chat: ${turns.length} turns, median ${secs(pct(ms, 50))}, slowest ${secs(Math.max(...ms))}, ${proposals} proposals${failed ? `, ${failed} failed` : ""}`,
    );
    const answers = new Map<string, number>();
    for (const p of lines.filter((l) => l.kind === "ui_proposal")) {
      answers.set(str(p.answer), (answers.get(str(p.answer)) ?? 0) + 1);
    }
    if (answers.size > 0) {
      out.push(`  proposal answers: ${[...answers].map(([a, n]) => `${a} ${n}`).join(", ")}`);
    }
    const compactions = lines.filter((l) => l.kind === "chat_event" && l.type === "compaction");
    const failedC = compactions.filter((c) => c.phase === "failed").length;
    const doneC = compactions.filter((c) => c.phase === "done").length;
    if (doneC + failedC > 0) out.push(`  compactions: ${doneC} done, ${failedC} failed`);
  }

  const execs = lines.filter((l) => l.kind === "sandbox_exec");
  if (execs.length > 0) {
    const ms = execs.map((e) => num(e.ms));
    const timedOut = execs.filter((e) => e.timedOut === true).length;
    out.push(
      "",
      `sandbox commands: ${execs.length}, median ${secs(pct(ms, 50))}, slowest ${secs(Math.max(...ms))}${timedOut ? `, ${timedOut} timed out` : ""}`,
    );
  }
  const commands = new Map<string, number>();
  for (const c of lines.filter((l) => l.kind === "ui_command")) {
    commands.set(str(c.command), (commands.get(str(c.command)) ?? 0) + 1);
  }
  if (commands.size > 0) {
    out.push(
      "",
      `slash commands: ${[...commands]
        .sort((a, b) => b[1] - a[1])
        .map(([c, n]) => `/${c} ${n}`)
        .join(", ")}`,
    );
  }
  return out.join("\n");
}

/** `rewire logs`. Returns the exit code. */
export async function logsCommand(
  o: { days?: string | undefined; path: boolean },
  io: { stdout: { write(s: string): unknown }; env: NodeJS.ProcessEnv },
): Promise<number> {
  const dir = logDir(io.env);
  if (o.path) {
    io.stdout.write(`${dir}\n`);
    return 0;
  }
  const days = o.days === undefined ? 7 : Number(o.days);
  if (!Number.isInteger(days) || days < 1 || days > 30) {
    throw new RewireError("usage", "--days is a whole number from 1 to 30");
  }
  const lines = await readLogLines(dir, days);
  io.stdout.write(`${summarise(lines)}\n`);
  return 0;
}
