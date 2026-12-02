import { type Finding, type GateResult, RewireError, redact } from "@rewire/core";
import type { Policy } from "@rewire/policy";

/**
 * Fix-loop controller: a pure, deterministic state machine. No I/O, no model
 * calls, no clock. Each round's gate failures and blocking findings go in;
 * a decision (done / fix / replan / escalate) comes out.
 */

export type RoundState = {
  round: number;
  /**
   * Callers may pass all gate results. Only entries with `status !== "pass"`
   * count (both `fail` and `error`); `pass` entries are ignored, so an errored
   * gate can never read as clean.
   */
  gateFailures: GateResult[];
  blocking: Finding[];
  /** Reasons the review was incomplete (truncated diff, omitted files, forced findings, verifier error). */
  reviewEscalation?: string[];
  /**
   * Upheld advisory findings (bloat, convention drift, maintainability, entropy). Low weight:
   * they never count toward the score (so never decide done, progress or oscillation) and only
   * ride along, after everything that blocks, in the feedback of a round that needs fixing anyway.
   */
  advisory?: Finding[];
};

export type EscalationReport = {
  reason:
    | "no_progress"
    | "oscillation"
    | "budget"
    | "dispute"
    | "clarification_required"
    | "interrupted"
    | "stage_error"
    | "review_incomplete"
    | "implementer_truncated"
    | "stopped_by_user";
  tried: string[];
  unresolved: Array<GateResult | Finding>;
  hypothesis: string;
  question: string;
  /** Extra context: review-incomplete reasons, the failing stage's error code and message. */
  details?: string[];
};

export type Decision =
  | { kind: "done" }
  | { kind: "fix"; feedback: string }
  /**
   * Try a different approach, with a budget of `maxFixRounds` rounds of its own. `reset`: start
   * again from the frozen-tests commit. False when the current round is the best one so far, so
   * its work is kept (resetting would delete the best result). `feedback`: this round's failures.
   */
  | { kind: "replan"; history: string; reset: boolean; feedback: string }
  | {
      kind: "escalate";
      reason: EscalationReport["reason"];
      unresolved: Array<GateResult | Finding>;
      details?: string[];
    };

// Severity scale: 0 nit, 1 minor, 2 significant, 3 critical.
const SEVERITY_WEIGHT = [1, 3, 5, 8] as const;
/** A failing gate costs this much, plus one per further failing item in it (a test, a diagnostic). */
const GATE_WEIGHT = 10;
const FEEDBACK_CAP_BYTES = 16 * 1024;
const GATE_SUMMARY_CAP = 1000;
/** Lines of one gate's summary and details in the feedback, as the implementer sees them. */
const GATE_LINES = 40;
const FIELD_CAP = 1500;
const TOP_KEYS = 3;
const KEY_CAP = 300;

const failing = (s: RoundState): GateResult[] => s.gateFailures.filter((g) => g.status !== "pass");

/** A diagnostic line: `file(1,2): error TS…`, `file:1:2 …`, or one that says error. */
const DIAG_LINE = /\(\d+,\d+\)|:\d+(?::\d+)?\b|\berror\b/i;
/** "12 test(s) failed" and similar counts in a gate's summary (its lists are capped). */
const COUNT_IN_SUMMARY = /(\d+) (?:test\(s\) failed|test file\(s\) failed|security finding)/g;

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

function itemKey(gate: string, field: string, item: unknown): string {
  const r = asRecord(item);
  let id: string;
  if (field === "failingTests" && r) id = `${String(r.file ?? "")}::${String(r.test ?? "")}`;
  else if (typeof item === "string") id = item;
  else if (r && typeof r.file === "string") {
    const line = r.line ?? r.lineStart ?? asRecord(r.start)?.line;
    const rule = r.rule ?? r.check_id ?? r.RuleID ?? r.reason ?? "";
    id = `${r.file}${line !== undefined ? `:${String(line)}` : ""} ${String(rule)}`;
  } else if (r && typeof r.path === "string") id = `${r.path} ${String(r.reason ?? "")}`;
  else {
    try {
      id = JSON.stringify(item) ?? "";
    } catch {
      id = "";
    }
  }
  return `${gate}:${field}:${id}`.slice(0, KEY_CAP);
}

/**
 * The failing items inside one gate, from its details: failing tests by name, diagnostics by
 * line, findings by file and rule. A gate that lists none is one item: its own name.
 */
export function gateItems(g: GateResult): { keys: string[]; count: number } {
  const keys = new Set<string>();
  const d = asRecord(g.details);
  if (d) {
    for (const [field, v] of Object.entries(d)) {
      if (!Array.isArray(v) || field === "warnings") continue;
      for (const item of v) {
        if ((field === "diagnostics" || field === "output") && typeof item === "string") {
          if (!DIAG_LINE.test(item)) continue;
        }
        keys.add(itemKey(g.gate, field, item));
      }
    }
  }
  let fromSummary = 0;
  for (const m of g.summary.matchAll(COUNT_IN_SUMMARY)) fromSummary += Number(m[1]);
  const count = Math.max(keys.size, fromSummary, 1);
  if (keys.size === 0) return { keys: [`gate:${g.gate}`], count };
  return { keys: [...keys], count };
}

