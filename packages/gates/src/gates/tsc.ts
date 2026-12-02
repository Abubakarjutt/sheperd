import { access, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  type Diagnostic,
  diagKey,
  diagText,
  MAX_DIAGNOSTICS,
  newEntries,
  normalizeLine,
  parseTsc,
} from "../findings.js";
import type { Gate, GateBaseline, GateContext, GateOutput } from "../types.js";
import { GateExec, localBin } from "./shared.js";

const MAX_LINES = 50;
/** Solution configs (`"files": []` plus `references`) are followed this deep. */
const MAX_REF_DEPTH = 3;

type ShownConfig = {
  compilerOptions?: { composite?: unknown; incremental?: unknown };
  files?: string[];
  include?: string[];
  references?: Array<{ path?: unknown }>;
};

type Checked =
  | { kind: "error"; out: GateOutput }
  | {
      kind: "ran";
      exitCode: number;
      diagnostics: Diagnostic[];
      /** Output lines no parser recognized (normalized), when tsc failed with no diagnostics. */
      unparsed: string[];
      lines: string[];
      projects: string[];
      notes: string[];
    };

const exists = (p: string): Promise<boolean> =>
  access(p).then(
    () => true,
    () => false,
  );

async function showConfig(
  g: GateExec,
  tsc: string,
  project: string,
): Promise<ShownConfig | undefined> {
  const r = await g.exec([tsc, "--showConfig", "-p", project]);
  if (r.timedOut || r.exitCode !== 0) return undefined;
  try {
    const v = JSON.parse(r.stdout) as unknown;
    return typeof v === "object" && v !== null ? (v as ShownConfig) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The tsconfig files to check: the root one, or, for a solution-style root (`"files": []` with
 * `references`), each referenced project (recursively, a few levels deep).
 */
async function targetsOf(
  g: GateExec,
  tsc: string,
  root: string,
): Promise<Array<{ project: string; shown: ShownConfig | undefined }>> {
  const out: Array<{ project: string; shown: ShownConfig | undefined }> = [];
  const seen = new Set<string>();
  const walk = async (project: string, depth: number): Promise<void> => {
    if (seen.has(project)) return;
    seen.add(project);
    const shown = await showConfig(g, tsc, project);
    const refs = (shown?.references ?? [])
      .map((r) => r.path)
      .filter((p): p is string => typeof p === "string");
    if (shown && (shown.files ?? []).length === 0 && refs.length > 0 && depth < MAX_REF_DEPTH) {
      const base = dirname(project);
      for (const ref of refs) {
        let p = isAbsolute(ref) ? ref : resolve(base, ref);
        if (!p.endsWith(".json")) p = join(p, "tsconfig.json");
        await walk(p, depth + 1);
      }
      return;
    }
    out.push({ project, shown });
  };
  await walk(root, 0);
  return out;
}

const NEXT_ENV = "next-env.d.ts";

/**
 * Next.js generates `next-env.d.ts` (gitignored by default), so a fresh worktree lacks it and
 * every image or font import fails to type-check. When the config lists it, the file is absent
 * and `next` is installed, the check runs through a scratch wrapper config that adds an
 * equivalent declaration file (absolute `reference path`s into the installed `next`).
 */
async function nextEnvWrapper(
  ctx: GateContext,
  project: string,
  shown: ShownConfig | undefined,
  n: number,
): Promise<string | undefined> {
  if (!shown?.include?.some((i) => i.replace(/^\.\//, "") === NEXT_ENV)) return undefined;
  const dir = dirname(project);
  if (await exists(join(dir, NEXT_ENV))) return undefined;
  const next = join(ctx.worktree, "node_modules", "next");
  const refs = ["index.d.ts", "image-types/global.d.ts"].map((f) => join(next, f));
  if (!(await exists(refs[0] as string))) return undefined;
  const present: string[] = [];
  for (const r of refs) if (await exists(r)) present.push(r);
  const env = join(ctx.scratch, `next-env-${n}.d.ts`);
  await writeFile(
    env,
    present.map((r) => `/// <reference path=${JSON.stringify(r)} />\n`).join(""),
  );
  const wrapper = join(ctx.scratch, `tsconfig.rewire-${n}.json`);
  const files = (shown.files ?? []).map((f) => (isAbsolute(f) ? f : resolve(dir, f)));
  await writeFile(
    wrapper,
    JSON.stringify({ extends: project, files: [...files, env], include: [] }, null, 2),
  );
  return wrapper;
}

async function check(ctx: GateContext): Promise<Checked> {
  const g = new GateExec(ctx);
  const tsc = localBin(ctx.worktree, "tsc");
  if (!tsc) {
    return {
      kind: "error",
      out: {
        status: "error",
        summary: `typescript not installed in project — run ${ctx.pack.packageManager} install`,
        details: null,
      },
    };
  }
  // The root tsconfig of the checkout being judged (the pack names the run worktree's).
  const rootConfig = join(ctx.worktree, "tsconfig.json");
  const targets = await targetsOf(g, tsc, rootConfig);
  const notes: string[] = [];
  if (targets.length === 0) {
    return {
      kind: "error",
      out: {
        status: "fail",
        summary: "tsc: tsconfig.json is a solution config whose references check no files",
        details: null,
      },
    };
  }
  let exitCode = 0;
  const output: string[] = [];
  const projects: string[] = [];
  let n = 0;
  for (const t of targets) {
    n++;
    if (t.shown && (t.shown.files ?? []).length === 0 && (t.shown.references ?? []).length === 0) {
      // tsc itself reports TS18003 for an include that matches nothing; say which config it was.
      notes.push(`${t.project} matches no input files`);
    }
    const wrapper = await nextEnvWrapper(ctx, t.project, t.shown, n).catch(() => undefined);
    if (wrapper)
      notes.push(`${NEXT_ENV} is absent (generated by Next.js); checked with a stand-in`);
    // The worktree is read-only to the gates: an incremental build info file must not be
    // written next to the config (TS5033). Composite projects cannot turn incremental off, so
    // theirs goes to scratch instead.
    const composite = t.shown?.compilerOptions?.composite === true;
    const incremental = composite
      ? ["--tsBuildInfoFile", join(ctx.scratch, `tsc-${n}.tsbuildinfo`)]
      : ["--incremental", "false"];
    const r = await g.exec([tsc, "--noEmit", "-p", wrapper ?? t.project, ...incremental]);
    if (r.timedOut) {
      return { kind: "error", out: { status: "error", summary: "tsc timed out", details: null } };
    }
    if (r.exitCode !== 0) exitCode = r.exitCode;
    output.push(r.stdout, r.stderr);
    projects.push(t.project);
  }
  const text = output.join("\n");
  const roots = [ctx.worktree, await realpath(ctx.worktree).catch(() => ctx.worktree)];
  const diagnostics = parseTsc(text, roots);
  const lines = text
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l !== "");
  return {
    kind: "ran",
    exitCode,
    diagnostics,
    unparsed:
      exitCode !== 0 && diagnostics.length === 0 ? lines.map((l) => normalizeLine(l, roots)) : [],
    lines,
    projects,
    notes,
  };
}

const keysOf = (c: Extract<Checked, { kind: "ran" }>): string[] => [
  ...c.diagnostics.map(diagKey),
  ...c.unparsed.map((l) => `raw|${l}`),
];

export const tscGate: Gate = {
  name: "tsc",
  category: "broken",
  async run(ctx) {
    const c = await check(ctx);
    if (c.kind === "error") return c.out;
    const notes = c.notes.length > 0 ? { notes: c.notes } : {};
    if (c.exitCode === 0 && c.diagnostics.length === 0) {
      return { status: "pass", summary: "tsc clean", details: c.notes.length > 0 ? notes : null };
    }
    const base = ctx.baseline?.tsc;
    const fresh = base ? newEntries(c.diagnostics, base.keys, diagKey) : c.diagnostics;
    const freshRaw = base ? newEntries(c.unparsed, base.keys, (l) => `raw|${l}`) : c.unparsed;
    const preexisting = c.diagnostics.filter((d) => !fresh.includes(d));
    const pre =
      preexisting.length > 0
        ? {
            preexistingCount: preexisting.length,
            preexisting: preexisting.slice(0, MAX_DIAGNOSTICS).map(diagText),
          }
        : {};
    if (base && fresh.length === 0 && freshRaw.length === 0) {
      return {
        status: "pass",
        summary: `tsc: no new diagnostics (${preexisting.length} pre-existing at ${ctx.baseRef.slice(0, 12)})`,
        details: { ...pre, ...notes },
      };
    }
    const shown = fresh.slice(0, 3).map(diagText);
    return {
      status: "fail",
      summary:
        fresh.length > 0
          ? `tsc: ${fresh.length} ${base ? "new " : ""}diagnostic(s): ${shown.join("; ")}${fresh.length > 3 ? "; …" : ""}`
          : `tsc exited ${c.exitCode} with ${c.lines.length} output line(s)`,
      details: {
        exitCode: c.exitCode,
        diagnostics: fresh.slice(0, MAX_DIAGNOSTICS).map((d) => ({ ...d })),
        ...(fresh.length === 0 ? { output: c.lines.slice(0, MAX_LINES) } : {}),
        ...pre,
        ...notes,
      },
    };
  },
  async baseline(ctx): Promise<GateBaseline | undefined> {
    const c = await check(ctx);
    if (c.kind === "error") return undefined;
    return { keys: keysOf(c), failed: c.exitCode !== 0 };
  },
};
