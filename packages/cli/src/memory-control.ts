import { randomUUID } from "node:crypto";
import { RewireError } from "@rewire/core";
import {
  applyLearning,
  type LearnedItem,
  learnedItems,
  loadMemory,
  type Memory,
  type MemoryPaths,
  mightTeach,
  parseAgents,
  proposeLearning,
  readMemorySync,
  renderNotes,
  type Scope,
  trustProject,
  type UpdateResult,
  updateLearned,
} from "@rewire/memory";
import type { ModelRef, Provider } from "@rewire/providers";
import { oneLine } from "./sanitize.js";

/**
 * The CLI's AGENTS.md memory (design decision #50): the notes for the chat and the runs, learning
 * from the user's own words, and `/memory`, `/remember`, `/forget` (and `rewire memory`). Every
 * method returns the lines to show.
 */
export class MemoryControl {
  /** One fence id per process, so the chat prompt's bytes change only when the notes do. */
  private readonly fenceId = randomUUID();
  /** The project file's approved hash as last read from the trust store. */
  private approved: string | undefined;
  /** The project file's hash `/memory` last showed: what `/memory trust` approves. */
  private shown: string | undefined;
  private rendered: { key: string; text: string } | undefined;

  constructor(
    private readonly o: {
      repo: string;
      paths: MemoryPaths;
      /** The model that learns: the chat (author) model as the session routing has it now. */
      learner?: () => { provider: Provider; model: ModelRef };
    },
  ) {}

  /** Re-reads the files and the project file's approval. */
  async load(): Promise<Memory> {
    const mem = await loadMemory(this.o.repo, this.o.paths);
    this.approved = mem.project?.trusted ? mem.project.sha256 : undefined;
    return mem;
  }

  /**
   * The notes for a prompt, from the files as they are now (an edit is seen on the next turn or
   * run); "" when there are none. A project file is in them only at its approved hash.
   */
  notes(): string {
    let mem: Memory;
    try {
      mem = readMemorySync(this.o.repo, this.o.paths, this.approved);
    } catch {
      return ""; // a symlinked or unreadable file: /memory says why
    }
    const key = `${mem.global?.text ?? ""}\0${mem.project?.trusted ? mem.project.sha256 : ""}`;
    if (this.rendered?.key !== key) {
      this.rendered = { key, text: renderNotes(mem, this.fenceId) };
    }
    return this.rendered.text;
  }

  async startNotice(): Promise<string | undefined> {
    const mem = await this.load();
    if (mem.project && !mem.project.trusted) {
      return "This repo's AGENTS.md is new or changed since you approved it, so rewire is not using it. /memory shows it; /memory trust approves it.";
    }
    return undefined;
  }

  async view(): Promise<string[]> {
    const mem = await this.load();
    this.shown = mem.project?.sha256;
    const items = (text: string | undefined): string[] =>
      text === undefined
        ? []
        : parseAgents(text).learned.map((i) => `  [${i.id}] ${oneLine(i.text, 200)}`);
    const out: string[] = [];
    const g = items(mem.global?.text);
    out.push(
      mem.global
        ? `Every project: ${mem.global.path} (${g.length} learned)`
        : `Every project: ${this.o.paths.global} (none yet)`,
      ...g,
    );
    if (!mem.project) {
      out.push(
        `This project: ${this.o.repo}/AGENTS.md (none yet; rewire creates it when it learns)`,
      );
    } else if (mem.project.trusted) {
      const p = items(mem.project.text);
      out.push(`This project: ${mem.project.path} (approved, ${p.length} learned)`, ...p);
    } else {
      out.push(
        `This project: ${mem.project.path} is NOT approved: it is new or changed since you approved it, so rewire neither uses nor learns into it.`,
        `  Read it in your editor; /memory trust (or rewire memory trust) then approves it exactly as it is now (sha256 ${mem.project.sha256.slice(0, 12)}).`,
      );
    }
    out.push(
      "rewire learns from your own messages only. /remember [--global] <note> adds one; /forget <id> removes one. Notes never change what rewire verifies.",
    );
    return out;
  }

