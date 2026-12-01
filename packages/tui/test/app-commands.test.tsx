import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RewireError } from "@rewire/core";
import type {
  ChatSession,
  ChatTurn,
  PendingPrompt,
  RunController,
  RunHandle,
} from "@rewire/session";
import { discoverSkills, loadTrust, resolveSkills, type Skill, trustKey } from "@rewire/skills";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { App, type AppProps } from "../src/app.js";

const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const enter = async (stdin: { write: (s: string) => void }, text: string) => {
  stdin.write(text);
  await tick();
  stdin.write("\r");
  await tick(80);
};

/** Polls `ok` for up to 10 s. */
async function until(ok: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out");
    await tick(15);
  }
}
type Frame = { lastFrame: () => string | undefined; stdin: { write: (s: string) => void } };
/** Presses `key` (retrying while its handler may not be attached yet) until `needle` shows. */
async function pressUntilShown(v: Frame, key: string, needle: string) {
  for (let i = 0; i < 10 && !(v.lastFrame() ?? "").includes(needle); i++) {
    v.stdin.write(key);
    await until(() => (v.lastFrame() ?? "").includes(needle), 1500).catch(() => {});
  }
  expect(v.lastFrame()).toContain(needle);
}
/** Presses `key` until `needle` is gone. */
async function pressUntilGone(v: Frame, key: string, needle: string) {
  for (let i = 0; i < 10 && (v.lastFrame() ?? "").includes(needle); i++) {
    v.stdin.write(key);
    await until(() => !(v.lastFrame() ?? "").includes(needle), 1500).catch(() => {});
  }
  expect(v.lastFrame()).not.toContain(needle);
}

type Msg = { role: "user" | "assistant" | "tool"; content: string };

function fakeSession(opts: { send?: (t: string) => Promise<ChatTurn>; history?: Msg[] } = {}) {
  const sent: string[] = [];
  const dispose = vi.fn(async () => {});
  const session = {
    send: (t: string) => {
      sent.push(t);
      return (opts.send ?? (async () => ({ text: "ok" })))(t);
    },
    history: () => opts.history ?? [],
    dispose,
  } as unknown as ChatSession;
  return { session, sent, dispose };
}

function fakeRun(prompt: () => PendingPrompt | undefined, accept = true) {
  let finish: (o: unknown) => void = () => {};
  const done = new Promise((r) => {
    finish = r;
  });
  const answer = vi.fn((_p: PendingPrompt, _v: unknown) => accept);
  const run = {
    events: {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          await done;
          return { done: true, value: undefined };
        },
      }),
    },
    pending: prompt,
    answer,
    abort: () => {},
    done,
  } as unknown as RunHandle;
  return { run, answer, finish };
}

function controller(run?: RunHandle) {
  const start = vi.fn((_task: string, _o: { checkpoints: Set<string> }) => {
    if (!run) throw new RewireError("run_in_progress", "a gated run is already in progress");
    return run;
  });
  return { rc: { start } as unknown as RunController, start };
}

function mount(props: Partial<AppProps> & { session: ChatSession }) {
  return render(<App runController={{} as RunController} config={{}} {...props} />);
}

