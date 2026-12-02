import { homedir } from "node:os";
import {
  type CheckpointKind,
  logEvent,
  type Plan,
  RewireError,
  redact,
  renderPlan,
} from "@rewire/core";
import {
  type ChatEvent,
  type ChatSession,
  type CompactionView,
  type ContextStatus,
  continuable,
  lastContinuable,
  mergeCheck,
  mergeRun,
  outcomeMessage,
  type PendingPrompt,
  PROPOSAL_NOTE,
  type RunController,
  type RunHandle,
  type RunSummary,
  readRunSummary,
  recentRuns,
  runDiff,
  type SessionSummary,
  TURN_LIMIT_NOTE,
  userWords,
} from "@rewire/session";
import type { Skill } from "@rewire/skills";
import { Box, type DOMElement, measureElement } from "ink";
import { useCallback, useEffect, useRef, useState } from "react";
import { type RunDone, RunView } from "./board-view.js";
import { STALE_PROMPT } from "./checkpoint.js";
import {
  age,
  allowedInRun,
  type Command,
  confirmWord,
  DEFAULT_CHECKPOINTS,
  describeCheckpoints,
  HELP,
  literalText,
  parseCommand,
} from "./commands.js";
import {
  COMPACT_CANCELLED,
  type ContextInfo,
  ContextPanel,
  compactionEntries,
  INDEPENDENCE_NOTICE,
  type LastCompaction,
  lastCompactionOf,
  type SavedTokens,
  savedContextLine,
} from "./compaction-view.js";
import { listRepoFiles } from "./files.js";
import type { HeaderInfo, ModelsInfo } from "./header.js";
import { InputBox } from "./input.js";
import {
  applyEvent,
  INTERRUPTED,
  LIVE_RESERVED_ROWS,
  LIVE_THROTTLE_MS,
  type LiveState,
  LiveTurn,
  newLive,
  takeFinished,
} from "./live-turn.js";
import type { MemoryDep } from "./memory.js";
import { ModelPicker } from "./model-picker.js";
import { ClarifyPanel, ConfirmCard, ProposalCard } from "./proposal.js";
import {
  type RoutingControlDep,
  type RoutingModel,
  type RoutingRole,
  routingLines,
} from "./routing.js";
import { sanitize } from "./sanitize.js";
import { type SkillsChange, type SkillsControlDep, SkillsPicker } from "./skills-picker.js";
import { COMPACTING_VERB, ESC_CANCEL, pickVerb } from "./spinner.js";
import { type CtxStatus, StatusLine } from "./status-line.js";
import { Transcript, type TranscriptEntry } from "./transcript.js";
import { TrustPrompt } from "./trust-prompt.js";
import { useRows } from "./use-columns.js";

export { STALE_PROMPT };

export type AppConfig = Record<string, unknown>;

/**
 * Builds chat sessions, so the caller (the CLI) owns the provider, policy, skills and `emit`
 * wiring. `resume` is only called with an id that `list` returned.
 */
export type SessionFactory = {
  create(): Promise<ChatSession>;
  resume(id: string): Promise<ChatSession>;
  list(): Promise<SessionSummary[]>;
};

/** The session's skill snapshot, for `/skills` and its trust prompt. */
export type SkillsInfo = {
  found: Skill[];
  active: Skill[];
  pendingRepo: Skill[];
  repo: string;
  /** `$XDG_CONFIG_HOME/rewire/trusted-skills.json`. */
  trustFile: string;
};

/**
 * What Ctrl-C can interrupt, handed out by `bindInterrupt` (the CLI's Ctrl-C state machine reads
 * it). Backed by refs, so it stays valid for cleanup after the app unmounts.
 */
export type InterruptTarget = {
  /** `run` while a gated run is active, `turn` while a chat turn is in flight, else `idle`. */
  activity(): "run" | "turn" | "idle";
  /** Abort the active run (no-op without one); it ends with an interrupted report. */
  abortRun(): void;
  /** Abort the in-flight chat turn (no-op without one). */
  abortTurn(): void;
  /** The active run, if any. */
  run(): RunHandle | undefined;
  /** Shows a warning line (a first Ctrl-C that armed a second one). */
  notify(text: string): void;
};

export type AppProps = {
  session: ChatSession;
  /** Only `start` is used: the CLI may hand in a facade over several controllers. */
  runController: Pick<RunController, "start">;
  config: AppConfig;
  /** A run already in progress (tests); `/run` and accepted proposals set it from then on. */
  run?: RunHandle;
  /** Receives the chat events: wire `emit` of every ChatSession to the function it hands out. */
  subscribe?: (listener: (e: ChatEvent) => void) => () => void;
  /** Resolves the exit code of `renderTui` (`/exit`; Task 14 owns Ctrl-C). */
  onExit?: (code: number) => void;
  /** For `/clear` and `/resume`. */
  sessions?: SessionFactory;
  /** A getter is re-read on every use, so a `/clear` that re-resolves the skills is reflected. */
  skills?: SkillsInfo | (() => SkillsInfo | undefined);
  /** The `rewire doctor` output, for `/doctor` (injected: the CLI depends on this package). */
  doctor?: () => Promise<string>;
  /**
   * `/publish [push|pr|off|<run-id>] [flags]` (design decision #53): the CLI's `rewire publish`,
   * returning its output (injected: the CLI depends on this package).
   */
  publish?: (args: string[]) => Promise<string>;
  /** `/skills` search, on/off per project and install (#48); see SkillsControlDep. */
  skillsControl?: SkillsControlDep;
  /** AGENTS.md memory (#50): `/memory`, `/remember`, `/forget`, and learning after each turn. */
  memory?: MemoryDep;
  /** Reads a plan file for `/plan <file>` (design decision #52), relative to the repo. */
  loadPlan?: (path: string) => Promise<Plan>;
  /**
   * Failure reports (#47), for `/report`: read a run's report, and file one as a GitHub issue
   * with the user's own login. Only ever called after the user answered y to the shown text.
   */
  reports?: {
    /** Where issues are filed (`owner/repo`), for the question. */
    issueRepo: string;
    read: (runId: string) => Promise<{ title: string; body: string }>;
    file: (title: string, body: string) => Promise<string>;
  };
  /** The model routing, for `/model` (without `routingControl`). */
  routing?: string | (() => string);
  /**
   * The session routing that `/model` picks change (the CLI's `RoutingControl` plus the chat
   * session swap). When present, `/model` shows its current routing and the status line its chat
   * model (`spec`). Absent in a non-interactive context: `/model` prints `routing`.
   */
  routingControl?: RoutingControlDep;
  /** Initial checkpoints (default contract and tests). */
  checkpoints?: ReadonlySet<CheckpointKind>;
  /** Startup warnings (skipped skills, an unreadable trust store), shown as dim lines first. */
  warnings?: string[];
  /** Hands out the {@link InterruptTarget} once, on mount. */
  bindInterrupt?: (target: InterruptTarget) => void;
  /** The repo shown in the header (default: `config.repo`, else the process cwd). */
  cwd?: string;
  /** Shown as `~` in the header (default: the OS home directory). */
  home?: string;
  /** The chat and run models, for the header and the status line. */
  models?: ModelsInfo;
  /**
   * The repo's files for the `@` picker (default `listRepoFiles` of `config.repo`, else `cwd`).
   * Called at most once per session, when an `@` is first typed; `/clear` and `/resume` refresh.
   */
  listFiles?: () => Promise<string[]>;
};