  async trust(): Promise<string[]> {
    const mem = await this.load();
    if (!mem.project) return ["There is no AGENTS.md in this repo to approve."];
    if (mem.project.trusted) return ["This repo's AGENTS.md is already approved."];
    if (this.shown !== mem.project.sha256) {
      this.shown = undefined;
      return [
        "AGENTS.md changed since /memory showed it (or /memory has not shown it yet): run /memory, read the file, then /memory trust.",
      ];
    }
    await trustProject(this.o.repo, this.o.paths, mem.project.sha256);
    await this.load();
    return [
      `Approved: rewire uses this AGENTS.md (sha256 ${mem.project.sha256.slice(0, 12)}) until it changes outside rewire.`,
    ];
  }

  async remember(text: string, global: boolean): Promise<string[]> {
    const scope: Scope = global ? "global" : "project";
    const r = await this.update(scope, [{ op: "add", text }]);
    if (typeof r === "string") return [r];
    if (r.refused.length > 0) {
      return r.refused.map((x) => `Not remembered: ${oneLine(x.text, 120)} (${x.why})`);
    }
    if (r.added.length === 0) return ["Already there."];
    return r.added.map((i) => `Remembered [${i.id}] ${oneLine(i.text, 200)} (${where(scope)})`);
  }

  async forget(id: string): Promise<string[]> {
    const problems: string[] = [];
    for (const scope of ["project", "global"] as const) {
      const r = await this.update(scope, [{ op: "remove", id }]);
      if (typeof r === "string") {
        problems.push(r);
        continue;
      }
      if (r.removed.length > 0) {
        return r.removed.map((i) => `Forgot [${i.id}] ${oneLine(i.text, 200)} (${where(scope)})`);
      }
    }
    return [`No learned note has the id ${id} (/memory lists them).`, ...problems];
  }

  /** Learns from one message of the user's; quiet when it teaches nothing. Never throws. */
  async learn(words: string): Promise<string[]> {
    const learner = this.o.learner?.();
    if (!learner || !mightTeach(words)) return [];
    try {
      const mem = await this.load();
      const ops = await proposeLearning({
        provider: learner.provider,
        model: learner.model,
        message: words,
        current: learnedItems(mem),
      });
      if (ops.length === 0) return [];
      const learned = await applyLearning(this.o.repo, this.o.paths, ops);
      await this.load();
      const out: string[] = [];
      for (const r of learned.results) out.push(...describe(r));
      for (const s of learned.skipped) {
        out.push(`Not learned into ${where(s.scope)}: ${oneLine(s.why, 200)} (/memory)`);
      }
      return out;
    } catch (e) {
      const code = e instanceof RewireError ? e.code : "internal_error";
      return [`(could not learn from that message: ${code})`];
    }
  }

  private async update(
    scope: Scope,
    changes: Parameters<typeof updateLearned>[3],
  ): Promise<UpdateResult | string> {
    try {
      const r = await updateLearned(this.o.repo, this.o.paths, scope, changes);
      await this.load();
      return r;
    } catch (e) {
      if (e instanceof RewireError) return `${e.message}${e.hint ? `: ${e.hint}` : ""}`;
      throw e;
    }
  }
}

const where = (scope: Scope): string =>
  scope === "global" ? "your notes for every project" : "this project's AGENTS.md";

function describe(r: UpdateResult): string[] {
  const line = (i: LearnedItem): string => `[${i.id}] ${oneLine(i.text, 200)}`;
  return [
    ...r.added.map((i) => `Learned ${line(i)} into ${where(r.scope)} · /forget ${i.id} undoes it`),
    ...r.removed.map((i) => `Unlearned ${line(i)} from ${where(r.scope)}`),
    ...r.refused.map((x) => `Not learned: ${oneLine(x.text, 120)} (${x.why})`),
  ];
}
