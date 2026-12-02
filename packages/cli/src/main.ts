#!/usr/bin/env node
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { BUNDLE_VERSION, logEvent, RewireError, startLogging } from "@rewire/core";
import { CALIBRATE_USAGE, calibrateCommand } from "./calibrate.js";
import { runDoctor } from "./doctor.js";
import { INDEX_USAGE, indexCommand } from "./index-command.js";
import { isInteractive, tuiRequiresTty } from "./interactive.js";
import { LOGS_USAGE, logsCommand } from "./logs-command.js";
import { MEMORY_USAGE, memoryCommand } from "./memory-command.js";
import { effectivePlatform, isSupported, PLATFORM_MESSAGE } from "./platform.js";
import { PUBLISH_USAGE, parsePublishArgs, publishCommand, publishStorePath } from "./publish.js";
import { REPORT_USAGE, reportCommand } from "./report-command.js";
import { formatError, runCommand } from "./run.js";
import { RUNS_USAGE, runsCommand } from "./runs-command.js";
import { oneLine } from "./sanitize.js";
import { installSigint, onProcessSigint } from "./sigint.js";
import { SKILLS_USAGE, skillsCommand } from "./skills-command.js";
import { xdgDirs } from "./xdg.js";

const USAGE = `usage:
  rewire                      (on a terminal: the interactive session)
  rewire --version
  rewire chat [--repo <path>] [--models <file>]
  rewire run <task> [--repo <path>] [--models <file>] [--headless] [--no-web] [--no-memory] [--no-publish]
  rewire run --task-file <path> [--repo <path>] [--models <file>] [--headless] [--no-web] [--no-memory] [--no-publish]
  rewire run --resume <run-id> --answer <text> [--repo <path>] [--models <file>] [--headless] [--no-web] [--no-memory] [--no-publish]
  rewire plan <file> [--repo <path>] [--models <file>] [--headless] [--no-web] [--no-memory] [--no-publish]
  rewire plan --resume <plan-id> --answer <text> [--repo <path>] [--models <file>] [--headless]
  rewire doctor [--models <file>] [--repo <path>]
  rewire index [--repo <path>] [--rebuild]
  rewire report <run-id> [--repo <path>]
  rewire runs [--repo <path>]   |   rewire diff <run-id>   |   rewire merge <run-id>   [--repo <path>]
  rewire publish [status|push|pr|off|<run-id>] [--remote <name>] [--base <branch>] [--draft] [--auto-merge] [--repo <path>]
  rewire skills [list|search <words>|on <name>|off <name>|install <source>] [--repo <path>]
  rewire memory [show|trust|remember [--global] <note>|forget <id>] [--repo <path>]
  rewire logs [--days <n>] [--path]   (a summary of rewire's diagnostics log)
  rewire calibrate <provider:model> [--max <tokens>] [--yes] [--models <file>] [--fresh]
`;

/** `rewire 0.1.0-beta.8`, or, run from a source checkout, `rewire (source checkout)`. */
export function versionLine(version: string | undefined = BUNDLE_VERSION): string {
  return version === undefined ? "rewire (source checkout)" : `rewire ${version}`;
}

async function drain(): Promise<void> {
  await new Promise<void>((r) => process.stdout.write("", () => r()));
  await new Promise<void>((r) => process.stderr.write("", () => r()));
}

