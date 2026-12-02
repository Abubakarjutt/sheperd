import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { BIOME_CONFIGS, ESLINT_CONFIGS } from "@rewire/pack-typescript";
import {
  type Diagnostic,
  diagKey,
  diagText,
  MAX_DIAGNOSTICS,
  newEntries,
  parseLint,
} from "../findings.js";
import type { Gate, GateBaseline, GateContext, GateOutput } from "../types.js";
import { baseFileList, baseText, ENV_BIN, GateExec, localBin } from "./shared.js";

const MAX_LINES = 50;

const err = (summary: string): GateOutput => ({ status: "error", summary, details: null });
const fail = (summary: string, details: unknown = null): GateOutput => ({
  status: "fail",
  summary,
  details,
});

function lintScript(text: string): string | undefined {
  try {
    const s = (JSON.parse(text) as { scripts?: { lint?: unknown } }).scripts?.lint;
    return typeof s === "string" ? s : undefined;
  } catch {
    return undefined;
  }
}

/** The lint command as it existed at baseRef (same detection order as the pack), or null. */
async function baselineLint(
  ctx: GateContext,
  g: GateExec,
): Promise<{ cmd: string[] | null; script?: string }> {
  const files = await baseFileList(ctx, g);
  if (files.includes("package.json")) {
    const script = lintScript(await baseText(ctx, g, "package.json"));
    if (script !== undefined) return { cmd: [ctx.pack.packageManager, "run", "lint"], script };
  }
  if (files.some((f) => BIOME_CONFIGS.includes(f))) return { cmd: ["npx", "biome", "check", "."] };
  if (files.some((f) => ESLINT_CONFIGS.includes(f))) {
    return { cmd: ["npx", "eslint", "."] };
  }
  return { cmd: null };
}

/**
 * `next lint` keeps an ESLint cache in `.next/cache`, which the read-only verify sandbox cannot
 * write: the script gets `--no-cache` (after `--` for npm, which otherwise eats the flag).
 */
const NEXT_LINT_RE = /^\s*next\s+lint\b/;
export function nextLintArgs(pm: string, script: string | undefined): string[] {
  if (script === undefined || !NEXT_LINT_RE.test(script) || script.includes("&&")) return [];
  return pm === "npm" ? ["--", "--no-cache"] : ["--no-cache"];
}

type Ran = { exitCode: number; stdout: string; stderr: string; notes: string[] };

/** Decide the command (from baseRef) and run it; a GateOutput when there is nothing to run. */
async function check(ctx: GateContext): Promise<GateOutput | Ran> {
  const g = new GateExec(ctx);
  let base: Awaited<ReturnType<typeof baselineLint>>;
  try {
    base = await baselineLint(ctx, g);
  } catch (e) {
    return err(
      `cannot read lint config at ${ctx.baseRef}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  // A linter that existed at baseRef cannot be removed or weakened: the command and the lint
  // script come from baseRef, never from the (implementer-writable) worktree.
  let cmd = ctx.pack.lintCommand;
  const notes: string[] = [];
  if (base.cmd !== null) {
    if (cmd === null) return fail(`a linter existed at ${ctx.baseRef} but none is configured now`);
    cmd = base.cmd;
    if (base.script !== undefined) {
      let now: string | undefined;
      try {
        now = lintScript(await readFile(join(ctx.worktree, "package.json"), "utf8"));
      } catch {
        now = undefined;
      }
      if (now !== base.script) {
        return fail(`lint script differs from baseRef (${ctx.baseRef})`, {
          baseline: base.script,
          now,
        });
      }
      const extra = nextLintArgs(ctx.pack.packageManager, base.script);
      if (extra.length > 0) {
        cmd = [...cmd, ...extra];
        notes.push("next lint runs with --no-cache (.next/cache is read-only to the gates)");
      }
    }
  }
  if (cmd === null) return { status: "pass", summary: "no linter configured", details: null };
  let argv = [...cmd];
  if (argv[0] === "npx") {
    // Local .bin first; never npx, which may download.
    const bin = argv.slice(1).find((a) => !a.startsWith("-"));
    const idx = bin === undefined ? -1 : argv.indexOf(bin);
    const local = bin === undefined ? undefined : localBin(ctx.worktree, bin);
    if (!local) {
      return err(
        `${bin ?? "linter"} not installed in project — run ${ctx.pack.packageManager} install`,
      );
    }
    argv = [local, ...argv.slice(idx + 1)];
  }
  // No telemetry calls or prompts from Next.js tooling inside the sandbox.
  const r = await g.exec([ENV_BIN, "NEXT_TELEMETRY_DISABLED=1", ...argv]);
  if (r.timedOut) return err("lint timed out");
  return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, notes };
}

async function parsed(
  ctx: GateContext,
  r: Ran,
): Promise<{ diagnostics: Diagnostic[]; other: string[] }> {
  const roots = [ctx.worktree, await realpath(ctx.worktree).catch(() => ctx.worktree)];
  return parseLint(`${r.stdout}\n${r.stderr}`, roots);
}

const isRan = (x: GateOutput | Ran): x is Ran => "exitCode" in x && !("status" in x);

export const lintGate: Gate = {
  name: "lint",
  category: "broken",
  async run(ctx) {
    const r = await check(ctx);
    if (!isRan(r)) return r;
    const notes = r.notes.length > 0 ? { notes: r.notes } : {};
    if (r.exitCode === 0) {
      return { status: "pass", summary: "lint clean", details: r.notes.length ? notes : null };
    }
    const lines = `${r.stdout}\n${r.stderr}`
      .split("\n")
      .map((l) => l.trimEnd())
      .filter((l) => l !== "");
    const { diagnostics, other } = await parsed(ctx, r);
    const base = ctx.baseline?.lint;
    const fresh = base ? newEntries(diagnostics, base.keys, diagKey) : diagnostics;
    const preexisting = diagnostics.filter((d) => !fresh.includes(d));
    const pre =
      preexisting.length > 0
        ? {
            preexistingCount: preexisting.length,
            preexisting: preexisting.slice(0, MAX_DIAGNOSTICS).map(diagText),
          }
        : {};
    if (base?.failed) {
      // Unparsed output is compared line by line (digits normalized); new lines are new problems.
      const freshOther = newEntries(other, base.keys, (l) => `raw|${l}`);
      if (fresh.length === 0 && freshOther.length === 0) {
        return {
          status: "pass",
          summary: `lint: no new problems (${preexisting.length} pre-existing at ${ctx.baseRef.slice(0, 12)})`,
          details: { exitCode: r.exitCode, ...pre, ...notes },
        };
      }
    }
    const shown = fresh.slice(0, 3).map(diagText);
    return fail(
      fresh.length > 0
        ? `lint: ${fresh.length} ${base ? "new " : ""}problem(s): ${shown.join("; ")}${fresh.length > 3 ? "; …" : ""}`
        : `lint exited ${r.exitCode}`,
      {
        exitCode: r.exitCode,
        diagnostics: fresh.slice(0, MAX_DIAGNOSTICS).map((d) => ({ ...d })),
        output: lines.slice(0, MAX_LINES),
        ...pre,
        ...notes,
      },
    );
  },
  async baseline(ctx): Promise<GateBaseline | undefined> {
    const r = await check(ctx);
    if (!isRan(r)) return r.status === "pass" ? { keys: [], failed: false } : undefined;
    const { diagnostics, other } = await parsed(ctx, r);
    return {
      keys: [...diagnostics.map(diagKey), ...other.map((l) => `raw|${l}`)],
      failed: r.exitCode !== 0,
    };
  },
};
