/**
 * The AGENTS.md notes (design decision #50) at the end of an author stage's system prompt: spec,
 * test writer and implementer. Reviewers and the verifier never get them. With no notes the
 * prompt is unchanged, byte for byte.
 */
export const withNotes = (system: string, notes: string | undefined): string =>
  notes === undefined || notes === "" ? system : `${system}\n\n${notes}`;
