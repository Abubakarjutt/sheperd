import { join, resolve } from "node:path";
import { Writable } from "node:stream";
import { memoryPaths } from "@rewire/memory";
import {
  type CompactionConfig,
  ISSUE_REPO,
  preflight,
  type RoleRouting,
  type WebAccess,
} from "@rewire/pipeline";
import { loadPolicy, type Policy } from "@rewire/policy";
import {
  type ContextWindowOptions,
  type ModelRef,
  type Provider,
  TokenEstimator,
} from "@rewire/providers";
import { locateSandboxBinary } from "@rewire/sandbox";
import {
  ChatSession,
  compactionDeps,
  LiveRuns,
  PrefillMeter,
  RunController,
  type RunControllerOptions,
  SessionStore,
} from "@rewire/session";
import {
  activeNames,
  createSkillSet,
  discardStaged,
  discoverSkills,
  disposeSkillSet,
  installStaged,
  isTrusted,
  loadTrust,
  repoSkillsHash,
  setActive,
  stageSkill,
  trustKey,
} from "@rewire/skills";
import { renderTrustPrompt, renderTui, routingLines } from "@rewire/tui";
import { runDoctor } from "./doctor.js";
import { loadFauxScript } from "./faux.js";
import { isInteractive, tuiRequiresTty } from "./interactive.js";
import { MemoryControl } from "./memory-control.js";
import { effectivePlatform } from "./platform.js";
import { autoPublisher, parsePublishArgs, publishCommand, publishStorePath } from "./publish.js";
import { ghIssueCreate, readFailureReport } from "./report-command.js";
import { RoutingControl } from "./routing-control.js";
import {
  createRoutedProviders,
  FAUX_WARNING,
  loadPlanFile,
  ollamaTimeoutOption,
  providerFactory,
  resolveModels,
  webAccess,
  webOption,
} from "./run.js";
import { skillPaths } from "./skills-command.js";
import { type StartDeps, startInteractive } from "./start-tui.js";
import { xdgDirs } from "./xdg.js";

export type ChatOptions = { repo?: string | undefined; models?: string | undefined };

export type ChatIo = {
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
  stderr: NodeJS.WriteStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
  onSigint: (handler: () => void) => () => void;
  /** process.exit */
  exit: (code: number) => void;
};

/** Show the cursor and leave raw mode, whatever state Ink left the terminal in. */
export function restoreTerminal(io: Pick<ChatIo, "stdin" | "stdout">): void {
  try {
    if (io.stdin.isTTY && io.stdin.isRaw) io.stdin.setRawMode(false);
  } catch {
    // Already closed: nothing to restore.
  }
  if (io.stdout.isTTY) io.stdout.write("\x1b[?25h");
}

/** The Ollama reply timeout for `chatSessions`, when any available model is on Ollama. */
function ollamaTimeoutMs(
  refs: readonly ModelRef[],
  env: NodeJS.ProcessEnv,
  settings: Parameters<typeof ollamaTimeoutOption>[2],
): { ollamaTimeoutMs?: number } {
  const t = ollamaTimeoutOption(refs, env, settings).ollamaTimeout;
  return t === undefined ? {} : { ollamaTimeoutMs: t.ms };
}

/** How long a new chat session waits for its model's context window before using the default. */
export const WINDOW_LOOKUP_TIMEOUT_MS = 2500;

export type ChatSessionsOptions = {
  repo: string;
  /** A getter is read at each session build (a `/model` pick of `spec` changes the chat model). */
  routing: RoleRouting | (() => RoleRouting);
  providers: (ref: ModelRef) => Provider;
  policy: Policy;
  store: SessionStore;
  /** `[compaction]` of the models file (the defaults without one). */
  compaction: CompactionConfig;
  /** For the chat model's context window (`env` carries OLLAMA_HOST and REWIRE_FAUX_WINDOW). */
  windowOptions: ContextWindowOptions;
  /** The XDG cache dir: a completed `rewire calibrate` of the chat model sets its compaction limit. */
  cacheDir?: string;
  /** Test seam: builds each session's compaction deps (default `compactionDeps`). */
  buildCompaction?: typeof compactionDeps;
  /** Web access for the chat agent (`webAccess`); policy still decides. */
  web?: WebAccess;
  /**
   * The Ollama reply timeout in ms (`resolveOllamaTimeout`): an Ollama chat model's sessions get
   * it as `replyTimeoutMs`, which turns on the prefill guard.
   */
  ollamaTimeoutMs?: number;
  /** The run preflight `propose_run` checks before asking (#44); see ChatSessionOptions. */
  preflight?: () => Promise<void>;
  /** The AGENTS.md notes (#50), read before each turn; see ChatSessionOptions. */
  notes?: () => string;
  /** The chat's read-only `run_status` text; see ChatSessionOptions. */
  runStatus?: () => Promise<string>;
};