export function score(s: RoundState): number {
  let total = 0;
  for (const g of failing(s)) total += GATE_WEIGHT + gateItems(g).count - 1;
  for (const f of s.blocking) {
    if (!Number.isInteger(f.severity) || f.severity < 0 || f.severity > 3) {
      throw new RewireError(
        "invalid_severity",
        `finding ${f.id} has invalid severity ${String(f.severity)}`,
      );
    }
    total += SEVERITY_WEIGHT[f.severity];
  }
  return total;
}

type Rank = [number, number];
/**
 * How good a round is, lower is better: a round whose gates all pass (it reached review) beats
 * every round with a failing gate, whatever its findings; then the score decides.
 */
const rank = (s: RoundState): Rank => [failing(s).length > 0 ? 1 : 0, score(s)];
const better = (a: Rank, b: Rank): boolean => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);

/**
 * Review-incomplete reasons the implementer can act on: a diff too big to review whole, content
 * the reviewers could not see, a forced security finding. Errors of the review itself are not.
 */
const FIXABLE_REVIEW = /diff was truncated|content omitted from review|forced security finding/;

// Code-point-safe clip (never splits a surrogate pair).
const clip = (s: string, n: number): string => {
  const cps = Array.from(s);
  return cps.length > n ? `${cps.slice(0, n).join("")}…` : s;
};
/** Clip to at most `bytes` UTF-8 bytes on a code-point boundary. */
const clipBytes = (s: string, bytes: number): string => {
  let used = 0;
  let out = "";
  for (const ch of s) {
    const b = Buffer.byteLength(ch);
    if (used + b > bytes) break;
    out += ch;
    used += b;
  }
  return out;
};
const NAME_CAP = 100;

const roundKeys = (s: RoundState): Set<string> =>
  new Set([...failing(s).flatMap((g) => gateItems(g).keys), ...s.blocking.map((f) => f.id)]);

