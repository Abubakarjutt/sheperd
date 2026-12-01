/**
 * AGENTS.md memory for the TUI (design decision #50), supplied by the CLI. Every method returns
 * the lines to show; the CLI formats them and the transcript sanitizes and redacts them.
 */
export type MemoryDep = {
  /** A line to show at start when this repo's AGENTS.md is new or changed since it was approved. */
  startNotice: () => Promise<string | undefined>;
  /** `/memory`: both files, their learned notes with ids, and the project file's approval. */
  view: () => Promise<string[]>;
  /** `/memory trust`: approves the project file as `/memory` last showed it. */
  trust: () => Promise<string[]>;
  remember: (text: string, global: boolean) => Promise<string[]>;
  forget: (id: string) => Promise<string[]>;
  /**
   * Learns from the user's own words (a chat message or a `/continue` answer), after the turn.
   * [] when nothing was learned; never throws.
   */
  learn: (words: string) => Promise<string[]>;
};