async function main(argv: string[]): Promise<number> {
  const env = process.env;
  if (!isSupported(effectivePlatform(env))) {
    process.stderr.write(`${PLATFORM_MESSAGE}\n`);
    return 1;
  }
  const [command, ...rest] = argv;
  if (command === undefined && isInteractive(process)) return await chat([]);
  if (command === "--version" || command === "-v" || command === "version") {
    process.stdout.write(`${versionLine()}\n`);
    return 0;
  }
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(USAGE);
    return command === undefined ? 1 : 0;
  }
  if (command === "chat") return await chat(rest);
  if (command === "calibrate") return await calibrate(rest);
  if (command === "index") return await index(rest);
  if (command === "report") return await report(rest);
  if (command === "runs" || command === "diff" || command === "merge") {
    return await runs(command, rest);
  }
  if (command === "skills") return await skills(rest);
  if (command === "memory") return await memory(rest);
  if (command === "publish") return await publish(rest);
  if (command === "logs") return await logs(rest);
  if (command !== "run" && command !== "plan" && command !== "doctor") {
    process.stderr.write(`unknown command: ${JSON.stringify(command.slice(0, 40))}\n${USAGE}`);
    return 1;
  }
  try {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        repo: { type: "string" },
        models: { type: "string" },
        "task-file": { type: "string" },
        headless: { type: "boolean", default: false },
        "no-web": { type: "boolean", default: false },
        "no-memory": { type: "boolean", default: false },
        "no-publish": { type: "boolean", default: false },
        resume: { type: "string" },
        answer: { type: "string" },
      },
    });
    if (command === "doctor") {
      return await runDoctor(values.models, effectivePlatform(env), {
        stdout: process.stdout,
        env,
        cwd: process.cwd(),
        repo: values.repo,
      });
    }
    const ac = new AbortController();
    installSigint({
      on: (h) => process.on("SIGINT", h),
      abort: () => ac.abort(),
      exit: (c) => process.exit(c),
      notify: () =>
        process.stderr.write("interrupted: stopping the run (Ctrl-C again to force quit)\n"),
    });
    if (positionals.length > 1) {
      process.stderr.write(
        command === "plan"
          ? "usage: rewire plan <file> (one plan file)\n"
          : "usage: quote the task as one argument\n",
      );
      return 1;
    }
    const isPlan = command === "plan";
    if (isPlan && positionals[0] === undefined && values.resume === undefined) {
      process.stderr.write(`usage: rewire plan <file>\n${USAGE}`);
      return 1;
    }
    return await runCommand(
      {
        ...(isPlan ? { planFile: positionals[0] } : { task: positionals[0] }),
        taskFile: values["task-file"],
        repo: values.repo,
        models: values.models,
        headless: values.headless === true,
        noWeb: values["no-web"] === true,
        noMemory: values["no-memory"] === true,
        noPublish: values["no-publish"] === true,
        resume: values.resume,
        answer: values.answer,
      },
      {
        stdout: process.stdout,
        stderr: process.stderr,
        stdin: process.stdin,
        env,
        cwd: process.cwd(),
      },
      ac.signal,
      () => ac.abort(),
    );
  } catch (e) {
    if (e instanceof Error && (e as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS")) {
      process.stderr.write(`${oneLine(e.message, 300)}\n${USAGE}`);
      return 1;
    }
    process.stderr.write(`${formatError(e)}\n`);
    return 1;
  }
}

/** `rewire calibrate`: first Ctrl-C stops after the lengths already recorded (exit 130), the second force-quits. */
async function calibrate(args: string[]): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        max: { type: "string" },
        models: { type: "string" },
        yes: { type: "boolean", default: false },
        fresh: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    if (values.help === true) {
      process.stdout.write(CALIBRATE_USAGE);
      return 0;
    }
    if (positionals.length !== 1) {
      process.stderr.write(`usage: rewire calibrate takes exactly one model\n${CALIBRATE_USAGE}`);
      return 1;
    }
    const ac = new AbortController();
    installSigint({
      on: (h) => process.on("SIGINT", h),
      abort: () => ac.abort(),
      exit: (c) => process.exit(c),
      notify: () =>
        process.stderr.write(
          "interrupted: stopping calibration, completed lengths are kept (Ctrl-C again to force quit)\n",
        ),
    });
    return await calibrateCommand(
      {
        model: positionals[0],
        max: values.max,
        models: values.models,
        yes: values.yes === true,
        fresh: values.fresh === true,
      },
      { stdout: process.stdout, stderr: process.stderr, env: process.env, cwd: process.cwd() },
      ac.signal,
    );
  } catch (e) {
    if (e instanceof Error && (e as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS")) {
      process.stderr.write(`${oneLine(e.message, 300)}\n${CALIBRATE_USAGE}`);
      return 1;
    }
    process.stderr.write(`${formatError(e)}\n`);
    return 1;
  }
}

/** `rewire index`: Ctrl-C stops the build (exit 130, nothing saved). */
/** `rewire report <run-id>` (#47): show a run's failure report, file it only after a yes. */
async function report(args: string[]): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { repo: { type: "string" }, help: { type: "boolean", short: "h", default: false } },
    });
    if (values.help === true) {
      process.stdout.write(REPORT_USAGE);
      return 0;
    }
    const [runId, ...extra] = positionals;
    if (runId === undefined || extra.length > 0) {
      process.stderr.write(REPORT_USAGE);
      return 1;
    }
    return await reportCommand(
      { runId, repo: values.repo },
      {
        stdout: process.stdout,
        stdin: process.stdin,
        cwd: process.cwd(),
        interactive: isInteractive(process),
      },
    );
  } catch (e) {
    process.stderr.write(`${formatError(e)}\n`);
    return 1;
  }
}