describe("slash commands", () => {
  it("an unknown command is reported and not sent to the model", async () => {
    const { session, sent } = fakeSession();
    const v = mount({ session });
    await enter(v.stdin, "/frob now");
    expect(v.lastFrame()).toContain("unknown command /frob");
    expect(sent).toEqual([]);
  });

  it("a // line is sent as text with one slash removed", async () => {
    const { session, sent } = fakeSession();
    const v = mount({ session });
    await enter(v.stdin, "//etc/hosts is odd");
    expect(sent).toEqual(["/etc/hosts is odd"]);
  });

  it("/run with no task shows the usage", async () => {
    const { session } = fakeSession();
    const v = mount({ session });
    // Enter on `/run` (which needs a task) completes it to `/run ` in the menu; the next sends it.
    await enter(v.stdin, "/run");
    expect(v.lastFrame()).not.toContain("usage: /run <task>");
    await enter(v.stdin, "");
    expect(v.lastFrame()).toContain("usage: /run <task>");
  });

  it("/run <task> starts a run with the default checkpoints, skipping the model", async () => {
    const { session, sent } = fakeSession();
    const { run } = fakeRun(() => undefined);
    const { rc, start } = controller(run);
    const v = mount({ session, runController: rc });
    await enter(v.stdin, "/run add a flag");
    expect(start).toHaveBeenCalledWith("add a flag", {
      checkpoints: new Set(["contract", "tests"]),
    });
    expect(sent).toEqual([]);
  });

  it("/checkpoints changes the set for the next run and shows it", async () => {
    const { session } = fakeSession();
    const { run } = fakeRun(() => undefined);
    const { rc, start } = controller(run);
    const v = mount({ session, runController: rc });
    await enter(v.stdin, "/checkpoints");
    expect(v.lastFrame()).toContain("checkpoints: contract, tests");
    await enter(v.stdin, "/checkpoints commit");
    await enter(v.stdin, "/checkpoints bogus");
    expect(v.lastFrame()).toContain("bogus");
    await enter(v.stdin, "/run t");
    expect(start).toHaveBeenCalledWith("t", { checkpoints: new Set(["commit"]) });
  });

  it("run_in_progress is a message, not a crash", async () => {
    const { session } = fakeSession();
    const { rc } = controller(undefined);
    const v = mount({ session, runController: rc });
    await enter(v.stdin, "/run x");
    expect(v.lastFrame()).toContain("run_in_progress");
  });

  it("/model shows the routing; /doctor shows the doctor output; /help lists commands", async () => {
    const { session } = fakeSession();
    const v = mount({
      session,
      routing: () => "implementer: anthropic/claude\x1b[2J",
      doctor: async () => "git ok\nsandbox ok",
    });
    await enter(v.stdin, "/model");
    expect(v.lastFrame()).toContain("implementer: anthropic/claude");
    expect(v.lastFrame()).not.toContain("\x1b[2J");
    await enter(v.stdin, "/doctor");
    await tick();
    expect(v.lastFrame()).toContain("sandbox ok");
    await enter(v.stdin, "/help");
    expect(v.lastFrame()).toContain("/checkpoints");
  });

  it("/model with a routingControl opens the picker on its current routing (re-read each time)", async () => {
    const { session } = fakeSession();
    const ref = (model: string) => ({ provider: "ollama", model });
    let spec = ref("qwen3:8b");
    const routingControl = {
      current: () => ({
        spec,
        "test-writer": ref("qwen3:8b"),
        implementer: ref("qwen3:8b"),
        reviewer: ref("llama3.1:8b"),
        verifier: ref("llama3.1:8b"),
        independence: "cross-family" as const,
      }),
      available: () => [ref("qwen3:8b"), ref("llama3.1:8b")],
      source: () => "auto" as const,
      family: (r: { model: string }) => r.model.replace(/[^a-z].*$/, ""),
      set: () => ({ ok: false as const, reason: "unused" }),
    };
    const v = mount({ session, routing: () => "stale text", routingControl });
    await enter(v.stdin, "/model");
    expect(v.lastFrame()).toMatch(/chat & spec\s+ollama:qwen3:8b/);
    expect(v.lastFrame()).not.toContain("stale text");
    // Esc closes the picker (retried: its key handler attaches after the first frame).
    for (let i = 0; i < 20 && (v.lastFrame() ?? "").includes("Choose a role"); i++) {
      v.stdin.write("\x1b");
      await tick(80);
    }
    expect(v.lastFrame()).not.toContain("Choose a role");
    spec = ref("llama3.1:8b\x1b[2J");
    await enter(v.stdin, "/model");
    expect(v.lastFrame()).toMatch(/chat & spec\s+ollama:llama3\.1:8b/);
    expect(v.lastFrame()).not.toContain("\x1b[2J");
  });

  it("/doctor output is redacted", async () => {
    const { session } = fakeSession();
    const secret = `ghp_${"a".repeat(36)}`;
    const v = mount({ session, doctor: async () => `token ${secret} found` });
    await enter(v.stdin, "/doctor");
    await tick();
    expect(v.lastFrame()).toContain("token");
    expect(v.lastFrame()).not.toContain(secret);
  });

  it("a line that arrives right after /run, before a re-render, is not sent to the model", async () => {
    const { session, sent } = fakeSession();
    const { run } = fakeRun(() => undefined);
    const { rc, start } = controller(run);
    const v = mount({ session, runController: rc });
    v.stdin.write("/run go");
    await tick();
    v.stdin.write("\r");
    v.stdin.write("h");
    v.stdin.write("\r");
    await tick(100);
    expect(start).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([]);
  });

  it("/exit calls onExit(0)", async () => {
    const { session } = fakeSession();
    const onExit = vi.fn();
    const v = mount({ session, onExit });
    await enter(v.stdin, "/exit");
    expect(onExit).toHaveBeenCalledWith(0);
  });
});

