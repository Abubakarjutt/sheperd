import { arch, platform, release } from "node:os";
import { BUNDLE_VERSION, type RunEvent, redact, stripControls } from "@rewire/core";
import type { EscalationReport } from "./fix-loop.js";
import { ROLES, type RoleRouting } from "./routing.js";

/**
 * A run's failure report (design decision #47): a GitHub issue draft written next to report.md
 * when a run escalates for a reason that is not the user's own choice. It is never sent by rewire
 * on its own: the CLI and the TUI show the exact text and file it with the user's `gh` login only
 * after a yes. It carries codes, stages, counts, timings, versions, and the escalation's own
 * diagnosis, question and details (redacted; often model-written, and details can name files),
 * which is why the user reads it first. Never the task, the contract or file contents.
 */

/** Where failure reports are filed. */
export const ISSUE_REPO = "Abubakarjutt/sheperd";

/** Escalations that are the user's decision, not a failure: no report. */
const NOT_FAILURES = new Set(["stopped_by_user", "interrupted", "clarification_required"]);

export function wantsFailureReport(esc: EscalationReport): boolean {
  return !NOT_FAILURES.has(esc.reason);
}

/** A cause worth checking first, by error code (the RCA's first line); else undefined. */
const LIKELY: ReadonlyArray<[RegExp, string]> = [
  [
    /ollama_timeout/,
    "The model did not answer within the reply timeout: a prompt too large for its reading speed, a model still loading, or another client holding it.",
  ],
  [
    /ollama_request_dropped/,
    "Ollama dropped the request: another client used the same model, or the model was reloaded (Ollama serves one request at a time per model).",
  ],
  [/ollama_unreachable/, "Ollama stopped answering at its host during the run."],
  [
    /context_overflow/,
    "One prompt did not fit the model's loaded window even with old tool output cleared: the task plus the newest result are too big for this window.",
  ],
  [/dirty_tree/, "The repository had uncommitted or untracked changes when the run started."],
  [
    /model_unfit/,
    "A routed model failed its smoke test for its role (tool calling, structured output).",
  ],
  [/provider_auth_missing/, "A provider had no credentials in this process."],
  [/provider_error|provider_bad_response/, "A provider call failed after its retries."],
  [
    /preserve_fails_now/,
    "A preserve test fails against the unchanged code: a mislabelled criterion or a wrong test.",
  ],
  [
    /red_check_failed|assertion_rule_unenforced/,
    "The test writer's tests did not pass the red check.",
  ],
  [/implementer_truncated/, "The implementer's replies kept hitting the output token limit."],
  [/contract_without_change/, "The spec produced no change criterion."],
];

const REASON_CAUSE: Readonly<Record<string, string>> = {
  no_progress:
    "The fix loop stopped improving: the implementer could not make the failing gates or findings pass.",
  oscillation: "The fix loop went back and forth between the same failures.",
  budget: "The fix loop used its round budget before the gates and review passed.",
  dispute: "The implementer disputed a frozen test as contradicting the contract.",
  review_incomplete:
    "The review could not complete (a truncated diff, omitted files, or a verifier error).",
};

/** Lines at most this long in the issue; whole sections are capped too. */
const LINE_CAP = 400;
const DETAILS_MAX = 12;

const clean = (s: string): string =>
  redact(stripControls(s)).replace(/\s+/g, " ").trim().slice(0, LINE_CAP);

/** `ollama_timeout` from `implementer: ollama_timeout: …`. */
export function detailCodes(details: readonly string[]): string[] {
  const out = new Set<string>();
  for (const d of details) {
    const m = /^[\w-]+: ([a-z][a-z0-9_]+): /.exec(d);
    if (m?.[1]) out.add(m[1]);
  }
  return [...out];
}

export type FailureReportInput = {
  runId: string;
  escalation: EscalationReport;
  /** The run's events, in order (events.jsonl). */
  events: readonly RunEvent[];
  routing: RoleRouting;
  /** The stage the run was in when it stopped. */
  stage: string;
  /** Extra versions (Ollama's, when known). */
  versions?: Record<string, string>;
};

