import { RewireError } from "@rewire/core";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { errorEntry } from "../src/app.js";
import { duration, progressLine, QUIET_AFTER_MS } from "../src/board-view.js";
import { Transcript } from "../src/transcript.js";

describe("run progress line", () => {
  const t0 = 1_000_000;
  it("shows the stage's elapsed time, and how long nothing was heard", () => {
    const a = { stage: "implement", since: t0, last: t0 + 5_000 };
    expect(progressLine(a, t0 + 65_000, undefined)).toBe(
      "implement · 1m 05s · no activity for 1m 00s (a model call can take minutes)",
    );
    expect(progressLine(a, t0 + 5_000 + QUIET_AFTER_MS - 1, undefined)).toBe("implement · 34s");
    expect(progressLine({ last: t0 }, t0, undefined)).toBe("starting");
  });

  it("says what the run waits for: the spec's clarification or a checkpoint", () => {
    const a = { stage: "spec", since: t0, last: t0 };
    expect(progressLine(a, t0 + 2_000, { kind: "clarify", questions: ["q"] })).toBe(
      "spec · 2s · waiting for your answer below",
    );
    expect(duration(3_725_000)).toBe("62m 05s");
  });
});

describe("error entries", () => {
  it("keep the RewireError hint and wrap instead of cutting the message", () => {
    const e = errorEntry(new RewireError("dirty_tree", "x ".repeat(40), "commit or stash first"));
    expect(e).toMatchObject({ kind: "error", code: "dirty_tree", hint: "commit or stash first" });
    const v = render(<Transcript entries={[e]} />);
    const f = v.lastFrame() ?? "";
    expect(f).toContain("commit or stash first");
    expect(f).not.toContain("…");
    v.unmount();
  });
});