/** `rewire runs`, `rewire diff <run-id>`, `rewire merge <run-id>` (merge asks first). */
async function runs(command: "runs" | "diff" | "merge", args: string[]): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { repo: { type: "string" }, help: { type: "boolean", short: "h", default: false } },
    });
    if (values.help === true) {
      process.stdout.write(RUNS_USAGE);
      return 0;
    }
    const [runId, ...extra] = positionals;
    const wantsId = command !== "runs";
    if (extra.length > 0 || (wantsId ? runId === undefined : runId !== undefined)) {
      process.stderr.write(RUNS_USAGE);
      return 1;
    }
    return await runsCommand(
      { command, repo: values.repo, ...(runId !== undefined ? { runId } : {}) },
      {
        stdout: process.stdout,
        stdin: process.stdin,
        cwd: process.cwd(),
        interactive: isInteractive(process),
      },
    );
  } catch (e) {
    process.stderr.write(`${formatError(e)}\n`);
    return 1;
  }
}

/** `rewire skills …` (#48): list, search, turn on or off for a project, install. */
async function skills(args: string[]): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        repo: { type: "string" },
        on: { type: "boolean", default: false },
        replace: { type: "boolean", default: false },
        yes: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    if (values.help === true) {
      process.stdout.write(SKILLS_USAGE);
      return 0;
    }
    const [action, ...rest] = positionals;
    return await skillsCommand(
      {
        action,
        args: rest,
        repo: values.repo,
        on: values.on === true,
        replace: values.replace === true,
        yes: values.yes === true,
      },
      {
        stdout: process.stdout,
        stdin: process.stdin,
        cwd: process.cwd(),
        env: process.env,
        interactive: isInteractive(process),
      },
    );
  } catch (e) {
    process.stderr.write(`${formatError(e)}\n`);
    return 1;
  }
}

/** `rewire memory …` (#50): show, approve and edit the AGENTS.md notes. */
async function memory(args: string[]): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        repo: { type: "string" },
        global: { type: "boolean", default: false },
        yes: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    if (values.help === true) {
      process.stdout.write(MEMORY_USAGE);
      return 0;
    }
    const [action, ...rest] = positionals;
    return await memoryCommand(
      {
        action,
        args: rest,
        repo: values.repo,
        global: values.global === true,
        yes: values.yes === true,
      },
      {
        stdout: process.stdout,
        stdin: process.stdin,
        cwd: process.cwd(),
        env: process.env,
        interactive: isInteractive(process),
      },
    );
  } catch (e) {
    process.stderr.write(`${formatError(e)}\n`);
    return 1;
  }
}

/** `rewire logs` (#55): a summary of the diagnostics log. */
async function logs(args: string[]): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        days: { type: "string" },
        path: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    if (values.help === true) {
      process.stdout.write(LOGS_USAGE);
      return 0;
    }
    if (positionals.length > 0) {
      process.stderr.write(LOGS_USAGE);
      return 1;
    }
    return await logsCommand(
      { days: values.days, path: values.path === true },
      { stdout: process.stdout, env: process.env },
    );
  } catch (e) {
    process.stderr.write(`${formatError(e)}\n${LOGS_USAGE}`);
    return 1;
  }
}

/** `rewire publish …` (#53): auto-publish verified runs, or publish one now. */
async function publish(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(PUBLISH_USAGE);
    return 0;
  }
  try {
    const o = parsePublishArgs(args);
    return await publishCommand(
      { ...o, repo: resolve(process.cwd(), o.repo ?? ".") },
      { stdout: process.stdout, store: publishStorePath(xdgDirs(process.env).xdgConfig) },
    );
  } catch (e) {
    const parse =
      e instanceof Error && (e as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS");
    const usage = parse || (e instanceof RewireError && e.code === "usage");
    process.stderr.write(
      `${parse ? oneLine((e as Error).message, 300) : formatError(e)}\n${usage ? PUBLISH_USAGE : ""}`,
    );
    return 1;
  }
}