/**
 * Builds every ChatSession of the TUI (the first, `/clear`, `/resume` and a chat-model pick) on
 * the chat model (`routing.spec`, read at each build), each with compaction on: `compactionDeps` from the routing (the verifier on
 * `routing.verifier`, routing's independence), the `[compaction]` config and the window. One
 * token estimator is shared by the sessions, and one prompt-reading meter per chat model (a
 * `/model` pick gets its own): they describe the model, not the conversation.
 */
export function chatSessions(o: ChatSessionsOptions): StartDeps["newSession"] {
  const estimator = new TokenEstimator();
  const meters = new Map<string, PrefillMeter>();
  const build = o.buildCompaction ?? compactionDeps;
  const routingNow = (): RoleRouting => (typeof o.routing === "function" ? o.routing() : o.routing);
  return async ({ skills, emit, sessionId, routing: candidate }) => {
    // A pick's candidate routing (committed only once this session is built), else the current.
    const routing = candidate ?? routingNow();
    const chatModel = routing.spec;
    const key = `${chatModel.provider}:${chatModel.model}`;
    const prefillMeter = meters.get(key) ?? new PrefillMeter();
    meters.set(key, prefillMeter);
    const compaction = await build({
      routing,
      providers: o.providers,
      config: o.compaction,
      estimator,
      windowOptions: o.windowOptions,
      ...(o.cacheDir !== undefined ? { calibrationCacheDir: o.cacheDir } : {}),
      // Start, `/clear` and `/resume` wait for this: an unresponsive Ollama host must not hold
      // the UI. The session re-reads the window after its first turn.
      windowTimeoutMs: WINDOW_LOOKUP_TIMEOUT_MS,
    });
    const opts = {
      repo: o.repo,
      ...(o.preflight ? { preflight: o.preflight } : {}),
      ...(o.notes ? { notes: o.notes } : {}),
      ...(o.runStatus ? { runStatus: o.runStatus } : {}),
      model: chatModel,
      provider: o.providers(chatModel),
      policy: o.policy,
      skills,
      store: o.store,
      emit,
      prefillMeter,
      compaction,
      ...(o.web ? { web: o.web } : {}),
      ...(chatModel.provider === "ollama" && o.ollamaTimeoutMs !== undefined
        ? { replyTimeoutMs: o.ollamaTimeoutMs }
        : {}),
    };
    return sessionId === undefined
      ? new ChatSession(opts)
      : await ChatSession.resume({ ...opts, sessionId });
  };
}

/**
 * A run controller whose runs each take the routing as of their start (`routing()`): a `/model`
 * pick applies to the next run, never to one in progress. One run at a time, as RunController.
 */
export function routedRunController(
  o: Omit<RunControllerOptions, "routing"> & { routing: () => RoleRouting },
): Pick<RunController, "start"> {
  const { routing, ...rest } = o;
  let last: RunController | undefined;
  return {
    start: (task, opts) => {
      // A run still going: its controller refuses with `run_in_progress`.
      if (last?.running()) return last.start(task, opts);
      last = new RunController({ ...rest, routing: routing() });
      return last.start(task, opts);
    },
  };
}

/** {@link routedRunController} whose runs `live` follows (the chat's `run_status`). */
export function followed(
  live: LiveRuns,
  o: Parameters<typeof routedRunController>[0],
): Pick<RunController, "start"> {
  const rc = routedRunController(o);
  return {
    start: (task, opts) => {
      const h = rc.start(task, opts);
      live.follow(h, task);
      return h;
    },
  };
}

/**
 * `rewire` on a TTY and `rewire chat`: the same preflight as `rewire run` (policy, models, routing,
 * sandbox binary; any failure throws, so the caller prints it and exits 1 before any UI), then the
 * interactive session. Returns the exit code.
 */
