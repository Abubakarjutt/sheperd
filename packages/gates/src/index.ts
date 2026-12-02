export {
  type Diagnostic,
  diagText,
  parseLint,
  parseTsc,
} from "./findings.js";
export { type FrozenMismatch, hashFiles, verifyFrozen } from "./frozen.js";
export { auditGate } from "./gates/audit.js";
export { frozenTestsGate } from "./gates/frozen.js";
export { gitleaksGate } from "./gates/gitleaks.js";
export { lintGate } from "./gates/lint.js";
export { SEMGREP_RULES_FILE, semgrepGate } from "./gates/semgrep.js";
export {
  checkRef,
  GateExec,
  type GateExecContext,
  inNodeModules,
  matchesAnyGlob,
  pathspecs,
} from "./gates/shared.js";
export {
  addedLines,
  findSuppressions,
  SUPPRESSIONS,
  type SuppressionHit,
  suppressionsGate,
} from "./gates/suppressions.js";
export {
  type AssertionProbe,
  isRunnable,
  NO_ASSERTION_RE,
  ONLY_PATTERNS,
  type ParsedRun,
  type RanTest,
  runTestFiles,
  SKIP_TOKEN,
  TestRunError,
  testsGate,
} from "./gates/tests.js";
export { tscGate } from "./gates/tsc.js";
export { INSTALL_HINTS, isVerified, runGates } from "./runner.js";
export type { Gate, GateBaseline, GateContext, GateOutput } from "./types.js";
