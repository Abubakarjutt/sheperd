import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { logsCommand, readLogLines, summarise } from "../src/logs-command.js";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test("summarises model calls, tools, runs, chat and crashes from the log", async () => {
  const state = mkdtempSync(join(tmpdir(), "rewire-logs-"));
  dirs.push(state);
  const dir = join(state, "rewire", "logs");
  const ts = new Date().toISOString();
  const lines = [
    { kind: "process_start", command: "(tui)" },
    {
      kind: "model_call",
      provider: "ollama",
      model: "q",
      ok: true,
      ms: 60_000,
      inputTokens: 100,
      outputTokens: 10,
      stopReason: "tool_use",
      firstChunkMs: 50_000,
    },
    {
      kind: "model_call",
      provider: "ollama",
      model: "q",
      ok: false,
      ms: 900_000,
      error: { code: "ollama_timeout", error: "t" },
    },
    {
      kind: "model_call",
      provider: "ollama",
      model: "v",
      ok: true,
      ms: 1000,
      stopReason: "length",
    },
    { kind: "tool_exec", tool: "read", ms: 20, isError: false },
    { kind: "tool_exec", tool: "read", ms: 40, isError: true },
    { kind: "run_event", type: "stage_start", runId: "r1", stage: "spec" },
    { kind: "run", ok: true, ms: 2_760_000, status: "escalated", reason: "clarification_required" },
    { kind: "run_abandoned", runId: "r2" },
    { kind: "chat_turn", ok: true, ms: 5000, proposal: "run" },
    { kind: "ui_proposal", answer: "no" },
    { kind: "chat_event", type: "compaction", phase: "failed" },
    { kind: "ui_command", command: "continue" },
    { kind: "process_crash", error: { error: "boom", code: "internal" } },
  ];
  const { mkdirSync } = await import("node:fs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${ts.slice(0, 10)}.jsonl`),
    `${lines.map((l) => JSON.stringify({ ts, ...l })).join("\n")}\nnot json\n`,
  );
  const read = await readLogLines(dir, 7);
  expect(read).toHaveLength(lines.length);
  const text = summarise(read);
  expect(text).toContain("ollama:q: 2 calls");
  expect(text).toContain("failed: 1 (ollama_timeout 1)");
  expect(text).toContain("ollama:v: 1 calls");
  expect(text).toContain("1 cut off at the output limit");
  expect(text).toContain("read: 2");
  expect(text).toContain("escalated (clarification_required) 1");
  expect(text).toContain("abandoned (process ended mid-run): 1");
  expect(text).toContain("proposal answers: no 1");
  expect(text).toContain("compactions: 0 done, 1 failed");
  expect(text).toContain("/continue 1");
  expect(text).toContain("crashes or fatal errors: 1");

  const out: string[] = [];
  const io = { stdout: { write: (s: string) => out.push(s) }, env: { XDG_STATE_HOME: state } };
  await logsCommand({ path: true }, io);
  expect(out[0]?.trim()).toBe(dir);
  await expect(logsCommand({ days: "99", path: false }, io)).rejects.toMatchObject({
    code: "usage",
  });
});