describe("/continue (#45)", () => {
  it("resumes the last escalated run with the answer; without one it says how", async () => {
    const { session } = fakeSession();
    const first = fakeRun(() => undefined);
    const second = fakeRun(() => undefined);
    const runs = [first.run, second.run];
    const start = vi.fn(() => runs.shift() as RunHandle);
    const v = mount({ session, runController: { start } as unknown as RunController });
    await enter(v.stdin, "/continue too early");
    expect(v.lastFrame()).toContain("no escalated run in this session to continue");
    await enter(v.stdin, "/run add sum");
    first.finish({
      runId: "20261201-000000-aaaaaa",
      status: "escalated",
      branch: "rewire/x",
      worktree: "/w",
      reportPath: "/r",
      escalation: {
        reason: "budget",
        tried: [],
        unresolved: [],
        hypothesis: "",
        question: "which?",
      },
    });
    for (let i = 0; i < 50 && !(v.lastFrame() ?? "").includes("/continue <your answer>"); i++)
      await tick(20);
    expect(v.lastFrame()).toContain("/continue <your answer> resumes this run");
    await enter(v.stdin, "/continue use plain addition");
    expect(start).toHaveBeenLastCalledWith("add sum", {
      checkpoints: new Set(["contract", "tests"]),
      resume: { runId: "20261201-000000-aaaaaa", answer: "use plain addition" },
    });
  });
});

describe("/report (#47)", () => {
  it("shows the failed run's report and files it only after y", async () => {
    const { session } = fakeSession();
    const run = fakeRun(() => undefined);
    const start = vi.fn(() => run.run);
    const read = vi.fn(async () => ({
      title: "[run failure] x in implementer",
      body: "## What failed",
    }));
    const file = vi.fn(async () => "https://github.com/o/r/issues/7");
    const v = mount({
      session,
      runController: { start } as unknown as RunController,
      reports: { issueRepo: "o/r", read, file },
    });
    await enter(v.stdin, "/report");
    expect(v.lastFrame()).toContain("no failed run with a report in this session");
    await enter(v.stdin, "/run add sum");
    run.finish({
      runId: "r9",
      status: "escalated",
      branch: "",
      worktree: "",
      reportPath: "/r",
      failureReport: "/r/failure-report.md",
      escalation: {
        reason: "stage_error",
        tried: [],
        unresolved: [],
        hypothesis: "",
        question: "",
      },
    });
    for (let i = 0; i < 50 && !(v.lastFrame() ?? "").includes("/report shows it"); i++)
      await tick(20);
    await enter(v.stdin, "/report");
    for (let i = 0; i < 50 && !(v.lastFrame() ?? "").includes("Type y and Enter"); i++)
      await tick(20);
    expect(read).toHaveBeenCalledWith("r9");
    const frame = v.lastFrame() ?? "";
    expect(frame).toContain("Title: [run failure] x in implementer");
    expect(frame).toContain("File the report above as an issue on o/r with your gh login?");
    expect(file).not.toHaveBeenCalled();
    await enter(v.stdin, "y");
    for (let i = 0; i < 20 && file.mock.calls.length === 0; i++) await tick(40);
    expect(file).toHaveBeenCalledWith("[run failure] x in implementer", "## What failed");
    for (let i = 0; i < 50 && !(v.lastFrame() ?? "").includes("filed: "); i++) await tick(20);
    expect(v.lastFrame()).toContain("filed: https://github.com/o/r/issues/7");
  });
});