const HIDDEN_NOTES = new Set([PROPOSAL_NOTE, TURN_LIMIT_NOTE]);

/** A command refused during a run (it would race the run or swap the session). */
export const RUN_ACTIVE = "that command waits until the run ends";
const SEPARATOR = "───";
export const TRUSTED_LATER = "trusted; takes effect in a new session (/clear)";
export const PICK_IN_RUN = "model picks are refused while a run is active; pick after it ends";

/** Entries for a resumed session: user and assistant text only, minus the persisted placeholders. */
export function historyEntries(session: ChatSession): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  for (const m of session.history()) {
    // The run notes a message carried to the model are rewire's, not what the user typed.
    if (m.role === "user") out.push({ kind: "user", text: userWords(m.content) });
    else if (m.role === "assistant" && m.content.trim() !== "" && !HIDDEN_NOTES.has(m.content)) {
      out.push({ kind: "assistant", text: m.content });
    }
  }
  return out;
}

export function errorEntry(err: unknown): TranscriptEntry {
  const code = err instanceof RewireError ? err.code : "error";
  const message = redact(err instanceof Error ? err.message : String(err));
  const hint = err instanceof RewireError && err.hint ? redact(err.hint) : undefined;
  return { kind: "error", code, message, ...(hint ? { hint } : {}) };
}

/** `contextStatus()`, or undefined (compaction off, or a session without it). Never throws. */
async function statusOf(s: ChatSession): Promise<ContextStatus | undefined> {
  if (typeof s.contextStatus !== "function") return undefined;
  try {
    return await s.contextStatus();
  } catch {
    return undefined; // disposed meanwhile: the next session refreshes it
  }
}

const viewOf = (s: ChatSession): CompactionView | undefined =>
  typeof s.compactionView === "function" ? s.compactionView() : undefined;

/** Startup lines of a session: the independence notice when its verifier shares chat's family. */
export function sessionNotices(s: ChatSession): TranscriptEntry[] {
  return viewOf(s)?.independence === "same-family"
    ? [{ kind: "line", tone: "dim", text: INDEPENDENCE_NOTICE }]
    : [];
}

type Clarify = { prompt: Extract<PendingPrompt, { kind: "clarify" }>; answers: string[] };

/** `contract,tests` (in the canonical order), or `off`. */
function checkpointsShort(set: ReadonlySet<CheckpointKind>): string {
  const order: CheckpointKind[] = ["contract", "tests", "commit"];
  const on = [...order.filter((k) => set.has(k)), ...[...set].filter((k) => !order.includes(k))];
  return on.length > 0 ? on.join(",") : "off";
}

/** The first lines of a long patch shown by `/diff`; the rest is counted. */
const DIFF_LINES = 400;

/** What the chat is told when the user answers its proposal (#54: it used to never learn). */
export const PROPOSAL_RUN = "The user approved your proposal: it started as a gated run.";
export const PROPOSAL_DECLINED = "The user declined your proposal: it was not run.";
export const PROPOSAL_ASK_AGAIN =
  "the proposal is still waiting: type y and Enter to run it, or n to decline it and keep chatting";
/** Said once per run when the user chats during it. */
export const CHAT_IN_RUN =
  "chatting during a run: read-only; when the chat and the run share a local model, each waits for the other";

/** `/runs`: one line per run (status, stage, reason), its question indented below. */
export function runsText(list: readonly RunSummary[]): string {
  return list
    .flatMap((r) => {
      const status =
        r.status === "running" ? `running or stopped at ${r.stage ?? "start"}` : r.status;
      const head = `${r.runId}  ${status}${r.reason ? ` (${r.reason})` : ""}  ${sanitize(r.task)}`;
      return r.status === "escalated" && r.question
        ? [head, `    question: ${sanitize(r.question)}`]
        : [head];
    })
    .join("\n");
}

/** `/diff`: the stat, then the patch, its first DIFF_LINES lines. */
export function diffText(runId: string, stat: string, patch: string): string {
  const lines = patch.split("\n");
  const shown = lines.slice(0, DIFF_LINES).join("\n");
  const more = lines.length > DIFF_LINES ? `\n… ${lines.length - DIFF_LINES} more lines` : "";
  return `rewire/${runId}\n${stat || "(no changes)"}\n\n${shown}${more}`;
}

