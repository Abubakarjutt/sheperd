import type { CheckpointKind } from "@rewire/core";
import { RUN_ID_RE } from "@rewire/session";

/** A parsed slash command. `error` is a usage problem to show; `unknown` names the command. */
export type Command =
  | { kind: "run"; task: string }
  | { kind: "plan"; path: string }
  | { kind: "continue"; answer: string; runId?: string }
  | { kind: "runs" }
  | { kind: "diff"; runId?: string }
  | { kind: "merge"; runId?: string }
  | { kind: "report" }
  | { kind: "publish"; args: string[] }
  | { kind: "memory"; trust: boolean }
  | { kind: "remember"; text: string; global: boolean }
  | { kind: "forget"; id: string }
  | { kind: "skills" }
  | { kind: "checkpoints"; set?: Set<CheckpointKind> }
  | { kind: "model" }
  | { kind: "resume"; id?: string }
  | { kind: "clear" }
  | { kind: "compact"; focus?: string }
  | { kind: "context" }
  | { kind: "doctor" }
  | { kind: "help" }
  | { kind: "exit" }
  | { kind: "skip" }
  | { kind: "error"; message: string }
  | { kind: "unknown"; name: string };

/** The TUI's checkpoint defaults: pause after the contract and after the tests, not before commit. */
export const DEFAULT_CHECKPOINTS: ReadonlySet<CheckpointKind> = new Set<CheckpointKind>([
  "contract",
  "tests",
]);

const KINDS: readonly CheckpointKind[] = ["contract", "tests", "commit"];

/** One slash command for `/help` and the `/` menu. `args` is shown after the name. */
export type CommandHelp = {
  /** Without the slash. */
  name: string;
  /** Usage hint after the name; absent when the command takes no arguments. */
  args?: string;
  /** Whether the arguments are required (`/run <task>`) or optional (`/resume [id]`). */
  argsRequired?: boolean;
  description: string;
  /** Listed (and allowed) while a gated run is active. */
  inRun: boolean;
};

/** The one command table: `/help` and the `/` menu are both built from it, so they cannot drift. */
export const COMMAND_HELP: readonly CommandHelp[] = [
  {
    name: "run",
    args: "<task>",
    argsRequired: true,
    description: "start a gated run directly",
    inRun: false,
  },
  {
    name: "plan",
    args: "<file>",
    argsRequired: true,
    description: "run a Markdown plan: one gated run per task, approved once",
    inRun: false,
  },
  {
    name: "continue",
    args: "[run-id] <answer>",
    argsRequired: true,
    description: "resume an escalated run (default: the last one) or stopped plan with your answer",
    inRun: false,
  },
  {
    name: "runs",
    description: "recent runs: status, stage and open question",
    inRun: true,
  },
  {
    name: "diff",
    args: "[run-id]",
    description: "a verified run's changes (stat and patch) against your branch",
    inRun: true,
  },
  {
    name: "merge",
    args: "[run-id]",
    description: "merge a verified run's branch into yours, after you confirm (clean tree only)",
    inRun: false,
  },
  {
    name: "report",
    description: "show the last failed run's report; file it as a GitHub issue if you confirm",
    inRun: false,
  },
  {
    name: "publish",
    args: "[push|pr|off|<run-id>]",
    description: "auto-publish verified runs here: push, or open PRs (--draft, --auto-merge)",
    inRun: true,
  },
  { name: "skills", description: "list skills; review pending repo skills", inRun: true },
  {
    name: "memory",
    args: "[trust]",
    description: "show what rewire knows from AGENTS.md; trust approves this repo's file",
    inRun: true,
  },
  {
    name: "remember",
    args: "[--global] <note>",
    argsRequired: true,
    description: "add a note to this project's AGENTS.md (--global: every project)",
    inRun: false,
  },
  {
    name: "forget",
    args: "<id>",
    argsRequired: true,
    description: "remove a learned note by its id (see /memory)",
    inRun: false,
  },
  {
    name: "checkpoints",
    args: "[contract] [tests] [commit] | off",
    description: "show or set where runs pause for approval",
    inRun: true,
  },
  { name: "model", description: "choose the model for each role", inRun: true },
  {
    name: "resume",
    args: "[id]",
    description: "list stored sessions, or resume one",
    inRun: false,
  },
  {
    name: "clear",
    description: "start a fresh session (the old one stays resumable)",
    inRun: false,
  },
  {
    name: "compact",
    args: "[focus]",
    description: "compact the chat context now (optionally on a focus)",
    inRun: false,
  },
  {
    name: "context",
    description: "show the context size, its limit and the session record",
    inRun: true,
  },
  { name: "doctor", description: "check prerequisites", inRun: false },
  { name: "skip", description: "decline a run's clarification questions", inRun: true },
  { name: "help", description: "this list", inRun: true },
  { name: "exit", description: "quit", inRun: false },
];