describe("AGENTS.md memory (#50)", () => {
  const dep = (over: Partial<NonNullable<AppProps["memory"]>> = {}) => ({
    startNotice: vi.fn(async (): Promise<string | undefined> => undefined),
    view: vi.fn(async () => ["Every project: ~/.config/rewire/AGENTS.md (none yet)"]),
    trust: vi.fn(async () => ["Approved."]),
    remember: vi.fn(async (t: string, g: boolean) => [`Remembered [abcd1234] ${t} (${g})`]),
    forget: vi.fn(async (id: string) => [`Forgot [${id}] x`]),
    learn: vi.fn(async (): Promise<string[]> => []),
    ...over,
  });

  it("/memory, /memory trust, /remember [--global] and /forget reach the dep and print its lines", async () => {
    const { session } = fakeSession();
    const memory = dep();
    const v = mount({ session, memory });
    await enter(v.stdin, "/memory");
    await until(() => (v.lastFrame() ?? "").includes("Every project:"));
    await enter(v.stdin, "/memory trust");
    await until(() => (v.lastFrame() ?? "").includes("Approved."));
    await enter(v.stdin, "/remember --global Answer briefly.");
    await until(() =>
      (v.lastFrame() ?? "").includes("Remembered [abcd1234] Answer briefly. (true)"),
    );
    await enter(v.stdin, "/forget abcd1234");
    await until(() => (v.lastFrame() ?? "").includes("Forgot [abcd1234] x"));
    await enter(v.stdin, "/forget nope");
    await until(() => (v.lastFrame() ?? "").includes("usage: /forget <id>"));
    expect(memory.remember).toHaveBeenCalledWith("Answer briefly.", true);
  });

  it("learns from the user's chat message after the turn, and says so only when it learned", async () => {
    const { session } = fakeSession();
    const memory = dep({
      learn: vi.fn(async (w: string) =>
        w.includes("pnpm") ? ["Learned [abcd1234] Use pnpm. · /forget abcd1234 undoes it"] : [],
      ),
    });
    const v = mount({ session, memory });
    await enter(v.stdin, "hello");
    await enter(v.stdin, "from now on use pnpm");
    await until(() => (v.lastFrame() ?? "").includes("Learned [abcd1234] Use pnpm."));
    expect(memory.learn.mock.calls.map((c) => c[0])).toEqual(["hello", "from now on use pnpm"]);
  });

  it("an unapproved AGENTS.md is announced at start", async () => {
    const { session } = fakeSession();
    const memory = dep({ startNotice: vi.fn(async () => "AGENTS.md is new; /memory shows it") });
    const v = mount({ session, memory });
    await until(() => (v.lastFrame() ?? "").includes("AGENTS.md is new; /memory shows it"));
  });
});

