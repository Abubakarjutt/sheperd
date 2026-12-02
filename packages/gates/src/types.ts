import type { Contract, FrozenTestManifest, GateResult, SlopCategory } from "@rewire/core";
import type { TsPack } from "@rewire/pack-typescript";
import type { Policy } from "@rewire/policy";
import type { SandboxClient } from "@rewire/sandbox";

export type GateContext = {
  worktree: string;
  baseRef: string;
  client: SandboxClient;
  /**
   * Client for the `verify-registry` profile (the only network exception). Optional: gates that
   * need the network (audit) return an error when it is absent.
   */
  registryClient?: SandboxClient;
  /**
   * Client for the `implementer` profile, used only for `checkPath(…, "write")` by the
   * frozen-tests gate's protected-paths check (R37). Optional: the gate builds its own from
   * `profileFor("implementer", …)` when absent.
   */
  implementerClient?: SandboxClient;
  pack: TsPack;
  policy: Policy;
  manifest?: FrozenTestManifest;
  contract?: Contract;
  scratch: string;
  /** Run id stamped on emitted gate_result events. */
  runId: string;
  /** Stage name stamped on emitted gate_result events. */
  stage: string;
  /**
   * Aborted when the gate times out. Gate implementations MUST honor it
   * (stop work, kill children): a gate that ignores it keeps running in the
   * background after the runner has already recorded it as an error.
   * When passed in by the caller and aborted, remaining gates are recorded
   * as errors ("aborted") without running.
   */
  signal?: AbortSignal;
  /**
   * Epoch ms by which the gate must be done. Set by the runner when the gate starts, so child
   * processes are bounded by the same clock as the runner's timeout.
   */
  deadline?: number;
  /**
   * What each gate found at the base commit (the run's `baseRef`), by gate name. A gate with an
   * entry fails only on findings that are not in it (new failing tests, new diagnostics); the
   * pre-existing ones go into its details as context. Absent: the gate judges the whole tree.
   */
  baseline?: Readonly<Record<string, GateBaseline>>;
};

/**
 * A gate's findings at the base commit, computed by `Gate.baseline` in a checkout of that
 * commit. `keys` are the gate's own comparison keys (multiset); `failed` says the base run did
 * not pass (a non-zero exit with nothing parseable still counts).
 */
export type GateBaseline = { keys: string[]; failed: boolean };

export type GateOutput = Omit<GateResult, "durationMs" | "gate" | "category">;

export interface Gate {
  name: string;
  category: SlopCategory;
  run(ctx: GateContext): Promise<GateOutput>;
  /**
   * Optional: run the gate's check in `ctx.worktree`, a clean checkout of the base commit, and
   * return what it found. Returns undefined when the base cannot be judged (the gate then
   * judges the whole tree, as without a baseline).
   */
  baseline?(ctx: GateContext): Promise<GateBaseline | undefined>;
}