/** `/name args`, as `/help` and the menu show it. */
export const commandUsage = (c: CommandHelp): string =>
  c.args === undefined ? `/${c.name}` : `/${c.name} ${c.args}`;

const HELP_COL = 19;

export const HELP = [
  ...COMMAND_HELP.flatMap((c) => {
    const usage = commandUsage(c);
    // A usage too long for the column gets the description on its own line.
    return usage.length < HELP_COL
      ? [`${usage.padEnd(HELP_COL)}${c.description}`]
      : [usage, `${"".padEnd(HELP_COL)}${c.description}`];
  }),
  `${"//text".padEnd(HELP_COL)}send text that starts with a slash`,
].join("\n");

const IN_RUN = new Set(COMMAND_HELP.filter((c) => c.inRun).map((c) => c.name));

/** Commands that work while a run is active (the others would race it or the session). */
export function allowedInRun(c: Command): boolean {
  if (c.kind === "checkpoints") return c.set === undefined;
  return IN_RUN.has(c.kind);
}

/**
 * True when `line` is a slash command. A line starting with `//` is not: it is chat text with one
 * leading slash removed (see `literalText`), so a message can start with a path like `/etc`.
 */
export function isCommand(line: string): boolean {
  return line.startsWith("/") && !line.startsWith("//");
}

/** The chat text to send for a non-command line: `//x` becomes `/x`, anything else is unchanged. */
export function literalText(line: string): string {
  return line.startsWith("//") ? line.slice(1) : line;
}

function checkpoints(args: string[]): Command {
  if (args.length === 0) return { kind: "checkpoints" };
  if (args.length === 1 && args[0] === "off") return { kind: "checkpoints", set: new Set() };
  const set = new Set<CheckpointKind>();
  for (const a of args) {
    if (!(KINDS as readonly string[]).includes(a)) {
      return {
        kind: "error",
        message: `unknown checkpoint ${a}: use contract, tests, commit, or off alone`,
      };
    }
    set.add(a as CheckpointKind);
  }
  return { kind: "checkpoints", set };
}