describe("proposal card", () => {
  it("renders the card and y starts the run with the proposed task", async () => {
    const { session } = fakeSession({
      send: async () => ({
        text: "Proposing a run.",
        proposal: { task: "rename foo to bar" },
        endedBy: "proposal",
      }),
    });
    const { run } = fakeRun(() => undefined);
    const { rc, start } = controller(run);
    const v = mount({ session, runController: rc });
    await enter(v.stdin, "please rename foo");
    const f = v.lastFrame() ?? "";
    expect(f).toContain("rename foo to bar");
    expect(f).toContain("Run the task above as a gated task?");
    // A word that merely contains "n" never declines: "continue" is a yes.
    await enter(v.stdin, "continue");
    await tick(80);
    expect(start).toHaveBeenCalledWith("rename foo to bar", {
      checkpoints: new Set(["contract", "tests"]),
    });
    expect(v.lastFrame()).not.toContain("Run the task above as a gated task?");
  });

  it("a long task is printed once above the card; the live card stays one line", async () => {
    const long = Array.from({ length: 80 }, (_, i) => `piece ${i}: do a thing`).join("\n");
    const { session } = fakeSession({
      send: async () => ({ text: "", proposal: { task: long }, endedBy: "proposal" }),
    });
    const { rc } = controller(fakeRun(() => undefined).run);
    const v = mount({ session, runController: rc });
    await enter(v.stdin, "go");
    for (let i = 0; i < 100 && !(v.lastFrame() ?? "").includes("Run the task above"); i++)
      await tick(20);
    const lines = (v.lastFrame() ?? "").split("\n");
    expect(lines.filter((l) => l.includes("piece 79: do a thing"))).toHaveLength(1);
    const q = lines.findIndex((l) => l.includes("Run the task above as a gated task?"));
    expect(lines[q - 1]).toMatch(/^╭─+╮$/);
    expect(lines[q + 1]).toMatch(/^╰─+╯$/);
    // The task is above the card, not inside it.
    expect(lines.findIndex((l) => l.includes("piece 79"))).toBeLessThan(q - 1);
  });

  it("n dismisses the card without starting a run", async () => {
    const { session } = fakeSession({
      send: async () => ({ text: "", proposal: { task: "t" }, endedBy: "proposal" }),
    });
    const { rc, start } = controller(fakeRun(() => undefined).run);
    const v = mount({ session, runController: rc });
    await enter(v.stdin, "go");
    // Wait for the card, then press n until it is gone (a key sent before the card's input
    // handler attaches is lost on a slow CI runner).
    for (
      let i = 0;
      i < 100 && !(v.lastFrame() ?? "").includes("Run the task above as a gated task?");
      i++
    )
      await tick(20);
    expect(v.lastFrame()).toContain("Run the task above as a gated task?");
    for (
      let i = 0;
      i < 20 && (v.lastFrame() ?? "").includes("Run the task above as a gated task?");
      i++
    ) {
      await enter(v.stdin, "n");
      await tick(80);
    }
    expect(start).not.toHaveBeenCalled();
    expect(v.lastFrame()).not.toContain("Run the task above as a gated task?");
  });
});

