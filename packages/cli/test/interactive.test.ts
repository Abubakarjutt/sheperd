import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  type Activity,
  ARM_MS,
  ctrlC,
  IDLE_WARNING,
  Interrupter,
  RUN_WARNING,
  SAME_PRESS_MS,
} from "../src/interactive.js";

function machine(activity: Activity = "idle") {
  const calls: string[] = [];
  const state = { activity };
  const m = new Interrupter({
    activity: () => state.activity,
    abortRun: () => calls.push("abort_run"),
    abortTurn: () => calls.push("abort_turn"),
    exit: (code) => calls.push(`exit ${code}`),
    notify: (text) => calls.push(`warn ${text}`),
  });
  return { m, calls, state };
}

describe("Ctrl-C state machine (fake timers)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => vi.useRealTimers());

  test("idle: the first press warns, a second within the window exits 0", () => {
    const { m, calls } = machine("idle");
    m.press("key");
    expect(calls).toEqual([`warn ${IDLE_WARNING}`]);
    vi.advanceTimersByTime(ARM_MS - 1);
    m.press("key");
    expect(calls.at(-1)).toBe("exit 0");
  });

  test("a run: one stray press never aborts it; a second aborts; a third force-quits", () => {
    const { m, calls } = machine("run");
    m.press("key");
    expect(calls).toEqual([`warn ${RUN_WARNING}`]);
    vi.advanceTimersByTime(500);
    m.press("key");
    expect(calls).toEqual([`warn ${RUN_WARNING}`, "abort_run"]);
    vi.advanceTimersByTime(500);
    m.press("key");
    expect(calls.at(-1)).toBe("exit 130");
  });

  test("a second press after the window is a fresh first press", () => {
    const { m, calls } = machine("run");
    m.press("key");
    vi.advanceTimersByTime(ARM_MS + 1);
    m.press("key");
    expect(calls).toEqual([`warn ${RUN_WARNING}`, `warn ${RUN_WARNING}`]);
  });

  test("a chat turn in flight (also during a run) is aborted at once", () => {
    const { m, calls, state } = machine("turn");
    m.press("key");
    expect(calls).toEqual(["abort_turn"]);
    state.activity = "run"; // the turn ended; the run goes on
    vi.advanceTimersByTime(200);
    m.press("key");
    expect(calls).toEqual(["abort_turn", `warn ${RUN_WARNING}`]);
  });

  test("one press seen as both the Ink key and SIGINT counts once", () => {
    const { m, calls } = machine("run");
    m.press("key");
    vi.advanceTimersByTime(SAME_PRESS_MS - 10);
    expect(m.press("signal").kind).toBe("duplicate");
    expect(calls).toEqual([`warn ${RUN_WARNING}`]);
    vi.advanceTimersByTime(300);
    m.press("key");
    expect(calls).toEqual([`warn ${RUN_WARNING}`, "abort_run"]);
  });

  test("two presses from the same source are never deduplicated", () => {
    const { m, calls } = machine("run");
    m.press("signal");
    m.press("signal");
    expect(calls).toEqual([`warn ${RUN_WARNING}`, "abort_run"]);
  });

  test("the pure transition keeps the memo on a duplicate", () => {
    const first = ctrlC(undefined, "idle", "signal", 10);
    expect(first.action).toEqual({ kind: "warn", text: IDLE_WARNING });
    const dup = ctrlC(first.memo, "idle", "key", 20);
    expect(dup.action.kind).toBe("duplicate");
    expect(dup.memo).toEqual(first.memo);
  });
});