const bySeverity = (a: Finding, b: Finding): number =>
  b.severity - a.severity ||
  (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
  a.lineStart - b.lineStart ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function findingBlock(f: Finding): string {
  return [
    `- ${redact(clip(f.file, FIELD_CAP))}:${f.lineStart} [${redact(clip(f.category, NAME_CAP))}] severity ${f.severity}`,
    `  scenario: ${redact(clip(f.failureScenario, FIELD_CAP))}`,
    `  fix: ${redact(clip(f.suggestedFix, FIELD_CAP))}`,
  ].join("\n");
}

/** A failing gate's summary and its details (file:line:rule lines), capped like the implementer's view. */
function gateBody(g: GateResult): string {
  let details = "";
  if (g.details !== null && g.details !== undefined) {
    try {
      details = typeof g.details === "string" ? g.details : JSON.stringify(g.details, null, 2);
    } catch {
      details = "";
    }
  }
  const lines = `${clip(g.summary, GATE_SUMMARY_CAP)}\n${details}`.split("\n").slice(0, GATE_LINES);
  return redact(lines.join("\n").trimEnd());
}

function buildFeedback(s: RoundState): string {
  const parts: string[] = [];
  const gates = failing(s).map((g) => ({
    prefix: `Gate ${redact(clip(g.gate, NAME_CAP))}: `,
    summary: gateBody(g),
  }));
  const gateBytes = (): number =>
    gates.reduce((n, g) => n + Buffer.byteLength(g.prefix) + Buffer.byteLength(g.summary) + 1, 0);
  if (gates.length > 0 && gateBytes() > FEEDBACK_CAP_BYTES) {
    // Shrink every gate proportionally; gates are never dropped.
    const fixed = gates.reduce((n, g) => n + Buffer.byteLength(g.prefix) + 1, 0);
    const per = Math.max(0, Math.floor((FEEDBACK_CAP_BYTES - fixed) / gates.length));
    for (const g of gates) g.summary = clipBytes(g.summary, per);
  }
  for (const g of gates) parts.push(`${g.prefix}${g.summary}`);
  const reasons = s.reviewEscalation ?? [];
  if (reasons.length > 0) {
    parts.push(
      `The review was incomplete, so the change cannot be accepted yet:\n${reasons
        .map((r) => `- ${redact(clip(r, FIELD_CAP))}`)
        .join(
          "\n",
        )}\nMake the change reviewable: leave out files the task does not need (generated output, large data) and remove what a security rule flags.`,
    );
  }
  let used = Buffer.byteLength(parts.join("\n"));
  const sorted = [...s.blocking].sort(bySeverity);
  const omittedLine = (n: number): string => `… ${n} more findings omitted`;
  const reserve = Buffer.byteLength(`\n${omittedLine(sorted.length)}`);
  let shown = 0;
  for (const f of sorted) {
    const block = findingBlock(f);
    const size = Buffer.byteLength(block) + 1;
    if (used + size + reserve > FEEDBACK_CAP_BYTES) break;
    parts.push(block);
    used += size;
    shown++;
  }
  if (shown < sorted.length) parts.push(omittedLine(sorted.length - shown));
  // Advisory findings last, only in the room left: they never crowd out a blocking one.
  const advisory = [...(s.advisory ?? [])].sort(bySeverity);
  if (advisory.length > 0 && shown === sorted.length) {
    const title = "Advisory (fix only if cheap and in code you are already changing):";
    if (used + Buffer.byteLength(title) + 1 + reserve <= FEEDBACK_CAP_BYTES) {
      parts.push(title);
      used += Buffer.byteLength(title) + 1;
      let n = 0;
      for (const f of advisory) {
        const block = findingBlock(f);
        const size = Buffer.byteLength(block) + 1;
        if (used + size + reserve > FEEDBACK_CAP_BYTES) break;
        parts.push(block);
        used += size;
        n++;
      }
      if (n < advisory.length)
        parts.push(`… ${advisory.length - n} more advisory findings omitted`);
    }
  }
  const out = parts.join("\n");
  // Gate lines are individually capped, but an absurd number of gates could still overflow.
  return Buffer.byteLength(out) > FEEDBACK_CAP_BYTES ? clipBytes(out, FEEDBACK_CAP_BYTES) : out;
}

function summarize(s: RoundState): string {
  const keys = [
    ...failing(s).flatMap((g) => gateItems(g).keys),
    ...[...s.blocking].sort(bySeverity).map((f) => f.id.slice(0, 12)),
  ]
    .slice(0, TOP_KEYS)
    .map((k) => redact(clip(k, NAME_CAP)));
  return `round ${s.round}: score ${score(s)}; top: ${keys.join(", ") || "none"}`;
}

export class FixLoopController {
  replanned = false;
  private best: Rank | undefined;
  private stagnant = 0;
  private keyHistory: Array<Set<string>> = [];
  private summaries: string[] = [];
  /** The round of the replan: the budget counts from it (a replan has a budget of its own). */
  private budgetFrom = 0;
  private reviewFixUsed = false;

  constructor(private readonly policy: Policy) {}

  record(s: RoundState): Decision {
    const sc = score(s);
    const reasons = s.reviewEscalation ?? [];
    if (sc === 0) {
      if (reasons.length === 0) return { kind: "done" };
      // One fix round for reasons the implementer can act on; after that the human decides.
      if (!this.reviewFixUsed && reasons.some((r) => FIXABLE_REVIEW.test(r))) {
        this.reviewFixUsed = true;
        return { kind: "fix", feedback: buildFeedback(s) };
      }
      return {
        kind: "escalate",
        reason: "review_incomplete",
        unresolved: [],
        details: [...reasons],
      };
    }

    const keys = roundKeys(s);
    const oscillating = this.oscillates(keys);

    const r = rank(s);
    const isBest = this.best === undefined || better(r, this.best);
    if (isBest) {
      this.best = r;
      this.stagnant = 0;
    } else {
      this.stagnant++;
    }
    const noProgress = this.stagnant >= this.policy.noProgressRounds;
    const overBudget = s.round - this.budgetFrom > this.policy.maxFixRounds;

    this.keyHistory.push(keys);
    this.summaries.push(summarize(s));

    // A round that is the best so far is improving: a recurring item alone does not stop it.
    const trigger: EscalationReport["reason"] | undefined =
      oscillating && !isBest
        ? "oscillation"
        : noProgress
          ? "no_progress"
          : overBudget
            ? "budget"
            : undefined;

    if (trigger === undefined) return { kind: "fix", feedback: buildFeedback(s) };

    if (!this.replanned) {
      this.replanned = true;
      const history = this.summaries.join("\n");
      this.best = isBest ? r : undefined;
      this.stagnant = 0;
      this.keyHistory = [];
      this.summaries = [];
      this.budgetFrom = s.round;
      // Never delete the best work so far: only a round worse than an earlier one starts over.
      return { kind: "replan", history, reset: !isBest, feedback: buildFeedback(s) };
    }
    return {
      kind: "escalate",
      reason: trigger,
      unresolved: [...failing(s), ...s.blocking],
      ...(reasons.length > 0 ? { details: [...reasons] } : {}),
    };
  }

  /** A key present in round i, absent in a later round j, and present now. */
  private oscillates(now: Set<string>): boolean {
    for (const k of now) {
      let seen = false;
      let gap = false;
      for (const past of this.keyHistory) {
        if (past.has(k)) {
          if (gap) return true;
          seen = true;
        } else if (seen) gap = true;
      }
      if (seen && gap) return true;
    }
    return false;
  }
}