describe("during a run", () => {
  it("chat text and most commands are refused; /help still works", async () => {
    const { session, sent } = fakeSession();
    const { run, finish } = fakeRun(() => undefined);
    const create = vi.fn();
    const deploy = { name: "deploy", description: "d", source: "repo" } as Skill;
    const v = mount({
      session,
      run,
      sessions: { create, resume: vi.fn(), list: async () => [] },
      skills: { found: [deploy], active: [], pendingRepo: [deploy], repo: "/r", trustFile: "/t" },
    });
    await tick(80);
    await enter(v.stdin, "hello");
    expect(v.lastFrame()).toContain("a run is active; answer its prompt or press Ctrl-C to abort");
    expect(sent).toEqual([]);
    await enter(v.stdin, "/help");
    expect(v.lastFrame()).toContain("/resume");
    await enter(v.stdin, "/clear");
    expect(create).not.toHaveBeenCalled();
    await enter(v.stdin, "/checkpoints off");
    await enter(v.stdin, "/checkpoints");
    expect(v.lastFrame()).toContain("checkpoints: contract, tests");
    await enter(v.stdin, "/skills");
    // Read-only during a run: the list, but no review row and no trust prompt.
    await until(() => (v.lastFrame() ?? "").includes("repo · pending trust"));
    expect(v.lastFrame()).toMatch(/deploy +repo · pending trust/);
    expect(v.lastFrame()).not.toContain("Review pending repo skills");
    expect(v.lastFrame()).not.toContain("[y]es [n]o");
    await pressUntilGone(v, "\x1b", "repo · pending trust");
    finish({ status: "verified", runId: "r", branch: "b", reportPath: "p" });
    await tick(100);
    await enter(v.stdin, "after");
    // The chat model is told how the run ended (#54), fenced as data, before the user's words.
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^<untrusted_run_result id="[0-9a-f-]+">\nRun r /);
    expect(sent[0]).toMatch(/<\/untrusted_run_result id="[0-9a-f-]+">\n\nafter$/);
  });

  it("a clarify prompt shows its questions and takes one typed answer per question", async () => {
    const prompt: PendingPrompt = { kind: "clarify", questions: ["Which file?", "Which name?"] };
    const { session } = fakeSession();
    const { run, answer } = fakeRun(() => prompt);
    const v = mount({ session, run });
    await tick(120);
    expect(v.lastFrame()).toContain("Which file?");
    await enter(v.stdin, "src/a.ts");
    expect(answer).not.toHaveBeenCalled();
    await enter(v.stdin, "parse");
    expect(answer).toHaveBeenCalledWith(prompt, ["src/a.ts", "parse"]);
  });

  it("/skip declines a clarify prompt; a stale prompt says so", async () => {
    const prompt: PendingPrompt = { kind: "clarify", questions: ["Q?"] };
    const { session } = fakeSession();
    const { run, answer } = fakeRun(() => prompt, false);
    const v = mount({ session, run });
    await tick(120);
    await enter(v.stdin, "/skip");
    expect(answer).toHaveBeenCalledWith(prompt, null);
    expect(v.lastFrame()).toContain("that prompt is no longer active");
  });
});

describe("sessions", () => {
  const summaries = [
    { id: "s-new", title: "fix the \x1b[31mparser", updatedAt: new Date(Date.now() - 120_000) },
    { id: "s-old", title: "older", updatedAt: new Date(Date.now() - 7_200_000) },
  ];

  it("/resume lists sessions; an unknown id is session_not_found", async () => {
    const { session } = fakeSession();
    const resume = vi.fn();
    const v = mount({
      session,
      sessions: { list: async () => summaries, create: vi.fn(), resume },
    });
    await enter(v.stdin, "/resume");
    await tick();
    const f = v.lastFrame() ?? "";
    expect(f).toContain("s-new");
    expect(f).toContain("fix the parser");
    expect(f).toContain("2m ago");
    await enter(v.stdin, "/resume nope");
    await tick();
    expect(v.lastFrame()).toContain("session_not_found");
    expect(resume).not.toHaveBeenCalled();
  });

  it("/resume <id> swaps in the resumed session and replays its history", async () => {
    const old = fakeSession();
    const next = fakeSession({
      history: [
        { role: "user", content: "earlier question" },
        { role: "assistant", content: "earlier answer" },
      ],
    });
    const resume = vi.fn(async () => next.session);
    const v = mount({
      session: old.session,
      sessions: { list: async () => summaries, create: vi.fn(), resume },
    });
    await enter(v.stdin, "/resume s-old");
    await tick(80);
    expect(resume).toHaveBeenCalledWith("s-old");
    expect(old.dispose).toHaveBeenCalled();
    expect(v.lastFrame()).toContain("earlier answer");
    expect(v.lastFrame()).toContain("─── resumed session s-old ───");
    await enter(v.stdin, "next");
    expect(next.sent).toEqual(["next"]);
  });

  it("/clear disposes the session, starts a fresh one and clears the transcript", async () => {
    const old = fakeSession({ send: async () => ({ text: "first reply" }) });
    const next = fakeSession();
    const create = vi.fn(async () => next.session);
    const v = mount({
      session: old.session,
      sessions: { list: async () => [], create, resume: vi.fn() },
    });
    await enter(v.stdin, "hi");
    expect(v.lastFrame()).toContain("first reply");
    await enter(v.stdin, "/clear");
    await tick(80);
    expect(old.dispose).toHaveBeenCalled();
    expect(create).toHaveBeenCalled();
    expect(v.lastFrame()).not.toContain("first reply");
    expect(v.lastFrame()).toContain("─── new session ───"); // a fresh <Static> region (I3)
    await enter(v.stdin, "again");
    expect(next.sent).toEqual(["again"]);
  });
});

