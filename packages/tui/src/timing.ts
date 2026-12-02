/** Keys within this many ms of a checkpoint card appearing are ignored (typed for the input). */
export const CHECKPOINT_GRACE_MS = 600;

/**
 * The grace in use. A test seam with no imports (the TUI tests' setup file sets it to 0 before
 * ink loads; the grace has tests of its own).
 */
export const checkpointTiming = { graceMs: CHECKPOINT_GRACE_MS };
