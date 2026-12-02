import { z } from "zod";

export const SlopCategory = z.enum([
  "broken",
  "fake_verification",
  "spec_drift",
  "security",
  "silent_failure",
  "bloat",
  "convention_drift",
  "maintainability",
  "entropy",
]);
export type SlopCategory = z.infer<typeof SlopCategory>;

/** The first five categories block a run outright. */
export const HARD_BLOCK_CATEGORIES: ReadonlySet<SlopCategory> = new Set(
  SlopCategory.options.slice(0, 5),
);

/**
 * What a criterion asks of the change. `change`: new or corrected behaviour; its tests must fail
 * before the fix. `preserve`: behaviour that works today and the task says must keep working; its
 * tests must pass before the fix. Both kinds must pass after it.
 */
export const CriterionKind = z.enum(["change", "preserve"]);
export type CriterionKind = z.infer<typeof CriterionKind>;

/**
 * How a criterion is verified. `test` (the default when absent): a frozen test asserts it, and
 * the red check holds it. `typecheck`: only the type checker can show it (a type-level change).
 * `review`: no test or type can show it (a design or wording property); the spec-compliance
 * reviewer checks it. Criteria not verified by tests are listed as such in the report.
 */
export const Verification = z.enum(["test", "typecheck", "review"]);
export type Verification = z.infer<typeof Verification>;

export const Criterion = z.object({
  id: z.string(),
  kind: CriterionKind,
  statement: z.string(),
  verification: Verification.optional(),
});
export type Criterion = z.infer<typeof Criterion>;

/** A criterion is verified by frozen tests unless it says otherwise. */
export const testVerified = (c: Pick<Criterion, "verification">): boolean =>
  (c.verification ?? "test") === "test";

/**
 * A deviation from the task text the contract makes: something it decided, narrowed or read in
 * a particular way, and why. `criteria` names the criterion ids it shapes, when any.
 */
export const Assumption = z.object({
  what: z.string().min(1),
  why: z.string().min(1),
  criteria: z.array(z.string()).optional(),
});
export type Assumption = z.infer<typeof Assumption>;

/**
 * `kind` is required, with no default: the only place a contract is parsed is the spec model's
 * output (contract.json is written for the record, never read back), and a silent default would
 * hide an unlabelled criterion.
 */
export const Contract = z.object({
  id: z.string(),
  title: z.string(),
  criteria: z.array(Criterion).min(1),
  nonGoals: z.array(z.string()),
  affectedAreas: z.array(z.string()),
  openQuestions: z.array(z.string()),
  /** Every deviation from the task text (a choice, a narrowing, a ruling), with why. */
  assumptions: z.array(Assumption).optional(),
});
export type Contract = z.infer<typeof Contract>;

export const Finding = z.object({
  id: z.string(),
  reviewer: z.string(),
  category: SlopCategory,
  severity: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
  file: z.string(),
  lineStart: z.number(),
  lineEnd: z.number(),
  evidence: z.string().min(1),
  failureScenario: z.string().min(1),
  confidence: z.number().min(0).max(1),
  suggestedFix: z.string(),
});
export type Finding = z.infer<typeof Finding>;

export const Verdict = z.object({
  findingId: z.string(),
  verdict: z.enum(["upheld", "refuted"]),
  reasoning: z.string(),
  verifierModel: z.string(),
});
export type Verdict = z.infer<typeof Verdict>;

export const GateResult = z.object({
  gate: z.string(),
  status: z.enum(["pass", "fail", "error"]),
  category: SlopCategory,
  summary: z.string(),
  details: z.unknown(),
  durationMs: z.number(),
});
export type GateResult = z.infer<typeof GateResult>;

export const FrozenTestManifest = z.object({
  files: z.array(z.object({ path: z.string(), sha256: z.string() })),
  criteriaToTests: z.record(z.string(), z.array(z.string())),
  /**
   * Non-test modules the frozen tests import (helpers, fixtures outside the test globs), hashed
   * at freeze time: editing one could neuter a frozen test, so it is held like a test file.
   */
  helpers: z.array(z.object({ path: z.string(), sha256: z.string() })).optional(),
});
export type FrozenTestManifest = z.infer<typeof FrozenTestManifest>;

export const CheckpointKind = z.enum(["contract", "tests", "commit"]);
export type CheckpointKind = z.infer<typeof CheckpointKind>;

/** Longest note a checkpoint decision may carry (revise or stop). */
export const CHECKPOINT_NOTE_MAX = 2000;
/** Contract-checkpoint revisions allowed per run; a further `revise` is treated as `stop`. */
export const MAX_REVISIONS = 3;

const CheckpointNote = z.string().min(1).max(CHECKPOINT_NOTE_MAX);

export const CheckpointDecision = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve") }),
  z.object({ action: z.literal("revise"), note: CheckpointNote }),
  z.object({ action: z.literal("stop"), note: CheckpointNote.optional() }),
]);
export type CheckpointDecision = z.infer<typeof CheckpointDecision>;
