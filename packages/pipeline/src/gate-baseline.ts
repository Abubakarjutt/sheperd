import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Gate, GateBaseline, GateContext } from "@rewire/gates";
import type { TsPack } from "@rewire/pack-typescript";
import type { Policy } from "@rewire/policy";
import {
  type CapabilityProfile,
  createDetachedWorktree,
  profileFor,
  removeWorktree,
  type SandboxClient,
} from "@rewire/sandbox";
import { z } from "zod";
import { linkNodeModules } from "./node-modules-guard.js";

/** Bump when a gate's baseline keys change meaning, so old cache entries are not reused. */
export const BASELINE_VERSION = 1;

const Cached = z.object({
  version: z.literal(BASELINE_VERSION),
  key: z.string(),
  baseline: z.object({ keys: z.array(z.string()), failed: z.boolean() }),
});

/**
 * What each baseline-capable gate finds at the base commit, so the gates fail only on new
 * problems (design: a pre-existing failing test, lint error or type error must not fail every
 * run forever). Computed once per base commit in a detached checkout of it (sharing the repo's
 * node_modules, as the run's worktree does) under the verify profile, and cached in
 * `.rewire/cache/baselines/<commit>/<gate>.json` (a run artifact: never part of `dirty_tree`,
 * and a protected path no agent stage can write). The cache key covers the policy settings
 * that change what a gate runs. A gate whose base run fails to give a result has no baseline:
 * it then judges the whole tree, as before.
 */
export async function gateBaselines(o: {
  repo: string;
  runId: string;
  head: string;
  policy: Policy;
  pack: TsPack;
  gates: Gate[];
  build: (profile: CapabilityProfile) => SandboxClient;
  signal?: AbortSignal;
  onNote?: (note: string) => void;
}): Promise<Record<string, GateBaseline>> {
  const out: Record<string, GateBaseline> = {};
  const capable = o.gates.filter((g) => typeof g.baseline === "function");
  if (capable.length === 0 || !/^[0-9a-f]{40}$/.test(o.head)) return out;
  const dir = join(o.repo, ".rewire", "cache", "baselines", o.head);
  const key = createHash("sha256")
    .update(
      JSON.stringify({
        testGlobs: o.policy.testGlobs,
        testGateExclude: o.policy.testGateExclude ?? [],
        runner: o.pack.testRunner,
        pm: o.pack.packageManager,
      }),
    )
    .digest("hex");
  const missing: Gate[] = [];
  for (const g of capable) {
    try {
      const c = Cached.parse(JSON.parse(await readFile(join(dir, `${safe(g.name)}.json`), "utf8")));
      if (c.key === key) {
        out[g.name] = c.baseline;
        continue;
      }
    } catch {
      // absent or unusable: compute it
    }
    missing.push(g);
  }
  if (missing.length === 0) return out;

  let wt: string | undefined;
  const owned: SandboxClient[] = [];
  try {
    wt = await createDetachedWorktree(o.repo, `${o.runId}-base`, o.head);
    await linkNodeModules(o.repo, wt);
    for (const g of missing) {
      if (o.signal?.aborted) break;
      const scratch = await realpath(await mkdtemp(join(tmpdir(), "rewire-baseline-")));
      try {
        const client = o.build(profileFor("verify", wt, o.policy, scratch));
        owned.push(client);
        const ctx: GateContext = {
          worktree: wt,
          baseRef: o.head,
          client,
          pack: { ...o.pack, tsconfig: join(wt, "tsconfig.json") },
          policy: o.policy,
          scratch,
          runId: o.runId,
          stage: "baseline",
          deadline: Date.now() + o.policy.gateTimeoutMs,
          ...(o.signal ? { signal: o.signal } : {}),
        };
        const b = await withTimeout(
          (g.baseline as NonNullable<Gate["baseline"]>).call(g, ctx),
          o.policy.gateTimeoutMs,
        );
        if (b === undefined) {
          o.onNote?.(`${g.name}: no baseline at ${o.head.slice(0, 12)} (judged on the whole tree)`);
          continue;
        }
        out[g.name] = b;
        await mkdir(dir, { recursive: true });
        const file = join(dir, `${safe(g.name)}.json`);
        const tmp = `${file}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify({ version: BASELINE_VERSION, key, baseline: b }));
        await rename(tmp, file);
      } catch (e) {
        o.onNote?.(
          `${g.name}: baseline failed (${e instanceof Error ? e.message : String(e)}); judged on the whole tree`,
        );
      } finally {
        await rm(scratch, { recursive: true, force: true }).catch(() => {});
      }
    }
  } catch (e) {
    o.onNote?.(
      `no baseline checkout at ${o.head.slice(0, 12)}: ${e instanceof Error ? e.message : String(e)}`,
    );
  } finally {
    for (const c of owned) {
      try {
        c.dispose();
      } catch {
        // keep disposing
      }
    }
    if (wt !== undefined) await removeWorktree(o.repo, wt).catch(() => undefined);
  }
  return out;
}

const safe = (name: string): string => name.replace(/[^a-z0-9-]/gi, "_");

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<undefined>((res) => {
    timer = setTimeout(() => res(undefined), ms);
  });
  try {
    return await Promise.race([p, t]);
  } finally {
    clearTimeout(timer);
  }
}