describe("/skills", () => {
  it("lists skills; the review row opens the trust prompt; y saves for a new session", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "rewire-tui-skills-")));
    try {
      const repo = join(root, "repo");
      const dir = join(repo, ".claude", "skills", "deploy");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "SKILL.md"), "---\nname: deploy\ndescription: ships\n---\nb\n");
      await mkdir(join(root, "home"));
      const { skills: found } = await discoverSkills({
        home: join(root, "home"),
        xdgConfig: join(root, "xdg"),
        repo,
      });
      const { active, pendingRepo } = resolveSkills(found, false);
      const trustFile = join(root, "xdg", "rewire", "trusted-skills.json");
      const { session } = fakeSession();
      const v = mount({ session, skills: { found, active, pendingRepo, repo, trustFile } });
      await enter(v.stdin, "/skills");
      await until(() => (v.lastFrame() ?? "").includes("Review pending repo skills"));
      expect(v.lastFrame()).toContain("repo · pending trust");
      await pressUntilShown(v, "\r", "[y]es [n]o [v]iew files");
      v.stdin.write("y");
      await tick(150);
      expect(v.lastFrame()).toContain("trusted; takes effect in a new session (/clear)");
      const store = await loadTrust(trustFile);
      expect(store.repos.has(await trustKey(repo))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Safe redacts as well as sanitizes (I2)", () => {
  const KEY = "sk-ant-api03-SECRETsecret123";

  it("a proposal task with a secret renders as [redacted]", async () => {
    const { session } = fakeSession({
      send: async () => ({ text: "", proposal: { task: `use ${KEY}` }, endedBy: "proposal" }),
    });
    const v = mount({ session });
    await enter(v.stdin, "go");
    const f = v.lastFrame() ?? "";
    expect(f).toContain("use [redacted]");
    expect(f).not.toContain("SECRET");
  });

  it("clarification questions with a secret render as [redacted]", async () => {
    const prompt: PendingPrompt = { kind: "clarify", questions: [`Is ${KEY} the key?`] };
    const { session } = fakeSession();
    const { run } = fakeRun(() => prompt);
    const v = mount({ session, run });
    await tick(120);
    const f = v.lastFrame() ?? "";
    expect(f).toContain("Is [redacted] the key?");
    expect(f).not.toContain("SECRET");
  });

  it("an escalation question with a secret renders as [redacted] in the outcome note", async () => {
    const { session } = fakeSession();
    const { run, finish } = fakeRun(() => undefined);
    const v = mount({ session, run });
    await tick(80);
    finish({
      status: "escalated",
      runId: "r",
      branch: "",
      reportPath: "/r/report.md",
      escalation: { reason: "stuck", question: `Should I rotate ${KEY}?` },
    });
    await tick(120);
    const f = v.lastFrame() ?? "";
    expect(f).toContain("Should I rotate [redacted]?");
    expect(f).not.toContain("SECRET");
  });
});

describe("startup warnings (M1, M3)", () => {
  it("are shown first as lines, sanitized and redacted", async () => {
    const { session } = fakeSession({ history: [{ role: "user", content: "earlier" }] });
    const v = mount({
      session,
      warnings: ["skill ev\x1b]52;c;x\x07il skipped: skill_invalid symlink sk-ant-api03-SECRETxx"],
    });
    await tick();
    const f = v.lastFrame() ?? "";
    expect(f).toContain("skill evil skipped: skill_invalid symlink [redacted]");
    expect(f.indexOf("skill evil")).toBeLessThan(f.indexOf("earlier"));
    expect(f).not.toContain("\x1b]52");
  });
});
