import type { RunEvent } from "@rewire/core";
import { describe, expect, test } from "vitest";
import {
  detailCodes,
  type EscalationReport,
  failureReport,
  parseFailureReport,
  type RoleRouting,
  renderFailureReport,
  wantsFailureReport,
} from "../src/index.js";

const ref = { provider: "ollama", model: "qwen3.8:27b-mlx" } as const;
const routing = {
  spec: ref,
  "test-writer": ref,
  implementer: ref,
  reviewer: { provider: "ollama", model: "inkling-2-mini" },
  verifier: { provider: "ollama", model: "inkling-2-mini" },
  independence: "cross-family",
} as unknown as RoleRouting;
const ts = (s: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, s)).toISOString();
const base = { runId: "r1" };
const events: RunEvent[] = [
  {
    ...base,
    ts: ts(0),
    type: "run_start",
    task: "SECRET TASK TEXT about payroll",
    repo: "/private/acme",
  },
  { ...base, ts: ts(1), type: "stage_start", stage: "implementer" },
  {
    ...base,
    ts: ts(2),
    type: "model_retry",
    role: "implementer",
    attempt: 1,
    code: "ollama_timeout",
    delayMs: 10000,
  },
  {
    ...base,
    ts: ts(3),
    type: "context_cleared",
    stage: "implementer",
    cleared: 3,
    limit: 27000,
    reason: "limit",
  },
  {
    ...base,
    ts: ts(4),
    type: "tool_call",
    stage: "implementer",
    tool: "read",
    isError: true,
    summary: "read src/payroll.ts",
  },
  { ...base, ts: ts(61), type: "stage_end", stage: "implementer", ok: false },
];
const esc: EscalationReport = {
  reason: "stage_error",
  tried: ["round 1: implementer done; score 10"],
  unresolved: [],
  hypothesis: "The model timed out reading a large prompt.",
  question: "Raise the timeout or use a faster model?",
  details: [
    "implementer: ollama_timeout: Ollama chat request timed out: no output within 900s (key sk-ant-abcdef1234567890XYZ)",
  ],
};

describe("failure report (#47)", () => {
  test("names what failed, a likely cause, the timeline and versions; never the task", () => {
    const r = failureReport({
      runId: "r1",
      escalation: esc,
      events,
      routing,
      stage: "implementer",
    });
    expect(r.title).toBe("[run failure] ollama_timeout in implementer (stage_error)");
    expect(r.body).toContain("- error codes: `ollama_timeout`");
    expect(r.body).toContain("The model did not answer within the reply timeout");
    expect(r.body).toContain("| implementer | 60 | false |");
    expect(r.body).toContain("retry 1 of implementer: `ollama_timeout`, paused 10s");
    expect(r.body).toContain("implementer: cleared 3 tool outputs (limit, 27000 tokens)");
    expect(r.body).toContain("tool calls: 1 (1 errors); model retries: 1; context clearings: 1");
    expect(r.body).toContain("  - implementer: `ollama:qwen3.8:27b-mlx`");
    expect(r.body).not.toContain("SECRET TASK TEXT");
    expect(r.body).not.toContain("/private/acme");
    expect(r.body).not.toContain("sk-ant-abcdef1234567890XYZ");
    expect(r.body).toContain(
      "_Not included: the task, the contract, file contents. The diagnosis, question and details are the run's own text (often model-written, redacted): read them before filing._",
    );
  });

  test("round-trips through the file", () => {
    const r = failureReport({
      runId: "r1",
      escalation: esc,
      events,
      routing,
      stage: "implementer",
    });
    expect(parseFailureReport(renderFailureReport(r))).toEqual(r);
  });

  test("the user's own choices are not failures", () => {
    for (const reason of ["stopped_by_user", "interrupted", "clarification_required"] as const) {
      expect(wantsFailureReport({ ...esc, reason })).toBe(false);
    }
    for (const reason of ["stage_error", "budget", "no_progress", "review_incomplete"] as const) {
      expect(wantsFailureReport({ ...esc, reason })).toBe(true);
    }
  });

  test("codes come from `stage: code: message` details only", () => {
    expect(detailCodes(["spec: provider_error: x", "free text", "gates: tsc failed: y"])).toEqual([
      "provider_error",
    ]);
  });
});