export function App(props: AppProps) {
  const {
    subscribe,
    runController,
    sessions,
    doctor,
    publish,
    routing,
    onExit,
    bindInterrupt,
    reports,
    skillsControl,
    memory,
    loadPlan,
  } = props;
  const routingControl = props.routingControl;
  const skillsProp = props.skills;
  const skillsNow = useCallback(
    (): SkillsInfo | undefined => (typeof skillsProp === "function" ? skillsProp() : skillsProp),
    [skillsProp],
  );
  const configRepo = props.config.repo;
  const cwd = props.cwd ?? (typeof configRepo === "string" ? configRepo : process.cwd());
  const home = props.home ?? homedir();
  const modelsProp = props.models;
  /** The header's models as of now: the session routing when `/model` can change it. */
  const modelsNow = useCallback((): ModelsInfo | undefined => {
    if (!routingControl) return modelsProp;
    const r = routingControl.current();
    return {
      chat: r.spec.model,
      spec: r.spec.model,
      implementer: r.implementer.model,
      reviewers: [r.reviewer.model, r.verifier.model],
    };
  }, [routingControl, modelsProp]);
  /** The welcome box as of now (the skills getter is re-read, so `/clear` shows the new counts). */
  const headerEntry = useCallback((): TranscriptEntry => {
    const s = skillsNow();
    const models = modelsNow();
    const info: HeaderInfo = {
      cwd,
      home,
      ...(models ? { models } : {}),
      ...(s ? { skills: { active: s.active.length, pending: s.pendingRepo.length } } : {}),
    };
    return { kind: "header", info };
  }, [skillsNow, cwd, home, modelsNow]);
  const listFilesProp = props.listFiles;
  const filesRepo = typeof configRepo === "string" ? configRepo : cwd;
  /** The `@` picker's file list: loaded on first want, per session (a swap resets it). */
  const [files, setFiles] = useState<readonly string[]>([]);
  const filesAsked = useRef(false);
  const filesGen = useRef(0);
  const wantFiles = useCallback(() => {
    if (filesAsked.current) return;
    filesAsked.current = true;
    const gen = filesGen.current;
    (listFilesProp ?? (() => listRepoFiles(filesRepo)))().then(
      (list) => {
        if (gen === filesGen.current) setFiles(list);
      },
      () => {}, // the picker just stays empty
    );
  }, [listFilesProp, filesRepo]);
  const resetFiles = useCallback(() => {
    filesGen.current++;
    filesAsked.current = false;
    setFiles([]);
  }, []);
  /** The `/` menu or the `@` picker is open: it owns Esc. */
  const [popup, setPopup] = useState(false);
  /** The in-flight chat turn's abort, set while `send` runs. */
  const turnAbort = useRef<AbortController | undefined>(undefined);
  const sessionRef = useRef(props.session);
  const [entries, setEntries] = useState<TranscriptEntry[]>(() => [
    headerEntry(),
    ...(props.warnings ?? []).map((text): TranscriptEntry => ({ kind: "note", text })),
    ...sessionNotices(props.session),
    ...historyEntries(props.session),
  ]);
  /** Bumped on every session swap: a fresh `<Static>` region for the new transcript (I3). */
  const [region, setRegion] = useState(0);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [run, setRunState] = useState<RunHandle | undefined>(props.run);
  // Mirrors of `run` and `clarify`, set synchronously: `submit` gates on these, so lines that
  // arrive before React re-renders still see a run that has just started (or a new answer).
  const runRef = useRef<RunHandle | undefined>(props.run);
  const setRun = useCallback((h: RunHandle | undefined) => {
    runRef.current = h;
    setRunState(h);
  }, []);
  const [pending, setPending] = useState<PendingPrompt | undefined>(undefined);
  const [clarify, setClarifyState] = useState<Clarify | undefined>(undefined);
  const clarifyRef = useRef<Clarify | undefined>(undefined);
  const setClarify = useCallback((c: Clarify | undefined) => {
    clarifyRef.current = c;
    setClarifyState(c);
  }, []);
  const [proposal, setProposal] = useState<{ task: string; plan?: Plan } | undefined>(undefined);
  const [checkpoints, setCheckpoints] = useState<ReadonlySet<CheckpointKind>>(
    () => props.checkpoints ?? DEFAULT_CHECKPOINTS,
  );
  const [trustOpen, setTrustOpen] = useState(false);
  /** The `/skills` list is open. */
  const [skillsOpen, setSkillsOpen] = useState(false);
  /** The `/model` picker is open; `applying` while its pick is being applied. */
  const [modelOpen, setModelOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  /** Context size: the last chat model call's input plus output tokens; none before the first. */
  const [context, setContext] = useState<number | undefined>(undefined);
  /** With compaction: the estimate against the limit (`contextStatus()`), for the status line. */
  const [ctx, setCtx] = useState<CtxStatus | undefined>(undefined);
  /** The `/context` card while open. */
  const [contextInfo, setContextInfo] = useState<ContextInfo | undefined>(undefined);
  /** This session's last compaction result, for `/context`. */
  const lastCompaction = useRef<LastCompaction | undefined>(undefined);
  /** What the code tools saved this session (its `tokens_saved` events), for `/context`. */
  const saved = useRef<SavedTokens>({ tokens: 0, calls: 0 });
  /** The Ollama truncation hint was shown (once). */
  const truncationShown = useRef(false);
  /** Bumped on every session swap: a status read for the old session is dropped. */
  const sessionGen = useRef(0);
  /** Bumped by every status read: only the newest one may set the status line. */
  const statusRead = useRef(0);
  const refreshStatus = useCallback(() => {
    const gen = sessionGen.current;
    const read = ++statusRead.current;
    void statusOf(sessionRef.current).then((st) => {
      if (gen !== sessionGen.current || read !== statusRead.current) return;
      setCtx(
        st === undefined
          ? undefined
          : {
              estimate: st.estimate,
              limit: st.limit.limit,
              reason: st.limit.reason,
              ...(st.hold ? { hold: st.hold } : {}),
            },
      );
    });
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, for the first session
  useEffect(() => {
    refreshStatus();
  }, []);
  /** The active run's stage, from its board (status line). */
  const [stage, setStage] = useState<string | undefined>(undefined);
  const stageRef = useRef<string | undefined>(undefined);
  stageRef.current = stage;
  const [trustedLater, setTrustedLater] = useState(false);
  /**
   * The in-flight chat turn's live area. Events fold into `liveRef` at once. Finished items (a
   * tool with its result, closed text, complete Markdown blocks) move to the `<Static>`
   * transcript as they finish (I1), together with the re-render that drops them from the live
   * area, so nothing shows twice. The rendered copy (`live`) follows at most every
   * LIVE_THROTTLE_MS for streamed text and tool calls, at once for the other events.
   */
  const liveRef = useRef<LiveState | undefined>(undefined);
  const [live, setLive] = useState<LiveState | undefined>(undefined);
  const liveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flushLive = useCallback(() => {
    clearTimeout(liveTimer.current);
    liveTimer.current = undefined;
    const s = liveRef.current;
    if (!s) return;
    const { state, entries: done } = takeFinished(s);
    liveRef.current = state;
    // Ink's legacy root does not batch these: drop the items from `live` first, then print them
    // through <Static>, so no frame shows them in both places.
    setLive(state);
    if (done.length > 0) setEntries((cur) => [...cur, ...done]);
  }, []);
  const scheduleLive = useCallback(() => {
    if (liveTimer.current !== undefined) return;
    liveTimer.current = setTimeout(flushLive, LIVE_THROTTLE_MS);
  }, [flushLive]);
  /**
   * Ends the live area (no timer left behind): its remaining entries, and whether the turn
   * showed any streamed text at all.
   */
  const endLive = useCallback((): { rest: TranscriptEntry[]; streamed: boolean } => {
    clearTimeout(liveTimer.current);
    liveTimer.current = undefined;
    const s = liveRef.current;
    liveRef.current = undefined;
    setLive(undefined);
    if (!s) return { rest: [], streamed: false };
    const { state, entries: rest } = takeFinished(s, true);
    return { rest, streamed: state.shownText };
  }, []);
  useEffect(() => () => clearTimeout(liveTimer.current), []);
  const rows = useRows();
  /**
   * The rows of the dynamic frame around the `/context` card (the run board and clarify panel
   * above it, the input and status line below), measured after each render so the card is
   * sized to what is left of the terminal.
   */
  const aboveRef = useRef<DOMElement>(null);
  const belowRef = useRef<DOMElement>(null);
  const [around, setAround] = useState(0);
  useEffect(() => {
    const h = (r: { current: DOMElement | null }): number =>
      r.current ? measureElement(r.current).height : 0;
    const next = h(aboveRef) + h(belowRef);
    if (next !== around) setAround(next);
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: bound once; the target reads refs
  useEffect(() => {
    bindInterrupt?.({
      // A chat turn during a run is what Ctrl-C stops first: the run is far costlier to lose.
      activity: () => (turnAbort.current ? "turn" : runRef.current ? "run" : "idle"),
      abortRun: () => runRef.current?.abort(),
      abortTurn: () => turnAbort.current?.abort(),
      run: () => runRef.current,
      notify: (text) => setEntries((cur) => [...cur, { kind: "line", tone: "warn", text }]),
    });
  }, []);

  // A run handed in later by the parent replaces the current one.
  useEffect(() => {
    if (props.run) setRun(props.run);
  }, [props.run, setRun]);

  const add = useCallback((...e: TranscriptEntry[]) => setEntries((cur) => [...cur, ...e]), []);
  /** The task of the run in progress, and the last run that escalated (for `/continue`). */
  const runTask = useRef<string | undefined>(undefined);
  const lastEscalated = useRef<{ runId: string; task: string } | undefined>(undefined);
  /** The last run with a failure report (#47), and a report shown and waiting for y/n. */
  const lastReport = useRef<string | undefined>(undefined);
  const [reportDraft, setReportDraft] = useState<{ title: string; body: string } | undefined>(
    undefined,
  );
  /** A merge shown and waiting for y/n (`/merge`). */
  const [mergeDraft, setMergeDraft] = useState<{ runId: string; question: string } | undefined>(
    undefined,
  );
  const mergeDraftRef = useRef<{ runId: string; question: string } | undefined>(undefined);
  const onMergeRef = useRef<(yes: boolean) => void>(() => {});
  /** The last verified run of this session (the default of `/diff` and `/merge`). */
  const lastVerified = useRef<string | undefined>(undefined);
  /** The chat-during-a-run line was shown for this run. */
  const chatInRunShown = useRef<RunHandle | undefined>(undefined);
  // The pending y/n questions and their handlers, for `submit` (kept current every render).
  const proposalRef = useRef<{ task: string; plan?: Plan } | undefined>(undefined);
  const reportDraftRef = useRef<{ title: string; body: string } | undefined>(undefined);
  const onProposalRef = useRef<(yes: boolean, setAside?: boolean) => void>(() => {});
  const onReportRef = useRef<(yes: boolean, setAside?: boolean) => void>(() => {});
  const note = useCallback(
    (text: string, error = false) => add({ kind: "note", text, ...(error ? { error } : {}) }),
    [add],
  );

  /**
   * Tells the chat model `text` with the next message (a run's outcome, what became of its
   * proposal): stored in the session at once, fenced as data, dropped only once a turn carrying
   * it succeeds (#54). Never the user's words.
   */
  const tellChat = useCallback(
    (text: string) => {
      const s = sessionRef.current;
      if (typeof s.addNote !== "function") return;
      s.addNote(text).catch((err: unknown) => add(errorEntry(err)));
    },
    [add],
  );

  /** Shows what a memory call returns (#50); its failure is shown, never thrown. */
  const showMemory = useCallback(
    (lines: Promise<string[]>) => {
      lines.then(
        (l) => {
          if (l.length > 0) note(l.join("\n"));
        },
        (err: unknown) => add(errorEntry(err)),
      );
    },
    [note, add],
  );

  /** Learning runs after the turn, from the user's own words only; quiet when nothing is learned. */
  const learn = useCallback(
    (words: string) => {
      if (memory) showMemory(memory.learn(words));
    },
    [memory, showMemory],
  );

  // The project's AGENTS.md is used only once approved: say so at start when it is not.
  useEffect(() => {
    memory?.startNotice().then(
      (line) => {
        if (line !== undefined) note(line, true);
      },
      () => {},
    );
  }, [memory, note]);

  const onRunDone = useCallback(
    (outcome: RunDone) => {
      add({ kind: "note", text: outcomeMessage(outcome) });
      // The chat model learns how the run ended with the next message (#54): it used to have no
      // idea, so "is it done?" got a guess. Stored in the session, so a restart keeps it.
      tellChat(outcomeMessage(outcome));
      if (outcome.status === "verified" && outcome.runId !== "" && !outcome.plan) {
        lastVerified.current = outcome.runId;
      }
      // `/continue` resumes the last escalated run (#45); a verified one leaves nothing to resume.
      const task = runTask.current;
      lastEscalated.current =
        continuable(outcome) && task !== undefined ? { runId: outcome.runId, task } : undefined;
      if (outcome.failureReport) {
        lastReport.current = outcome.runId;
        add({
          kind: "line",
          tone: "dim",
          text: "a failure report was written: /report shows it and files it as a GitHub issue if you confirm",
        });
      }
      // A stopped plan always resumes where it stopped (#52); a run with a question resumes from
      // its frozen tests, or runs again with the answer when it stopped before them (#54).
      if (lastEscalated.current) {
        add({
          kind: "line",
          tone: "dim",
          text: outcome.plan
            ? "/continue <your answer> resumes the plan where it stopped"
            : "/continue <your answer> answers its question and resumes this run",
        });
      }
      setRun(undefined);
      setPending(undefined);
      setClarify(undefined);
      setStage(undefined);
    },
    [add, setRun, setClarify, tellChat],
  );
  const onPending = useCallback(
    (p: PendingPrompt | undefined) => {
      setPending(p);
      setClarify(p?.kind === "clarify" ? { prompt: p, answers: [] } : undefined);
      // A run's prompt takes the keys: the /skills list closes, and stays closed afterwards.
      if (p !== undefined) setSkillsOpen(false);
    },
    [setClarify],
  );

  useEffect(() => {
    if (!subscribe) return;
    return subscribe((e) => {
      // Compaction results and the truncation hint are lines of their own: shown whenever they
      // arrive (a `/compact` runs outside a chat turn).
      if (e.type === "truncation_suspected") {
        if (truncationShown.current) return;
        truncationShown.current = true;
        setEntries((cur) => [...cur, { kind: "line", tone: "warn", text: `⎿ ${e.hint}` }]);
        return;
      }
      if (e.type === "tokens_saved") {
        // Counted whenever it arrives; drawn (one dim line) only inside its live turn.
        const n = (x: number): number => (Number.isFinite(x) && x > 0 ? Math.floor(x) : 0);
        saved.current = {
          tokens: saved.current.tokens + n(e.tokens),
          calls: saved.current.calls + n(e.calls),
        };
      }
      if (e.type === "compaction" && e.phase !== "start") {
        const last = lastCompactionOf(e);
        if (last) lastCompaction.current = last;
        if (liveRef.current) liveRef.current = applyEvent(liveRef.current, e);
        const lines = compactionEntries(e);
        // What the live area finished goes first, then the result, in arrival order.
        flushLive();
        if (lines.length > 0) setEntries((cur) => [...cur, ...lines]);
        refreshStatus();
        return;
      }
      // Chat events belong to the turn live when they arrive. With none live (a late event of a
      // turn that already ended or was interrupted) they are dropped (M4): printed now, they
      // would land after the turn's last line, without their context.
      if (!liveRef.current) return;
      if (e.type === "usage") {
        const n = (x: number): number => (Number.isFinite(x) && x > 0 ? x : 0);
        const ctx = n(e.inputTokens) + n(e.outputTokens);
        // A server that reports no usage sends 0/0: keep the last known size (M6).
        if (ctx > 0) setContext(ctx);
      }
      liveRef.current = applyEvent(liveRef.current, e);
      // A tool_call is followed at once by its tool_result (the session emits both after the tool
      // ran): wait for the result rather than draw the line live and then print it again.
      if (e.type === "assistant_delta" || e.type === "tool_call") scheduleLive();
      else flushLive();
    });
  }, [subscribe, scheduleLive, flushLive, refreshStatus]);

  /** Runs `work` with the input busy; one at a time (chat turns, session swaps). */
  const exclusive = useCallback((work: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    work().finally(() => {
      inFlight.current = false;
      setBusy(false);
    });
  }, []);

  const sendChat = useCallback(
    (text: string) =>
      exclusive(async () => {
        const ac = new AbortController();
        turnAbort.current = ac;
        liveRef.current = newLive(pickVerb(), Date.now());
        setLive(liveRef.current);
        try {
          // Runs that ended since the last message reach the model through the session's run
          // notes (`tellChat`), fenced as data before this text, and stay until a turn succeeds.
          const turn = await sessionRef.current.send(text, ac.signal);
          learn(text);
          const { rest, streamed } = endLive();
          // Streamed text is the turn's text (its last part is the final answer): shown once.
          const final: TranscriptEntry[] =
            !streamed && turn.text.trim() !== "" ? [{ kind: "assistant", text: turn.text }] : [];
          add(...rest, ...final);
          if (turn.proposal) {
            add({ kind: "proposal", task: turn.proposal.task });
            setProposal(turn.proposal);
          } else if (turn.endedBy === "turn_limit") {
            note("(the turn stopped at its tool-call limit; send a message to continue)");
          }
        } catch (err) {
          // What already streamed stays, then why the turn ended: Esc or Ctrl-C, or an error.
          const { rest } = endLive();
          add(...rest, ac.signal.aborted ? { kind: "note", text: INTERRUPTED } : errorEntry(err));
        } finally {
          if (turnAbort.current === ac) turnAbort.current = undefined;
          refreshStatus();
        }
      }),
    [exclusive, add, note, endLive, refreshStatus, learn],
  );

  /** `/compact [focus]`: the live area shows the spinner; Esc (or Ctrl-C) cancels it. */
  const compactNow = useCallback(
    (focus: string | undefined) => {
      if (typeof sessionRef.current.compact !== "function") {
        return note("compaction is not available here", true);
      }
      exclusive(async () => {
        const ac = new AbortController();
        turnAbort.current = ac;
        liveRef.current = { ...newLive(COMPACTING_VERB, Date.now()), hint: ESC_CANCEL };
        setLive(liveRef.current);
        try {
          const out = await sessionRef.current.compact(focus, ac.signal);
          const { rest } = endLive();
          // A result that arrived before a late Esc stands: only an aborted outcome is a cancel.
          const cancelled = !out.ok && out.reason === "aborted";
          add(...rest, ...(cancelled ? [{ kind: "note", text: COMPACT_CANCELLED } as const] : []));
        } catch (err) {
          const { rest } = endLive();
          add(
            ...rest,
            ac.signal.aborted ? { kind: "note", text: COMPACT_CANCELLED } : errorEntry(err),
          );
        } finally {
          if (turnAbort.current === ac) turnAbort.current = undefined;
          refreshStatus();
        }
      });
    },
    [exclusive, add, note, endLive, refreshStatus],
  );

  /** `/context`: the card, from the session's status now (display-only, also during a run). */
  const showContext = useCallback(() => {
    const s = sessionRef.current;
    const gen = sessionGen.current;
    const view = viewOf(s);
    if (view === undefined) {
      return note(
        `compaction is not configured for this session · ${savedContextLine(saved.current).text}`,
      );
    }
    void statusOf(s).then((status) => {
      if (gen !== sessionGen.current) return;
      if (status === undefined) return note("the context status is not available now", true);
      setContextInfo({ status, view, last: lastCompaction.current, saved: saved.current });
    });
  }, [note]);

  const startRun = useCallback(
    (task: string, resume?: { runId: string; answer: string }, plan?: Plan) => {
      try {
        const handle = runController.start(task, {
          checkpoints: new Set(checkpoints),
          ...(resume ? { resume } : {}),
          ...(plan ? { plan } : {}),
        });
        runTask.current = task;
        setPending(undefined);
        setClarify(undefined);
        setStage(undefined);
        setRun(handle);
      } catch (err) {
        add(errorEntry(err));
      }
    },
    [runController, checkpoints, add, setRun, setClarify],
  );

  /**
   * Makes `next` the session, at once (call it inside `exclusive`, so the old one cannot send
   * again), and returns the old one for the caller to dispose. With `region`, a new transcript
   * region starts (`/clear`, `/resume`); without, the transcript stays (a `/model` pick resumed
   * the same conversation on another model).
   */
  const installSession = useCallback(
    (
      next: ChatSession,
      region?: { label: string; entries: (s: ChatSession) => TranscriptEntry[] },
    ): ChatSession => {
      const old = sessionRef.current;
      sessionRef.current = next;
      // Run notes the old session had not yet told go on in the new one (`/clear`, `/resume`).
      if (region && typeof old.pendingNotes === "function" && typeof next.addNote === "function") {
        const known = new Set(next.pendingNotes());
        for (const n of old.pendingNotes()) {
          if (!known.has(n)) next.addNote(n).catch(() => {});
        }
      }
      if (region) {
        // The old transcript stays in the terminal's scrollback above this separator.
        setEntries([
          { kind: "note", text: `${SEPARATOR} ${region.label} ${SEPARATOR}` },
          headerEntry(),
          ...sessionNotices(next),
          ...region.entries(next),
        ]);
        setRegion((r) => r + 1);
        lastCompaction.current = undefined;
        saved.current = { tokens: 0, calls: 0 };
        resetFiles(); // `/clear` and `/resume` list the repo afresh
      }
      setContext(undefined);
      sessionGen.current++;
      setContextInfo(undefined);
      setCtx(undefined);
      refreshStatus();
      // The new session re-resolved the skills: a trust given earlier is now in effect.
      setTrustedLater(false);
      return old;
    },
    [headerEntry, resetFiles, refreshStatus],
  );

  const swapSession = useCallback(
    (
      make: () => Promise<ChatSession>,
      entriesOf: (s: ChatSession) => TranscriptEntry[],
      label: string,
    ) =>
      exclusive(async () => {
        try {
          const old = installSession(await make(), { label, entries: entriesOf });
          await old.dispose();
        } catch (err) {
          add(errorEntry(err));
        }
      }),
    [exclusive, add, installSession],
  );

  /**
   * A `/model` pick: applied inside `exclusive`, so no turn, compaction or session swap starts
   * meanwhile. A pick that rebuilt the session (chat model or verifier) hands it back: it is
   * installed before anything can send again, then the old one is disposed, as `/resume` does.
   */
  const applyPick = useCallback(
    (role: RoutingRole, ref: RoutingModel | undefined) => {
      if (!routingControl) return;
      if (runRef.current || inFlight.current) {
        setModelOpen(false);
        return note(
          runRef.current ? PICK_IN_RUN : "refused: the chat is busy; pick after it is done",
          true,
        );
      }
      setApplying(true);
      exclusive(async () => {
        try {
          const pick = await routingControl.set(role, ref);
          if (!pick.ok) {
            note(pick.reason, true);
            return;
          }
          const old = pick.session ? installSession(pick.session) : undefined;
          note(pick.note);
          // As at start, /clear and /resume: the rebuilt session may check compaction same-family.
          if (pick.session) add(...sessionNotices(pick.session));
          await old?.dispose();
        } catch (err) {
          add(errorEntry(err));
        } finally {
          setApplying(false);
          setModelOpen(false);
        }
      });
    },
    [routingControl, exclusive, installSession, note, add],
  );

  const resume = useCallback(
    (id: string | undefined) => {
      if (!sessions) return note("sessions are not available here", true);
      if (id === undefined) {
        sessions.list().then(
          (list) => {
            if (list.length === 0) return note("no stored sessions");
            note(
              list
                .map(
                  (s) => `${s.id}  ${sanitize(s.title).replace(/\n/g, " ")}  ${age(s.updatedAt)}`,
                )
                .join("\n"),
            );
          },
          (err: unknown) => add(errorEntry(err)),
        );
        return;
      }
      swapSession(
        async () => {
          const known = (await sessions.list()).some((s) => s.id === id);
          if (!known) {
            throw new RewireError("session_not_found", `no stored session ${id} in this repo`);
          }
          return await sessions.resume(id);
        },
        historyEntries,
        `resumed session ${id}`,
      );
    },
    [sessions, swapSession, note, add],
  );

  /** `/diff` and `/merge`: the given run, else this session's last verified run, else the newest. */
  const withRunId = useCallback(
    (id: string | undefined, then: (id: string) => void) => {
      if (id !== undefined) return then(id);
      if (lastVerified.current !== undefined) return then(lastVerified.current);
      recentRuns(filesRepo, 20).then(
        (list) => {
          const v = list.find((r) => r.status === "verified");
          if (!v) return note("no verified run in this repo (/runs lists the runs)", true);
          then(v.runId);
        },
        (err: unknown) => add(errorEntry(err)),
      );
    },
    [filesRepo, note, add],
  );

  const runCommand = useCallback(
    (c: Command) => {
      // Which commands get used, and which fail to parse (#55): the name only, never arguments.
      logEvent("ui_command", {
        command: c.kind === "unknown" ? `unknown:${c.name.slice(0, 20)}` : c.kind,
      });
      switch (c.kind) {
        case "run":
          return startRun(c.task);
        case "plan": {
          if (!loadPlan) return note("plans are not available here", true);
          loadPlan(c.path).then(
            (plan) => {
              const task = renderPlan(plan);
              add({ kind: "proposal", task });
              setProposal({ task, plan });
            },
            (err: unknown) => add(errorEntry(err)),
          );
          return;
        }
        case "skills": {
          const skills = skillsNow();
          if (!skills || skills.found.length === 0) return note("no skills found");
          return setSkillsOpen(true);
        }
        case "continue": {
          const last = lastEscalated.current;
          const go = (runId: string, task: string): void => {
            learn(c.answer);
            startRun(task, { runId, answer: c.answer });
          };
          if (c.runId !== undefined) {
            if (c.runId.startsWith("plan-")) return go(c.runId, c.runId);
            if (last?.runId === c.runId) return go(last.runId, last.task);
            readRunSummary(filesRepo, c.runId).then(
              (s) => {
                if (!s) return note(`no run ${c.runId} in this repo (/runs lists them)`, true);
                if (s.status !== "escalated") {
                  return note(
                    `run ${c.runId} is ${s.status}: only an escalated run continues`,
                    true,
                  );
                }
                go(s.runId, s.task);
              },
              (err: unknown) => add(errorEntry(err)),
            );
            return;
          }
          if (last) return go(last.runId, last.task);
          // None in this session (a restart): the newest escalated run with a question, on disk.
          lastContinuable(filesRepo).then(
            (s) => {
              if (!s) {
                return note(
                  "no escalated run with a question to continue (/runs lists the runs; /continue <run-id> <answer> picks one)",
                  true,
                );
              }
              note(`continuing run ${s.runId}`);
              go(s.runId, s.task);
            },
            (err: unknown) => add(errorEntry(err)),
          );
          return;
        }
        case "runs":
          recentRuns(filesRepo).then(
            (list) => note(list.length === 0 ? "no runs in this repo yet" : runsText(list)),
            (err: unknown) => add(errorEntry(err)),
          );
          return;
        case "diff":
          withRunId(c.runId, (id) =>
            runDiff(filesRepo, id).then(
              (d) => note(diffText(id, d.stat, d.patch)),
              (err: unknown) => add(errorEntry(err)),
            ),
          );
          return;
        case "merge":
          withRunId(c.runId, (id) =>
            mergeCheck(filesRepo, id).then(
              (m) =>
                setMergeDraft({
                  runId: id,
                  question: `Merge ${m.branch} into ${m.into}? Type y and Enter to merge, n to skip.`,
                }),
              (err: unknown) => add(errorEntry(err)),
            ),
          );
          return;
        case "memory":
          if (!memory) return note("memory is not available here", true);
          return showMemory(c.trust ? memory.trust() : memory.view());
        case "remember":
          if (!memory) return note("memory is not available here", true);
          return showMemory(memory.remember(c.text, c.global));
        case "forget":
          if (!memory) return note("memory is not available here", true);
          return showMemory(memory.forget(c.id));
        case "checkpoints":
          if (c.set) setCheckpoints(c.set);
          return note(describeCheckpoints(c.set ?? checkpoints));
        case "model": {
          if (routingControl) {
            if (!runRef.current) return setModelOpen(true);
            // The routing a run uses never changes mid-run: show it, and why there is no picker.
            note(routingLines(routingControl.current()));
            return note(PICK_IN_RUN, true);
          }
          const text = typeof routing === "function" ? routing() : routing;
          return note(text ?? "model routing is not available here");
        }
        case "resume":
          return resume(c.id);
        case "clear":
          if (!sessions) return note("sessions are not available here", true);
          return swapSession(
            () => sessions.create(),
            () => [],
            "new session",
          );
        case "compact":
          return compactNow(c.focus);
        case "context":
          return showContext();
        case "report": {
          const id = lastReport.current;
          if (!reports) return note("failure reports are not available here", true);
          if (id === undefined) {
            return note(
              "no failed run with a report in this session (rewire report <run-id>)",
              true,
            );
          }
          reports.read(id).then(
            (r) => {
              // The exact text that would be filed, printed once; the question below it.
              add({ kind: "note", text: `Title: ${r.title}\n\n${r.body}` });
              setReportDraft(r);
            },
            (err: unknown) => add(errorEntry(err)),
          );
          return;
        }
        case "publish":
          if (!publish) return note("publishing is not available here", true);
          publish(c.args).then(
            (out) => note(out), // the note renders through <Safe>, which redacts
            (err: unknown) => add(errorEntry(err)),
          );
          return;
        case "doctor":
          if (!doctor) return note("doctor is not available here", true);
          doctor().then(
            (out) => note(out), // the note renders through <Safe>, which redacts
            (err: unknown) => add(errorEntry(err)),
          );
          return;
        case "help":
          return note(HELP);
        case "exit":
          return onExit?.(0);
        case "skip":
          return note("no question is waiting");
        case "error":
          return note(c.message, true);
        case "unknown":
          return note(`unknown command ${c.name}`, true);
      }
    },
    [
      startRun,
      skillsNow,
      checkpoints,
      routing,
      routingControl,
      resume,
      sessions,
      swapSession,
      doctor,
      publish,
      reports,
      onExit,
      note,
      add,
      compactNow,
      showContext,
      memory,
      showMemory,
      learn,
      loadPlan,
      filesRepo,
      withRunId,
    ],
  );

  /** One typed line while a clarification is pending: the next answer, or `/skip`. */
  const answerClarify = useCallback(
    (c: Clarify, value: string | null) => {
      const run = runRef.current;
      if (!run) return;
      const answers = value === null ? null : [...c.answers, value];
      if (answers !== null && answers.length < c.prompt.questions.length) {
        setClarify({ prompt: c.prompt, answers });
        return;
      }
      // A question-less prompt is answered by any line, with no answers.
      const reply = answers?.slice(0, c.prompt.questions.length) ?? null;
      if (!run.answer(c.prompt, reply)) note(STALE_PROMPT, true);
      setClarify(undefined);
    },
    [note, setClarify],
  );

  const submit = useCallback(
    (line: string) => {
      if (inFlight.current) return;
      add({ kind: "user", text: line });
      const cmd = parseCommand(line);
      // A pending y/n question takes a line: one that is or starts with a yes/no word answers it.
      // When unsure (a question, "yes but …") the question stays open and is asked again; a slash
      // command still runs.
      const draft = mergeDraftRef.current;
      if (
        proposalRef.current !== undefined ||
        reportDraftRef.current !== undefined ||
        draft !== undefined
      ) {
        const answer = confirmWord(line);
        const decide =
          proposalRef.current !== undefined
            ? onProposalRef.current
            : reportDraftRef.current !== undefined
              ? onReportRef.current
              : onMergeRef.current;
        if (answer !== undefined) return decide(answer === "yes");
        if (cmd === undefined) {
          return note(
            proposalRef.current !== undefined
              ? PROPOSAL_ASK_AGAIN
              : "still waiting: type y and Enter, or n to skip",
            true,
          );
        }
      }
      const clarify = clarifyRef.current;
      const run = runRef.current;
      if (run) {
        if (cmd === undefined) {
          if (clarify) return answerClarify(clarify, literalText(line));
          // Read-only chat during a run (the chat sandbox cannot write); the model learns the
          // stage through `run_status` and, at the end, the outcome note.
          if (chatInRunShown.current !== run) {
            chatInRunShown.current = run;
            add({ kind: "line", tone: "dim", text: CHAT_IN_RUN });
          }
          return sendChat(literalText(line));
        }
        if (cmd.kind === "skip" && clarify) return answerClarify(clarify, null);
        if (!allowedInRun(cmd)) {
          return note(`${RUN_ACTIVE} (it is at ${stageRef.current ?? "its start"})`, true);
        }
        return runCommand(cmd);
      }
      if (cmd === undefined) return sendChat(literalText(line));
      runCommand(cmd);
    },
    [add, note, answerClarify, runCommand, sendChat],
  );

  const onProposal = useCallback(
    (yes: boolean, setAside = false) => {
      const p = proposal;
      setProposal(undefined);
      if (p === undefined) return;
      logEvent("ui_proposal", {
        kind: p.plan ? "plan" : "run",
        answer: yes ? "yes" : setAside ? "set_aside" : "no",
      });
      if (yes) {
        startRun(p.task, undefined, p.plan);
        if (runRef.current) tellChat(PROPOSAL_RUN);
      } else if (setAside) {
        note("not run: the proposal was set aside (ask again, or /run the task)");
        tellChat("The user set your proposal aside: it was not run.");
      } else {
        note("not run");
        tellChat(PROPOSAL_DECLINED);
      }
    },
    [proposal, startRun, note, tellChat],
  );

  const onMerge = useCallback(
    (yes: boolean) => {
      const draft = mergeDraftRef.current;
      mergeDraftRef.current = undefined;
      setMergeDraft(undefined);
      if (!draft) return;
      if (!yes) return note("not merged");
      mergeRun(filesRepo, draft.runId).then(
        (out) => {
          note(out);
          tellChat(`The user merged run ${draft.runId}: ${out}.`);
        },
        (err: unknown) => add(errorEntry(err)),
      );
    },
    [filesRepo, note, add, tellChat],
  );

  /** A skill turned on or off, or installed: the rebuilt session takes over (same conversation). */
  const onSkillsChange = useCallback(
    (c: SkillsChange) => {
      if (!c.ok) return note(c.reason, true);
      if (c.session === undefined) return note(c.note);
      exclusive(async () => {
        const old = installSession(c.session as ChatSession);
        note(c.note);
        await old.dispose();
      });
    },
    [exclusive, installSession, note],
  );

  const onReport = useCallback(
    (yes: boolean, _setAside = false) => {
      const draft = reportDraft;
      setReportDraft(undefined);
      if (!draft || !reports) return;
      if (!yes) return note("not filed");
      note("filing…");
      reports.file(draft.title, draft.body).then(
        (url) => note(`filed: ${url}`),
        (err: unknown) => add(errorEntry(err)),
      );
    },
    [reportDraft, reports, note, add],
  );

  proposalRef.current = proposal;
  reportDraftRef.current = reportDraft;
  mergeDraftRef.current = mergeDraft;
  onMergeRef.current = onMerge;
  onProposalRef.current = onProposal;
  onReportRef.current = onReport;

  const onTrust = useCallback(
    (trusted: boolean) => {
      setTrustOpen(false);
      if (trusted) {
        setTrustedLater(true);
        note(TRUSTED_LATER);
      } else note("repo skills stay pending for this session");
    },
    [note],
  );

  /** The `/skills` review row: the trust prompt replaces the list (never during a run). */
  const openTrust = useCallback(() => {
    setSkillsOpen(false);
    if (!runRef.current) setTrustOpen(true);
  }, []);

  /** Esc in the live area: aborts the turn's signal, like the Ctrl-C machine's abortTurn. */
  // Esc stops only the chat turn, also during a run (a run is stopped by Ctrl-C, twice).
  const abortTurn = useCallback(() => {
    turnAbort.current?.abort();
  }, []);
  const trustSkills = trustOpen ? skillsNow() : undefined;
  /** The `/skills` list, re-read on every render (a `/clear` may re-resolve the skills). */
  const listSkills = skillsOpen ? skillsNow() : undefined;
  const checkpointOpen = run !== undefined && pending?.kind === "checkpoint";
  // A checkpoint owns the keys: the /context card gives way to it.
  const contextOpen = contextInfo !== undefined && !checkpointOpen;
  // The picker gives way to a checkpoint too (a run handed in while it is open).
  const pickerOpen = modelOpen && routingControl !== undefined && !checkpointOpen;
  // The /skills list gives way to a run's prompt (checkpoint or clarification), which also closes
  // it (`onPending`); it is read-only during a run.
  const skillsListOpen = listSkills !== undefined && !checkpointOpen && clarify === undefined;
  const inputOff = trustOpen || checkpointOpen || contextOpen || pickerOpen || skillsListOpen;
  const mode =
    run !== undefined && pending?.kind === "checkpoint"
      ? `checkpoint: ${pending.checkpoint.kind}`
      : run !== undefined
        ? `run: ${stage ?? "starting"}${live !== undefined ? " · chat thinking" : ""}`
        : live !== undefined
          ? live.compacting !== undefined
            ? "compacting"
            : "thinking"
          : "chat";

  return (
    <Box flexDirection="column">
      <Transcript entries={entries} region={region} />
      <Box ref={aboveRef} flexDirection="column">
        {run ? (
          <RunView run={run} onDone={onRunDone} onPending={onPending} onStage={setStage} />
        ) : null}
        {clarify ? (
          <ClarifyPanel questions={clarify.prompt.questions} index={clarify.answers.length} />
        ) : null}
      </Box>
      {proposal !== undefined ? (
        <ProposalCard {...(proposal.plan ? { planTasks: proposal.plan.tasks.length } : {})} />
      ) : null}
      {reportDraft !== undefined && reports ? (
        <ConfirmCard
          question={`File the report above as an issue on ${reports.issueRepo} with your gh login? Type y and Enter to file it, n to skip.`}
        />
      ) : null}
      {mergeDraft !== undefined ? <ConfirmCard question={mergeDraft.question} /> : null}
      {trustOpen && trustSkills ? (
        <TrustPrompt
          pending={trustSkills.pendingRepo}
          found={trustSkills.found}
          repo={trustSkills.repo}
          trustFile={trustSkills.trustFile}
          onDone={onTrust}
        />
      ) : null}
      {contextOpen && contextInfo ? (
        <ContextPanel
          info={contextInfo}
          onClose={() => setContextInfo(undefined)}
          isActive={contextOpen}
          reserved={around}
        />
      ) : null}
      {pickerOpen && routingControl ? (
        <ModelPicker
          control={routingControl}
          onPick={applyPick}
          onClose={() => setModelOpen(false)}
          applying={applying}
        />
      ) : null}
      {skillsListOpen && listSkills ? (
        <SkillsPicker
          skills={listSkills}
          trustedLater={trustedLater}
          // No trust prompt during a run (as before): the list is read-only then.
          canReview={run === undefined && listSkills.pendingRepo.length > 0 && !trustedLater}
          onReview={openTrust}
          onClose={() => setSkillsOpen(false)}
          {...(skillsControl ? { control: skillsControl, onChange: onSkillsChange } : {})}
          readOnly={run !== undefined}
        />
      ) : null}
      {live ? (
        <LiveTurn
          state={live}
          onInterrupt={abortTurn}
          interruptible={
            !checkpointOpen &&
            proposal === undefined &&
            reportDraft === undefined &&
            !trustOpen &&
            !popup &&
            !contextOpen &&
            !pickerOpen &&
            !skillsListOpen
          }
          maxRows={rows - LIVE_RESERVED_ROWS}
        />
      ) : null}
      <Box ref={belowRef} flexDirection="column">
        <InputBox
          busy={busy}
          disabled={inputOff || live !== undefined}
          // A clarification answer is free text: `?` types there.
          helpKey={clarify === undefined}
          // ...and so do `/` and `@`: no command menu or file picker there.
          popups={clarify === undefined}
          onSubmit={submit}
          inRun={run !== undefined}
          files={files}
          onWantFiles={wantFiles}
          onPopup={setPopup}
        />
        <StatusLine
          model={routingControl?.current().spec.model ?? modelsProp?.chat}
          context={context}
          ctx={ctx}
          checkpoints={checkpointsShort(checkpoints)}
          mode={mode}
        />
      </Box>
    </Box>
  );
}