/** Parses one submitted line. Undefined when the line is not a command (chat text). */
export function parseCommand(line: string): Command | undefined {
  if (!isCommand(line)) return undefined;
  const m = /^(\S*)([\s\S]*)$/.exec(line) as RegExpExecArray;
  const name = m[1] as string;
  const rest = (m[2] as string).trim();
  const args = rest === "" ? [] : rest.split(/\s+/);
  switch (name) {
    case "/run":
      return rest === ""
        ? { kind: "error", message: "usage: /run <task>" }
        : { kind: "run", task: rest };
    case "/plan":
      return rest === ""
        ? { kind: "error", message: "usage: /plan <file>" }
        : { kind: "plan", path: rest };
    case "/continue": {
      if (rest === "") {
        return {
          kind: "error",
          message: "usage: /continue [run-id] <your answer to the run's question>",
        };
      }
      const first = args[0] as string;
      if (RUN_ID_RE.test(first)) {
        const answer = rest.slice(first.length).trim();
        return answer === ""
          ? { kind: "error", message: `usage: /continue ${first} <your answer>` }
          : { kind: "continue", runId: first, answer };
      }
      return { kind: "continue", answer: rest };
    }
    case "/runs":
      return { kind: "runs" };
    case "/diff":
    case "/merge": {
      const kind = name === "/diff" ? "diff" : "merge";
      if (args.length === 0) return { kind };
      return args.length === 1 && RUN_ID_RE.test(args[0] as string)
        ? { kind, runId: args[0] as string }
        : { kind: "error", message: `usage: ${name} [run-id]` };
    }
    case "/checkpoints":
      return checkpoints(args);
    case "/memory":
      if (rest === "") return { kind: "memory", trust: false };
      return rest === "trust"
        ? { kind: "memory", trust: true }
        : { kind: "error", message: "usage: /memory [trust]" };
    case "/remember": {
      const global = args[0] === "--global";
      const text = global ? rest.slice("--global".length).trim() : rest;
      return text === ""
        ? { kind: "error", message: "usage: /remember [--global] <note>" }
        : { kind: "remember", text, global };
    }
    case "/forget":
      return args.length === 1 && /^[0-9a-f]{8}$/.test(args[0] as string)
        ? { kind: "forget", id: args[0] as string }
        : { kind: "error", message: "usage: /forget <id> (the 8-character id /memory shows)" };
    case "/publish":
      return { kind: "publish", args };
    case "/resume":
      return args[0] === undefined ? { kind: "resume" } : { kind: "resume", id: args[0] };
    case "/compact":
      return rest === "" ? { kind: "compact" } : { kind: "compact", focus: rest };
    case "/models":
      return { kind: "model" };
    case "/report":
    case "/context":
    case "/skills":
    case "/model":
    case "/clear":
    case "/doctor":
    case "/help":
    case "/exit":
    case "/skip":
      return { kind: name.slice(1) as "skills" };
    default:
      return { kind: "unknown", name };
  }
}

/** `/checkpoints` display text. */
export function describeCheckpoints(set: ReadonlySet<CheckpointKind>): string {
  const on = KINDS.filter((k) => set.has(k));
  return `checkpoints: ${on.length === 0 ? "off" : on.join(", ")}`;
}

/** "2m ago" style age for `/resume`. */
export function age(then: Date, now: number = Date.now()): string {
  const s = Math.max(0, Math.floor((now - then.getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

const YES = new Set([
  "y",
  "yes",
  "yep",
  "yeah",
  "ok",
  "okay",
  "sure",
  "go",
  "go ahead",
  "do it",
  "run",
  "run it",
  "start",
  "start it",
  "proceed",
  "continue",
  "confirm",
  "approve",
  "approved",
  "lgtm",
]);
const NO = new Set([
  "n",
  "no",
  "nope",
  "cancel",
  "stop",
  "skip",
  "don't",
  "dont",
  "not now",
  "decline",
  "abort",
]);

/** Words that make a "yes …" line unsure: it asks for something besides the yes. */
const HEDGE =
  /\b(but|except|first|before|wait|instead|change|not|don't|dont|no|hold|however|only if)\b|\?/u;

/**
 * A submitted line as the answer to a pending y/n question (a run proposal, filing a report):
 * "yes" for a line that is, or starts with, a yes word or phrase (y, yes, "Yes go ahead", "yes,
 * please", "ok go", "go for it", "yes run it") and adds no condition; "no" for one that is, or
 * starts with, a no word (n, no, cancel, "no, wait"); undefined when unsure (a question, "yes
 * but …", anything else): the caller keeps the question open and asks again.
 */
export function confirmWord(line: string): "yes" | "no" | undefined {
  const w = line
    .trim()
    .toLowerCase()
    .replace(/[’]/gu, "'")
    .replace(/[.!\s]+$/u, "")
    .replace(/\s+/gu, " ");
  if (YES.has(w)) return "yes";
  if (NO.has(w)) return "no";
  const words = w.split(/[\s,;:.!]+/u).filter((x) => x !== "");
  // The longest leading phrase of up to three words that is a yes or no word.
  for (let n = Math.min(3, words.length); n >= 1; n--) {
    const lead = words.slice(0, n).join(" ");
    const rest = words.slice(n).join(" ");
    if (NO.has(lead)) return "no";
    if (YES.has(lead) || lead === "go for it") {
      return HEDGE.test(rest) || /\?/u.test(w) ? undefined : "yes";
    }
  }
  return undefined;
}