async function index(args: string[]): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        repo: { type: "string" },
        rebuild: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    if (values.help === true) {
      process.stdout.write(INDEX_USAGE);
      return 0;
    }
    if (positionals.length > 0) {
      process.stderr.write(`usage: rewire index takes no arguments\n${INDEX_USAGE}`);
      return 1;
    }
    const ac = new AbortController();
    process.once("SIGINT", () => ac.abort());
    return await indexCommand(
      { repo: values.repo, rebuild: values.rebuild === true },
      { stdout: process.stdout, cwd: process.cwd() },
      ac.signal,
    );
  } catch (e) {
    if (e instanceof Error && (e as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS")) {
      process.stderr.write(`${oneLine(e.message, 300)}\n${INDEX_USAGE}`);
      return 1;
    }
    process.stderr.write(`${formatError(e)}\n`);
    return 1;
  }
}

/** `rewire chat` (and bare `rewire` on a TTY). The TUI modules load only on this path. */
async function chat(args: string[]): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { repo: { type: "string" }, models: { type: "string" } },
    });
    if (positionals.length > 0) {
      process.stderr.write(`usage: rewire chat takes no task; type it in the session\n${USAGE}`);
      return 1;
    }
    // Internal packaging self-check (scripts/npm/smoke.mjs, docs/RELEASING.md): load the TUI
    // modules (Ink, React, yoga-layout) exactly as a TTY session would, then exit, so the bundled
    // TUI is proven to import. Not a user feature: on a terminal, say why no session opened.
    if (process.env.REWIRE_TUI_SELFCHECK === "1") {
      const { chatCommand } = await import("./tui.js");
      if (typeof chatCommand !== "function") throw new Error("the TUI entry point did not load");
      if (isInteractive(process)) {
        process.stderr.write(
          "REWIRE_TUI_SELFCHECK=1 is set: loaded the TUI and exited (an internal packaging check); unset it to start a session\n",
        );
      }
      process.stdout.write("tui: loaded\n");
      return 0;
    }
    if (!isInteractive(process)) throw tuiRequiresTty();
    const { chatCommand } = await import("./tui.js");
    return await chatCommand(
      { repo: values.repo, models: values.models },
      {
        stdin: process.stdin,
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
        cwd: process.cwd(),
        onSigint: onProcessSigint,
        exit: (c) => process.exit(c),
      },
    );
  } catch (e) {
    if (e instanceof Error && (e as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS")) {
      process.stderr.write(`${oneLine(e.message, 300)}\n${USAGE}`);
      return 1;
    }
    process.stderr.write(`${formatError(e)}\n`);
    return 1;
  }
}

/**
 * The diagnostics log (#55): this process's start, its end (exit code, how long it ran), a signal
 * that ended it, and any crash, so a run that stopped without a trace can be explained. Flags are
 * logged by name only; a task's text never is.
 */
function startProcessLog(argv: string[]): void {
  const started = Date.now();
  // The test suite's CLI processes never write to the user's own log.
  if (process.env.VITEST !== undefined && process.env.REWIRE_LOG !== "on") return;
  if (
    !startLogging({
      base: {
        version: BUNDLE_VERSION ?? "source",
        command: argv[0] ?? "(tui)",
      },
    })
  ) {
    return;
  }
  logEvent("process_start", {
    flags: argv.filter((a) => a.startsWith("--")).map((a) => a.split("=")[0]),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    cwd: process.cwd(),
    tty: process.stdout.isTTY === true,
  });
  process.on("exit", (code) => logEvent("process_exit", { code, uptimeMs: Date.now() - started }));
  // A monitor never changes Node's own crash handling: the process still prints and exits.
  process.on("uncaughtExceptionMonitor", (err, origin) =>
    logEvent("process_crash", {
      origin,
      error: err,
      stack: err instanceof Error ? (err.stack ?? "").split("\n").slice(0, 12).join("\n") : "",
    }),
  );
  // A closed terminal (SIGHUP) or a kill (SIGTERM) ends the process with no exit event: record
  // it, then let the signal do what it would have done.
  for (const sig of ["SIGHUP", "SIGTERM"] as const) {
    process.once(sig, () => {
      logEvent("process_signal", { signal: sig, uptimeMs: Date.now() - started });
      process.kill(process.pid, sig);
    });
  }
}

startProcessLog(process.argv.slice(2));
main(process.argv.slice(2)).then(
  async (code) => {
    await drain();
    process.exit(code);
  },
  async (e) => {
    logEvent("process_error", { error: e });
    process.stderr.write(`${formatError(e)}\n`);
    await drain();
    process.exit(1);
  },
);
