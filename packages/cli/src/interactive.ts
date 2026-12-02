import { RewireError } from "@rewire/core";

/**
 * Ctrl-C in the interactive TUI: one pure state machine, fed by both Ink's Ctrl-C key (raw mode
 * turns the key into input, not SIGINT) and `process.on("SIGINT")` (a signal from outside, or a
 * press while no Ink tree holds raw mode).
 *
 * A stray press must never throw away a long run or quit the session (seen live: one Ctrl-C lost
 * 78 minutes of a run), so the costly actions take a second press within {@link ARM_MS}:
 *
 * - a chat turn is in flight (also during a run): abort the turn, at once (cheap to redo);
 * - a run is active: the first press warns, a second aborts the run, a third (the run is slow
 *   to stop) force-quits with 130;
 * - idle: the first press warns, a second exits 0.
 *
 * One physical press never counts twice: a press from the other source within
 * {@link SAME_PRESS_MS} of the previous press is the same press seen twice, and is ignored.
 */

/** A second press within this many ms of an armed first press acts. */
export const ARM_MS = 3000;
/** A press from the other source this close to the previous one is the same press. */
export const SAME_PRESS_MS = 50;

export const RUN_WARNING = "press Ctrl-C again to stop the run (its work so far is discarded)";
export const IDLE_WARNING = "press Ctrl-C again to quit";

/** What a Ctrl-C would interrupt now. */
export type Activity = "run" | "turn" | "idle";
export type PressSource = "key" | "signal";
export type CtrlCAction =
  | { kind: "abort_run" }
  | { kind: "abort_turn" }
  | { kind: "exit"; code: 0 | 130 }
  | { kind: "warn"; text: string }
  | { kind: "duplicate" };
/** The previous counted press, and what a next press within ARM_MS would do. */
export type CtrlCMemo =
  | { at: number; source: PressSource; armed?: "run" | "idle" | "aborted" }
  | undefined;

/** The pure transition: what this press does, and the memo for the next one. */
export function ctrlC(
  memo: CtrlCMemo,
  activity: Activity,
  source: PressSource,
  now: number,
): { action: CtrlCAction; memo: CtrlCMemo } {
  let armed: NonNullable<CtrlCMemo>["armed"];
  if (memo !== undefined) {
    const since = now - memo.at;
    if (memo.source !== source && since >= 0 && since < SAME_PRESS_MS) {
      return { action: { kind: "duplicate" }, memo };
    }
    if (since >= 0 && since <= ARM_MS) armed = memo.armed;
  }
  const at = { at: now, source };
  if (activity === "turn") return { action: { kind: "abort_turn" }, memo: at };
  if (activity === "run") {
    if (armed === "run")
      return { action: { kind: "abort_run" }, memo: { ...at, armed: "aborted" } };
    if (armed === "aborted") return { action: { kind: "exit", code: 130 }, memo: at };
    return { action: { kind: "warn", text: RUN_WARNING }, memo: { ...at, armed: "run" } };
  }
  if (armed === "idle") return { action: { kind: "exit", code: 0 }, memo: at };
  return { action: { kind: "warn", text: IDLE_WARNING }, memo: { ...at, armed: "idle" } };
}

export type InterruptDeps = {
  activity: () => Activity;
  abortRun: () => void;
  abortTurn: () => void;
  exit: (code: 0 | 130) => void;
  /** Shows a warning (a first press armed a second one). */
  notify?: (text: string) => void;
  /** Default `Date.now` (fake timers mock it). */
  now?: () => number;
};

/** Holds the memo and applies each press's action. */
export class Interrupter {
  private memo: CtrlCMemo;
  constructor(private readonly deps: InterruptDeps) {}

  press(source: PressSource): CtrlCAction {
    const r = ctrlC(this.memo, this.deps.activity(), source, (this.deps.now ?? Date.now)());
    this.memo = r.memo;
    const a = r.action;
    if (a.kind === "abort_run") this.deps.abortRun();
    else if (a.kind === "abort_turn") this.deps.abortTurn();
    else if (a.kind === "exit") this.deps.exit(a.code);
    else if (a.kind === "warn") this.deps.notify?.(a.text);
    return a;
  }
}

/** Both stdin and stdout are terminals: the only case the TUI opens in. */
export const isInteractive = (io: { stdin: { isTTY?: boolean }; stdout: { isTTY?: boolean } }) =>
  io.stdin.isTTY === true && io.stdout.isTTY === true;

export const tuiRequiresTty = (): RewireError =>
  new RewireError(
    "tui_requires_tty",
    "the interactive session needs a terminal: stdin and stdout must both be TTYs",
    'for scripts use rewire run "<task>" --headless',
  );