export async function chatCommand(o: ChatOptions, io: ChatIo): Promise<number> {
  if (!isInteractive(io)) throw tuiRequiresTty();
  const repo = resolve(io.cwd, o.repo ?? ".");
  const policy = await loadPolicy(repo);
  const fauxPath = io.env.REWIRE_FAUX_SCRIPT;
  const faux = fauxPath ? loadFauxScript(fauxPath) : undefined;
  const models = await resolveModels(o.models, io.cwd, io.env, faux);
  // `/model` picks change it for this session only (never written to the models file). The
  // providers are created below, after the sandbox check, as before; no pick happens until then.
  const control = new RoutingControl({
    available: models.available,
    fileOverrides: models.overrides,
    providers: (ref) => providers(ref),
  });
  const routing = control.current();
  // Every chat tool call and every run stage needs the sandbox: fail now, not mid-session.
  locateSandboxBinary({ env: io.env });
  if (faux) io.stderr.write(`${FAUX_WARNING}\n`);

  const providers = providerFactory(io.env, faux, models.providers);
  const web = webOption(webAccess(models, io.env, faux !== undefined));
  // A misconfigured provider for any role, even one only a later run reaches: fail now.
  createRoutedProviders(routing, providers);
  const { home, xdgConfig, cacheDir } = xdgDirs(io.env);
  const trustFile = join(xdgConfig, "rewire", "trusted-skills.json");
  const skillStore = skillPaths(io.env);
  const store = new SessionStore();
  /** The run in progress, for the chat's `run_status` tool. */
  const liveRuns = new LiveRuns();
  // AGENTS.md memory (#50): the chat and every run read the notes; the chat model learns.
  const memory = new MemoryControl({
    repo,
    paths: memoryPaths(xdgConfig),
    learner: () => ({ provider: providers(control.current().spec), model: control.current().spec }),
  });
  await memory.load().catch(() => undefined); // an unreadable file: /memory says why
  // The chat model is the author model.
  const chatModel = routing.spec;
  const renderOptions = { stdin: io.stdin, stdout: io.stdout, stderr: io.stderr };

  return await startInteractive({
    repo,
    trustFile,
    discover: () => discoverSkills({ home, xdgConfig, repo }),
    trusted: async (found) =>
      isTrusted(await loadTrust(trustFile), await trustKey(repo), repoSkillsHash(found)),
    promptTrust: (p) =>
      renderTrustPrompt({
        found: p.found,
        pendingRepo: p.pendingRepo,
        repo,
        trustFile,
        onInterrupt: p.onInterrupt,
        bindExit: p.bindExit,
        renderOptions,
      }),
    createSkillSet: (active) => createSkillSet(active, { home, xdgConfig, cacheDir }),
    // Skills are off until turned on for this project (#48); /skills searches and installs.
    skillActivation: {
      names: () => activeNames(skillStore.store, repo),
      set: (name, on) => setActive(skillStore.store, repo, name, on),
      stage: (id) => stageSkill(id, { home, cacheDir: skillStore.cache }),
      install: (staged) => installStaged(staged, skillStore.root),
      discard: (staged) => discardStaged(staged),
    },
    disposeSkillSet,
    newSession: chatSessions({
      repo,
      routing: () => control.current(),
      // The run's preflight with the routing as it is when a run is proposed.
      preflight: () =>
        preflight({
          repo,
          routing: control.current(),
          ...ollamaTimeoutOption(
            [
              ...models.available,
              ...Object.values(models.overrides).filter((r) => r !== undefined),
            ],
            io.env,
            models.providers,
          ),
        }),
      notes: () => memory.notes(),
      // What runs are doing, from their logs and the run in progress (never from git log).
      runStatus: () => liveRuns.status(repo),
      providers,
      policy,
      store,
      compaction: models.compaction,
      windowOptions: { env: io.env },
      cacheDir,
      ...web,
      ...ollamaTimeoutMs(
        [...models.available, ...Object.values(models.overrides).filter((r) => r !== undefined)],
        io.env,
        models.providers,
      ),
    }),
    listSessions: () => store.list(repo),
    newRunController: (skills) =>
      followed(liveRuns, {
        repo,
        routing: () => control.current(),
        providers,
        output: models.output,
        // `/model` picks from the available models, so any of them can reach a run.
        ...ollamaTimeoutOption(
          [...models.available, ...Object.values(models.overrides).filter((r) => r !== undefined)],
          io.env,
          models.providers,
        ),
        policy,
        skills,
        agentsNotes: () => memory.notes(),
        ...web,
        // Auto-publish (#53) never applies to faux self-tests.
        ...(faux ? { faux: true } : { publish: autoPublisher(publishStorePath(xdgConfig), repo) }),
      }),
    memory,
    loadPlan: (path) => loadPlanFile(resolve(repo, path)),
    reports: {
      issueRepo: ISSUE_REPO,
      read: (runId) => readFailureReport(repo, runId),
      file: ghIssueCreate,
    },
    render: (deps) => renderTui({ ...deps, renderOptions }),
    onSigint: io.onSigint,
    forceExit: (code) => {
      restoreTerminal(io);
      io.exit(code);
    },
    restoreTerminal: () => restoreTerminal(io),
    doctor: async () => {
      const out: string[] = [];
      const sink = new Writable({
        write(chunk, _enc, cb) {
          out.push(String(chunk));
          cb();
        },
      });
      await runDoctor(o.models, effectivePlatform(io.env), {
        stdout: sink,
        env: io.env,
        cwd: io.cwd,
        repo,
      });
      return out.join("").trimEnd();
    },
    publish: async (args) => {
      const out: string[] = [];
      await publishCommand(
        { ...parsePublishArgs(args), repo },
        { stdout: { write: (s: string) => out.push(s) }, store: publishStorePath(xdgConfig) },
      );
      return out.join("").trimEnd();
    },
    routing: () => routingLines(control.current()),
    routingControl: control,
    models: {
      chat: chatModel.model,
      spec: routing.spec.model,
      implementer: routing.implementer.model,
      reviewers: [routing.reviewer.model, routing.verifier.model],
    },
    home,
  });
}