/** The issue's title and Markdown body. Pure. */
export function failureReport(i: FailureReportInput): { title: string; body: string } {
  const esc = i.escalation;
  const codes = detailCodes(esc.details ?? []);
  const what = codes[0] ?? esc.reason;
  const title = clean(`[run failure] ${what} in ${i.stage} (${esc.reason})`).slice(0, 120);

  const likely: string[] = [];
  for (const [re, cause] of LIKELY) if (codes.some((c) => re.test(c))) likely.push(cause);
  const reasonCause = REASON_CAUSE[esc.reason];
  if (reasonCause) likely.push(reasonCause);

  const stages = stageTimes(i.events);
  const retries = i.events.filter((e) => e.type === "model_retry");
  const cleared = i.events.filter((e) => e.type === "context_cleared");
  const tools = i.events.filter((e) => e.type === "tool_call");
  const toolErrors = tools.filter((e) => e.type === "tool_call" && e.isError).length;
  const rounds = i.events.filter((e) => e.type === "fix_round");
  const resumed = i.events.find((e) => e.type === "run_resumed");

  const lines: string[] = [];
  lines.push("_Filed from a local rewire failure report after the user reviewed this text._", "");
  lines.push("## What failed", "");
  lines.push(
    `- run: \`${i.runId}\`${resumed?.type === "run_resumed" ? ` (resumed from \`${resumed.from}\`)` : ""}`,
  );
  lines.push(`- escalation reason: \`${esc.reason}\``);
  lines.push(`- stopped in stage: \`${i.stage}\``);
  if (codes.length > 0) lines.push(`- error codes: ${codes.map((c) => `\`${c}\``).join(", ")}`);
  lines.push("", "## Root-cause analysis", "");
  if (likely.length > 0) {
    lines.push("Likely cause, from the error codes:", "");
    for (const l of likely) lines.push(`- ${l}`);
    lines.push("");
  }
  lines.push(`The run's own diagnosis: ${clean(esc.hypothesis || "(none)")}`, "");
  lines.push(`Its question to the user: ${clean(esc.question || "(none)")}`, "");
  if ((esc.details ?? []).length > 0) {
    lines.push("Details (redacted):", "", "```");
    for (const d of (esc.details ?? []).slice(0, DETAILS_MAX)) lines.push(clean(d));
    if ((esc.details ?? []).length > DETAILS_MAX) {
      lines.push(`… ${(esc.details ?? []).length - DETAILS_MAX} more`);
    }
    lines.push("```", "");
  }
  if (esc.tried.length > 0) {
    lines.push("What it tried:", "");
    for (const t of esc.tried.slice(-DETAILS_MAX)) lines.push(`- ${clean(t)}`);
    lines.push("");
  }
  lines.push("## Timeline", "");
  if (stages.length > 0) {
    lines.push("| stage | seconds | ok |", "| --- | --- | --- |");
    for (const s of stages) lines.push(`| ${s.stage} | ${s.seconds ?? "—"} | ${s.ok ?? "—"} |`);
    lines.push("");
  }
  lines.push(
    `- fix rounds: ${rounds.length}; tool calls: ${tools.length} (${toolErrors} errors); model retries: ${retries.length}; context clearings: ${cleared.length}`,
  );
  for (const r of retries.slice(0, DETAILS_MAX)) {
    if (r.type === "model_retry") {
      lines.push(
        `- retry ${r.attempt} of ${r.role}: \`${r.code}\`, paused ${Math.round(r.delayMs / 1000)}s`,
      );
    }
  }
  for (const c of cleared.slice(0, DETAILS_MAX)) {
    if (c.type === "context_cleared") {
      lines.push(
        `- ${c.stage}: cleared ${c.cleared} tool outputs (${c.reason}, ${c.limit} tokens)`,
      );
    }
  }
  lines.push("", "## Environment", "");
  lines.push(`- rewire: ${BUNDLE_VERSION ?? "source checkout"}`);
  lines.push(`- node: ${process.version}; os: ${platform()} ${release()} ${arch()}`);
  for (const [k, v] of Object.entries(i.versions ?? {})) lines.push(`- ${clean(k)}: ${clean(v)}`);
  lines.push("- models:");
  for (const role of ROLES) {
    const ref = i.routing[role];
    lines.push(`  - ${role}: \`${clean(`${ref.provider}:${ref.model}`)}\``);
  }
  lines.push(
    "",
    "_Not included: the task, the contract, file contents. The diagnosis, question and details are the run's own text (often model-written, redacted): read them before filing._",
  );
  return { title, body: lines.join("\n") };
}

function stageTimes(
  events: readonly RunEvent[],
): Array<{ stage: string; seconds?: number; ok?: boolean }> {
  const out: Array<{ stage: string; seconds?: number; ok?: boolean }> = [];
  const open = new Map<string, number>();
  for (const e of events) {
    if (e.type === "stage_start") open.set(e.stage, Date.parse(e.ts));
    if (e.type === "stage_end") {
      const t0 = open.get(e.stage);
      open.delete(e.stage);
      out.push({
        stage: e.stage,
        ...(t0 !== undefined ? { seconds: Math.round((Date.parse(e.ts) - t0) / 1000) } : {}),
        ok: e.ok,
      });
    }
  }
  for (const stage of open.keys()) out.push({ stage });
  return out;
}

/** The file a report is written to, next to report.md. */
export const FAILURE_REPORT_FILE = "failure-report.md";

/** `# title` then the body: the file the CLI and the TUI read back. */
export function renderFailureReport(r: { title: string; body: string }): string {
  return `# ${r.title}\n\n${r.body}\n`;
}

/** The title and body back from a failure-report.md. */
export function parseFailureReport(text: string): { title: string; body: string } | undefined {
  const m = /^# (.+)\n\n([\s\S]*)$/.exec(text);
  if (!m?.[1] || m[2] === undefined) return undefined;
  return { title: m[1], body: m[2].trimEnd() };
}
