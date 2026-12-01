# rewire Interactive TUI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `rewire` with no arguments opens a Claude Code-style terminal session. You chat with an agent that can read the repo, run sandboxed read-only commands and use Claude skills. Every code change goes through the gated pipeline, shown inline as a live stage board, with approval checkpoints.

**Architecture:** There are three new packages.
- `@rewire/skills` discovers, validates, trusts, hashes and serves SKILL.md skills.
- `@rewire/session` holds the chat agent, its sandboxed tools, session persistence, and the controller that starts one gated run at a time.
- `@rewire/tui` is an Ink (React for terminals) app that renders the transcript, the run board and the checkpoints from the existing `RunEvent` stream.

The pipeline gains two optional inputs. `skills` is used by the author stages only. `checkpoint` lets a run pause for approval after the contract, and again after the tests, before the freeze commit. `rewire run` and `--headless` behave exactly as today.

**Tech Stack:** TypeScript (Node ≥ 22, ESM), Ink 6 + React 19, the existing `@rewire/loop` agent loop and providers, `rewire-sandbox`, vitest, `ink-testing-library`, biome, and the esbuild bundle in `scripts/npm/build.mjs`.

**Spec:** this conversation's agreed decisions, recorded as design decisions #29 to #31 in Task 16 (`docs/DESIGN-DECISIONS.md`); vision decisions #3 and #19 in the same file.

## Global Constraints

- **Nothing writes the repo outside a gated run.** The chat agent's tools are `read`, `grep`, `find` and `bash`, using the sandbox `chat` profile: no writes under the root, a scratch dir only, and `network: "deny"`. It has no `write` or `edit` tools.
- **Skills reach only the author stages.** The chat agent and the `spec`, `test-writer` and `implementer` stages may load skills. `review` and `verify` never receive the skill index or the skill tool.
- **Skill sources and trust:**
  - user skills, which load automatically: `~/.claude/skills/*/SKILL.md` and `$XDG_CONFIG_HOME/rewire/skills/*/SKILL.md` (default `~/.config/rewire/skills`);
  - repo skills, which load only after approval: `<repo>/.claude/skills/*/SKILL.md`, approved once per repo and pinned to a sha256 over all their files, stored in `$XDG_CONFIG_HOME/rewire/trusted-skills.json`;
  - a changed hash asks again;
  - on a name collision the user skill wins and the repo skill is listed as `shadowed`.
- **Skills are read on the host, never through the sandbox.** `~/.claude*` is read-denied inside it. They are loaded once per session into an immutable snapshot, materialised into a scratch dir that the sandbox can read, and every load is recorded with its source and hash.
- **Skill limits:**
  - SKILL.md ≤ 64 KiB;
  - one skill dir ≤ 2 MiB and ≤ 200 files;
  - symlinks and files outside the skill dir are rejected;
  - `name` must match `^[a-z0-9][a-z0-9-]{0,63}$` and `description` must be 1 to 1024 chars.
- **Checkpoint defaults** in the TUI: `contract` and `tests` are on and `commit` is off. `/checkpoints` changes them for the session. Without a `checkpoint` input (`rewire run`, headless) nothing pauses.
- **Contract checkpoint decisions:** `approve`, `revise(note)` (the spec stage re-runs with the note, at most 3 revisions) or `stop`. The tests checkpoint offers `approve` or `stop`. `stop` escalates with reason `stopped_by_user` (exit 2 semantics). Every decision appears in `events.jsonl` and in `report.md`.
- **Terminal safety:** all model, tool, skill and repo text is passed through `sanitize` (strip ANSI and C0/C1 control characters except `\n`) before Ink renders it. Text from the existing `oneLine` stays single-line.
- **Unchanged:** the exit codes 0/1/2/130, `rewire run`, `rewire doctor`, `--headless` output, the gates, and the reviewers' independence. `rewire` with no arguments and no TTY still prints the usage and exits 1.
- **Sessions** are stored in `.rewire/sessions/<sessionId>.jsonl` and redacted with `redact()` before writing. `.rewire/sessions/` is added to the README's recommended ignore list.
- **One gated run at a time.** While a run is active, the input box answers its checkpoint or clarification. Ctrl-C during a run aborts the run (an interrupted report) and keeps the TUI open. Ctrl-C at an idle prompt exits 0, and a second Ctrl-C within 1 s exits 130.
- **Error codes** are new stable snake_case codes: `skill_invalid`, `skill_untrusted`, `session_corrupt`, `run_in_progress`, `stopped_by_user`, `tui_requires_tty`.

## Review Focus

1. A model reply, file content or skill description containing terminal escape sequences (`\x1b]52;…` clipboard writes, cursor moves) is rendered inert, never interpreted. *Test owned by Task 11.*
2. A repo skill directory containing a symlink to `~/.ssh/id_ed25519`, or a SKILL.md that changes after it was trusted, is rejected or re-prompted. It is never loaded silently. *Tests owned by Tasks 4 and 5.*
3. Ctrl-C while a checkpoint is waiting aborts that run with an interrupted report and returns to an idle, usable prompt, with no stuck promise or orphaned run. *Test owned by Task 10.*
4. A terminal 40 columns wide, or a resize mid-run, truncates the board and transcript lines without throwing. *Test owned by Task 12.*
5. A chat `bash` call that tries to write into the repo (`echo x > src/a.ts`) comes back to the model as a tool error, and the repo's working tree is byte-identical afterwards. *Test owned by Task 9.*

---

### Task 1: Events for checkpoints and skills

**Files:**
- Modify: `packages/core/src/events.ts`, `packages/core/src/schemas.ts`
- Test: `packages/core/test/events.test.ts`

**Interfaces:**
- Produces:
  - `CheckpointKind = "contract" | "tests" | "commit"`;
  - `CheckpointDecision = { action: "approve" } | { action: "revise"; note: string } | { action: "stop"; note?: string }`;
  - new `RunEvent` variants:
    - `{ type: "checkpoint"; stage; kind: CheckpointKind; decision: CheckpointDecision }`;
    - `{ type: "skill_loaded"; stage; name: string; source: "user" | "repo"; sha256: string }`.

- [ ] **Step 1: Write the failing tests.**
  - `RunEvent.parse` accepts a `checkpoint` event with each decision shape.
  - It rejects `revise` with an empty note.
  - It accepts `skill_loaded` with a 64-hex `sha256`, and rejects a 63-hex one.
- [ ] **Step 2:** Run `pnpm -F @rewire/core exec vitest run test/events.test.ts`. Expected: FAIL (unknown discriminator).
- [ ] **Step 3:** Add the schemas in `schemas.ts` and the variants in `events.ts`. `note` is `z.string().min(1).max(2000)`.
- [ ] **Step 4:** Run the same command. Expected: PASS. Then run `pnpm -F @rewire/cli test`: the headless renderer must accept the new events (it validates every line).
- [ ] **Step 5:** Commit: `feat(core): checkpoint and skill_loaded run events`.

### Task 2: Agent loop accepts prior history

**Files:**
- Modify: `packages/loop/src/types.ts`, `packages/loop/src/agent-loop.ts`
- Test: `packages/loop/test/agent-loop.test.ts`

**Interfaces:**
- Produces: `RunAgentOptions.history?: ChatMessage[]`. The loop starts from `[...history, { role: "user", content: prompt }]` and returns the full `messages`, history included.

- [ ] **Step 1: Write the failing tests.**
  - `"history is sent before the new prompt"`: with a FauxProvider, `provider.requests[0].messages` equals `[h1, h2, {role:"user", content:"p"}]`.
  - `"history with a dangling tool call is rejected"`: it throws `RewireError` `loop_history_invalid` when the history ends with an assistant message whose `toolCalls` have no matching `tool` messages.
- [ ] **Step 2:** Run `pnpm -F @rewire/loop exec vitest run test/agent-loop.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement the change. Validate the history before the first provider call.
- [ ] **Step 4:** Run the same command. Expected: PASS. All existing loop tests must still pass.
- [ ] **Step 5:** Commit: `feat(loop): runAgent can continue from prior history`.

### Task 3: Sandbox `chat` profile

**Files:**
- Modify: `packages/sandbox/src/profiles.ts`
- Test: `packages/sandbox/test/profiles.test.ts`, plus one exec test in `packages/sandbox/test/client.test.ts`

**Interfaces:**
- Produces: `StageName` gains `"chat"`. `profileFor("chat", root, policy, scratch)` returns `{ write: [], writeDeny: [], extraWrite: [scratch], network: "deny", readDeny: <same as verify> }`.

- [ ] **Step 1: Write the failing tests.**
  - The profile shape equals `profileFor("verify", …)`.
  - An exec of `sh -c 'echo x > a.txt'` under the chat profile fails as a sandbox deny (exit 3) and leaves `a.txt` absent.
  - `sh -c 'echo x > "$SCRATCH/a"'` succeeds.
- [ ] **Step 2:** Run `pnpm -F @rewire/sandbox exec vitest run test/profiles.test.ts test/client.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Add the `"chat"` case beside `"verify"`.
- [ ] **Step 4:** Run the same command. Expected: PASS on macOS. Linux runs in CI.
- [ ] **Step 5:** Commit: `feat(sandbox): chat profile (read-only root, scratch, no network)`.

### Task 4: `@rewire/skills`: discover and validate

**Files:**
- Create: `packages/skills/{package.json,tsconfig.json,vitest.config.ts}`, `packages/skills/src/{index.ts,discover.ts,parse.ts,hash.ts}`
- Test: `packages/skills/test/discover.test.ts`

**Interfaces:**
- Consumes: `RewireError`, `redact` from `@rewire/core`.
- Produces:
  - `type SkillSource = "user" | "repo"`;
  - `type Skill = { name: string; description: string; source: SkillSource; dir: string; sha256: string; files: Array<{ path: string; bytes: number }>; body: string }`;
  - `discoverSkills(opts: { home: string; xdgConfig: string; repo: string }): Promise<{ skills: Skill[]; problems: Array<{ dir: string; code: string; message: string }> }>`;
  - `hashSkillDir(dir: string): Promise<string>`. It hashes sorted relative paths plus contents, so the result is stable across machines.

- [ ] **Step 1: Write the failing tests** against temp dirs:
  - a valid user skill parses `name`/`description` from YAML frontmatter, and `body` is the markdown after it;
  - the user skill wins a name collision, and the repo skill appears with `shadowed: true` in the result;
  - frontmatter without `description` gives a problem with code `skill_invalid`;
  - a SKILL.md larger than 64 KiB gives `skill_invalid`;
  - a symlink inside the skill dir (pointing at a file that holds `SECRET`) gives `skill_invalid`, and `SECRET` appears in no field;
  - `name: "../x"` gives `skill_invalid`;
  - the hash is identical for two copies made in a different creation order;
  - a missing `~/.claude/skills` dir is no error.
- [ ] **Step 2:** Run `pnpm -F @rewire/skills test`. Expected: FAIL (package missing).
- [ ] **Step 3:** Implement the package.
  - Parse frontmatter with a minimal `---` block reader (keys `name`, `description`; ignore other keys).
  - Do not add a YAML dependency.
  - Walk with `lstat`, and reject on any symlink.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Add the package to the workspace (it's picked up by `packages/*`). Commit: `feat(skills): discover and validate SKILL.md skills`.

### Task 5: Skill trust store

**Files:**
- Create: `packages/skills/src/trust.ts`
- Test: `packages/skills/test/trust.test.ts`

**Interfaces:**
- Produces:
  - `loadTrust(path: string): Promise<TrustStore>`;
  - `isTrusted(store, repoRealpath: string, repoSkillsHash: string): boolean`;
  - `trust(store, repoRealpath, repoSkillsHash): TrustStore`;
  - `saveTrust(path, store): Promise<void>`, an atomic write (tmp + rename) with mode 0600;
  - `repoSkillsHash(skills: Skill[]): string`, a sha256 over the sorted `name:sha256` pairs of the repo skills;
  - `resolveSkills(found: Skill[], trusted: boolean): { active: Skill[]; pendingRepo: Skill[] }`.

- [ ] **Step 1: Write the failing tests.**
  - An untrusted repo leaves repo skills in `pendingRepo`, and only user skills are `active`.
  - After `trust`, the same hash makes them active.
  - Editing one byte of a repo SKILL.md changes `repoSkillsHash`, so `isTrusted` is false again.
  - A corrupt JSON trust file is treated as empty and does not throw. The original is kept as `.bak`.
  - The saved file mode is `0o600`.
- [ ] **Step 2:** Run `pnpm -F @rewire/skills exec vitest run test/trust.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement the store. It is keyed by `realpath(repo)`.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(skills): per-repo trust pinned to content hash`.

### Task 6: Skill snapshot and the `skill` tool

**Files:**
- Create: `packages/skills/src/snapshot.ts`, `packages/skills/src/tool.ts`, `packages/skills/prompts/skills-index.md`
- Test: `packages/skills/test/tool.test.ts`

**Interfaces:**
- Consumes: `AgentTool` from `@rewire/loop`.
- Produces:
  - `materialize(skills: Skill[], scratch: string): Promise<SkillSet>`. It copies each skill dir to `<scratch>/skills/<name>/`, read-only (0444 files and 0555 dirs), and re-hashes the copy. It throws `skill_invalid` when the copy's hash differs.
  - `type SkillSet = { skills: Skill[]; root: string }`.
  - `skillIndex(set: SkillSet): string`, the system-prompt section. It lists `name: description` per skill inside a `fenceUntrusted("skills_index", …)` block, and states that skills cannot override harness rules.
  - `skillTool(set: SkillSet, onLoad: (s: Skill) => void): AgentTool`. The tool is named `skill` and takes args `{ name: string }`. It returns the body, fenced as `skill:<name>`, plus the materialised dir path and its file list. For an unknown name it returns `isError` with the list of available names.

- [ ] **Step 1: Write the failing tests.**
  - The tool returns the body for a known name, and `onLoad` is called once with that skill.
  - An unknown name gives `isError: true`, and the content lists the available names.
  - The materialised files are not writable (`access(W_OK)` fails).
  - Tampering with a source file between discovery and `materialize` throws `skill_invalid`.
  - The `skillIndex` output contains every name, and contains no body text.
- [ ] **Step 2:** Run `pnpm -F @rewire/skills exec vitest run test/tool.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement the snapshot and the tool.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(skills): hashed snapshot and on-demand skill tool`.

### Task 7: Skills in the author stages, and the report

**Files:**
- Modify:
  - `packages/pipeline/src/orchestrator.ts` (`RunPipelineInput.skills?: SkillSet`);
  - `packages/pipeline/src/stages/{spec,test-writer,implementer}.ts`;
  - `packages/pipeline/src/report.ts`.
- Test: `packages/pipeline/test/skills.test.ts`, `packages/pipeline/test/report.test.ts`

**Interfaces:**
- Consumes: `SkillSet`, `skillIndex`, `skillTool` (Task 6); the `skill_loaded` event (Task 1).
- Produces: each author stage adds `skillIndex(set)` to its system prompt and `skillTool` to its tools when `skills` is set. Each load emits `skill_loaded`. `ReportData.skillsUsed: Array<{ name; source; sha256; stages: string[] }>` is rendered as a `## Skills used` section, which is omitted when empty.

- [ ] **Step 1: Write the failing tests** (faux provider, as in `orchestrator.e2e.test.ts`):
  - The spec, test-writer and implementer requests contain the skills index.
  - The review and verifier requests contain neither the index nor a `skill` tool spec. Assert over `provider.requests` by `stage`.
  - A faux script that calls `skill {name:"tdd"}` in test-writer produces a `skill_loaded` event and a report line `- tdd (user, sha256 <first 12>) — test-writer`.
  - With no `skills` input, the prompts are byte-identical to today's (snapshot the system prompt).
- [ ] **Step 2:** Run `pnpm -F @rewire/pipeline exec vitest run test/skills.test.ts test/report.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Thread `skills` through. The reviewers package is not touched.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(pipeline): skills in author stages only, listed in the report`.

### Task 8: Checkpoint hook in the pipeline

**Files:**
- Modify: `packages/pipeline/src/orchestrator.ts`, `packages/pipeline/src/stages/spec.ts`, `packages/pipeline/src/report.ts`
- Test: `packages/pipeline/test/checkpoints.test.ts`

**Interfaces:**
- Consumes: `CheckpointKind`, `CheckpointDecision` (Task 1).
- Produces:
  - `RunPipelineInput.checkpoint?: (cp: Checkpoint) => Promise<CheckpointDecision>`, where `Checkpoint = { kind: "contract"; contract: Contract } | { kind: "tests"; manifest: FrozenTestManifest; files: Array<{ path: string; content: string }> } | { kind: "commit"; diff: string; reportPreview: string }`.
  - The contract checkpoint is called after `runSpecStage`. `revise(note)` re-runs the spec stage with `## Reviewer note (from the user)\n<note>` appended to the task, at most 3 times. A fourth `revise` is treated as `stop`.
  - The tests checkpoint is called after `runTestWriterStage` and before the freeze commit.
  - The commit checkpoint is called before the final commit, only when the TUI enables it.
  - `stop` gives `Escalation("stopped_by_user", …, [note])`.
  - `ReportData.checkpoints: Array<{ kind; action; note? }>` is rendered as a `## Checkpoints` section.

- [ ] **Step 1: Write the failing tests.**
  - With no `checkpoint` input, the e2e event sequence is unchanged (compare event types with today's fixture).
  - `approve` on both: the run verifies, and the report lists 2 approvals.
  - `revise("AC-2 is a change")` re-runs spec: the second spec request contains the note, fenced as user text.
  - Four revisions stop the run with `stopped_by_user`.
  - `stop` at `tests` gives exit status `escalated`, reason `stopped_by_user`, and no frozen-tests commit exists in the worktree.
  - An abort signal fired while `checkpoint` is pending resolves the run as `interrupted` within 1 s.
- [ ] **Step 2:** Run `pnpm -F @rewire/pipeline exec vitest run test/checkpoints.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement the hook. Race each checkpoint promise against the abort signal.
- [ ] **Step 4:** Run the same command. Expected: PASS. Then run `pnpm -F @rewire/pipeline test`, which must be fully green.
- [ ] **Step 5:** Commit: `feat(pipeline): optional approval checkpoints (contract, tests, commit)`.

### Task 9: `@rewire/session`: the chat agent

**Files:**
- Create: `packages/session/{package.json,tsconfig.json,vitest.config.ts}`, `packages/session/src/{index.ts,chat.ts,store.ts}`, `packages/session/prompts/chat.md`
- Test: `packages/session/test/chat.test.ts`, `packages/session/test/store.test.ts`

**Interfaces:**
- Consumes: `runAgent` with `history` (Task 2); `createTools` with stage `"chat"` and allow `["read","grep","find","bash"]` (Task 3); `SkillSet`/`skillTool`/`skillIndex` (Task 6).
- Produces:
  - `class ChatSession`:
    - `constructor(opts: { repo; model: ModelRef; provider: Provider; policy: Policy; skills: SkillSet; store: SessionStore; emit: (e: ChatEvent) => void })`;
    - `send(text: string, signal?: AbortSignal): Promise<ChatTurn>`;
    - `history(): ChatMessage[]`.
  - `ChatTurn = { text: string; proposal?: { task: string } }`.
  - The `propose_run` tool (args `{ task: string }`) records the proposal and ends the turn. The UI asks the user to confirm it.
  - `ChatEvent` = `{ type: "tool_call"; tool; summary; isError } | { type: "skill_loaded"; name } | { type: "assistant_text"; text }`.
  - `SessionStore`: `create(repo)`, `append(id, msg)` (redacted JSONL), `list(repo)` (newest first, with the first user line as the title), and `load(id)`. `load` throws `session_corrupt` on a bad line and skips nothing silently.

- [ ] **Step 1: Write the failing tests** (FauxProvider plus a temp git repo, as in `packages/pipeline/test`):
  - Two `send` calls: the second request includes the first exchange.
  - A faux `bash {command:"echo x > src/math.ts"}` returns `isError: true`, and `git status --porcelain` is empty afterwards.
  - A faux `propose_run {task:"fix wrap"}` makes `send` resolve with `proposal.task === "fix wrap"`.
  - The tool list has no `write` or `edit`.
  - The system prompt contains the skills index, and the `skill` tool works.
  - The store redacts `sk-…` tokens.
  - `list` orders sessions newest first.
  - A truncated last line makes `load` throw `session_corrupt`.
- [ ] **Step 2:** Run `pnpm -F @rewire/session test`. Expected: FAIL.
- [ ] **Step 3:** Implement the package.
  - `chat.md` says the agent investigates and explains.
  - It must never claim to have changed code: changes happen only through `propose_run`.
  - It writes the task as a precise, self-contained request, stating explicitly what must keep working.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(session): read-only chat agent with skills and run proposals`.

### Task 10: Gated run controller

**Files:**
- Create: `packages/session/src/runs.ts`
- Test: `packages/session/test/runs.test.ts`

**Interfaces:**
- Consumes: `runPipeline` with `checkpoint`, `skills` and `ask` (Tasks 7 and 8).
- Produces:
  - `class RunController`:
    - `start(task: string, opts: { checkpoints: Set<CheckpointKind> }): RunHandle`; it throws `run_in_progress` when a run is active;
    - `RunHandle = { events: AsyncIterable<RunEvent>; pending(): PendingPrompt | undefined; answer(p: PendingPrompt, value: CheckpointDecision | string[] | null): void; abort(): void; done: Promise<RunOutcome> }`;
    - `PendingPrompt = { kind: "checkpoint"; checkpoint: Checkpoint } | { kind: "clarify"; questions: string[] }`.
  - `outcomeMessage(o: RunOutcome): string` builds the chat-history note added after a run: status, branch or escalation reason, question, and report path.

- [ ] **Step 1: Write the failing tests** (faux pipeline seams):
  - A second `start` while the first is running throws `run_in_progress`.
  - With the `contract` checkpoint enabled, `pending()` becomes a contract checkpoint, and `answer(approve)` continues the run.
  - `abort()` while a checkpoint is pending makes `done` resolve with `escalated`/`interrupted`, and a new `start` is then allowed.
  - Checkpoints not in the set auto-approve without a pending prompt.
  - `outcomeMessage` for an escalation contains the reason and the question.
- [ ] **Step 2:** Run `pnpm -F @rewire/session exec vitest run test/runs.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement the controller. Adapt `ask` and `checkpoint` to `pending`/`answer` with one deferred promise each.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(session): one-at-a-time gated run controller with checkpoints`.

### Task 11: `@rewire/tui`: app shell and transcript

**Files:**
- Create: `packages/tui/{package.json,tsconfig.json,vitest.config.ts}` (with `jsx: "react-jsx"`), `packages/tui/src/{index.ts,app.tsx,transcript.tsx,input.tsx,sanitize.ts,theme.ts}`
- Test: `packages/tui/test/transcript.test.tsx`, `packages/tui/test/sanitize.test.ts`

**Interfaces:**
- Consumes: `ChatSession`, `ChatEvent` (Task 9).
- Produces:
  - `sanitize(text: string): string` strips ANSI CSI/OSC/DCS sequences and C0/C1 controls other than `\n` and `\t`.
  - `<App session runController config />` renders the transcript and the input box:
    - the transcript shows user lines `> …`, assistant text, and tool lines `● Read src/x.ts` (red `✗` on error);
    - the input box is multi-line with Shift+Enter and has ↑/↓ history.
  - `renderTui(deps): Promise<number>` (the exit code).

- [ ] **Step 1: Write the failing tests** (`ink-testing-library`):
  - `sanitize("a\x1b]52;c;ZXZpbA==\x07b\x1b[2Jc")` returns `"abc"`.
  - An assistant reply containing `\x1b[31m` renders with no ESC byte in `lastFrame()`.
  - A tool-call event renders as `● Read src/math.ts`.
  - Typing `hello⏎` calls `session.send("hello")`, and the user line appears.
- [ ] **Step 2:** Run `pnpm -F @rewire/tui test`. Expected: FAIL.
- [ ] **Step 3:** Implement with Ink 6 + React 19. Add `ink`, `react` and dev `ink-testing-library`, `@types/react`.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(tui): Ink app shell, transcript and input`.

### Task 12: Run board and checkpoint panels

**Files:**
- Create: `packages/tui/src/board.ts` (a pure reducer), `packages/tui/src/board.tsx`, `packages/tui/src/checkpoint.tsx`
- Test: `packages/tui/test/board.test.ts`, `packages/tui/test/checkpoint.test.tsx`

**Interfaces:**
- Consumes: `RunHandle` (Task 10).
- Produces:
  - `reduceBoard(state: BoardState, e: RunEvent): BoardState`. The stages are `Spec`, `Tests`, `Implement`, `Gates`, `Review`, `Commit`, each `pending | running | done | failed`, with a one-line detail.
  - The detail lines are: counts of change/preserve criteria; the test count with `red ✓` and `frozen`; the last tool call; gates passed out of total; findings and verdicts; and the fix round.
  - `<Board />` truncates every line to `stdout.columns`.
  - `<CheckpointPanel />` handles `contract` (criteria with kinds, plus `[a]pprove [e]dit via chat [s]top`), `tests` (file list and the frozen-test count, plus `[a]pprove [v]iew [s]top`) and `commit` (diff stat, plus `[a]pprove [s]top`).
  - `e` opens the input box prefilled with `revise: `, and its submission becomes `revise(note)`.

- [ ] **Step 1: Write the failing tests.**
  - The reducer sequence `stage_start spec`, `stage_end spec ok` gives Spec `done`.
  - A `gate_result fail` gives Gates `failed` with the gate's name.
  - A `fix_round 2` shows `round 2` on Implement.
  - Rendering at `columns: 40` gives no line longer than 40.
  - A resize from 120 to 40 mid-render does not throw.
  - Pressing `a` on the contract panel calls `answer` with `approve`.
  - `e`, then typing `AC-2 is a change⏎`, calls `answer` with `{action:"revise", note:"AC-2 is a change"}`.
- [ ] **Step 2:** Run `pnpm -F @rewire/tui exec vitest run test/board.test.ts test/checkpoint.test.tsx`. Expected: FAIL.
- [ ] **Step 3:** Implement the board and the panels.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(tui): live stage board and checkpoint panels`.

### Task 13: Slash commands and the skill trust prompt

**Files:**
- Create: `packages/tui/src/commands.ts`, `packages/tui/src/trust-prompt.tsx`
- Test: `packages/tui/test/commands.test.ts`, `packages/tui/test/trust-prompt.test.tsx`

**Interfaces:**
- Produces: `parseCommand(line: string): Command | undefined`, covering:
  - `/run <task>`, which starts a gated run directly and skips `propose_run`;
  - `/skills`, which lists active, pending and shadowed skills and re-opens the trust prompt for pending ones;
  - `/checkpoints [contract] [tests] [commit] | off`;
  - `/model`, which shows the routing;
  - `/resume [id]`, which lists sessions or loads one;
  - `/clear`, `/doctor` (which reuses `runDoctor` output), `/help` and `/exit`.

  An unknown `/x` shows `unknown command /x` and is not sent to the model. At startup, when `pendingRepo` is non-empty, `<TrustPrompt />` shows each repo skill's name and description with `[y]es [n]o [v]iew files`. `y` calls `trust` + `saveTrust`, and `n` keeps them pending for the session.

- [ ] **Step 1: Write the failing tests.**
  - `parseCommand("/checkpoints contract commit")` returns the set `{contract, commit}`.
  - `"/checkpoints off"` returns the empty set.
  - `"/run"` with no task is an error message.
  - A proposal card renders `Run this as a gated task? [y/n]`, and `y` calls `runController.start(task)`.
  - The trust prompt `y` writes the store with a hash equal to `repoSkillsHash`.
  - `v` lists the skill's files with their sizes.
- [ ] **Step 2:** Run `pnpm -F @rewire/tui exec vitest run test/commands.test.ts test/trust-prompt.test.tsx`. Expected: FAIL.
- [ ] **Step 3:** Implement the commands and the trust prompt.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(tui): slash commands and repo-skill trust prompt`.

### Task 14: CLI entry point and Ctrl-C

**Files:**
- Modify: `packages/cli/src/main.ts`, `packages/cli/src/sigint.ts`; create `packages/cli/src/interactive.ts`
- Test: `packages/cli/test/cli.test.ts`, `packages/cli/test/interactive.test.ts`

**Interfaces:**
- Consumes: `renderTui` (Task 11), `discoverSkills` and the trust functions (Tasks 4 and 5), `resolveModels`/`resolveRouting` (existing).
- Produces:
  - `rewire` with no args, when both stdin and stdout are TTYs, runs the preflight (models and the sandbox binary, as `rewire run` does) and then opens the TUI.
  - With no TTY, it prints `USAGE` and exits 1 (unchanged). `rewire chat` forces the TUI, and exits 1 with `tui_requires_tty` when there is no TTY.
  - Ctrl-C during a run calls `RunHandle.abort()`. Ctrl-C while idle exits 0. A second Ctrl-C within 1 s exits 130.

- [ ] **Step 1: Write the failing tests.**
  - The existing `"no arguments prints usage and exits 1"` test still passes, since it runs with a non-TTY stdio.
  - `rewire chat` with a non-TTY gives exit 1 and stderr containing `tui_requires_tty`.
  - The interactive sigint state machine (a unit test with fake timers): idle + Ctrl-C gives exit 0; running + Ctrl-C calls abort and leaves no exit; two presses within 1000 ms give exit 130.
- [ ] **Step 2:** Run `pnpm -F @rewire/cli test`. Expected: FAIL.
- [ ] **Step 3:** Implement the entry point and the Ctrl-C handling.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(cli): rewire opens the interactive TUI on a TTY`.

### Task 15: npm bundle and an end-to-end TUI smoke test

**Files:**
- Modify: `scripts/npm/build.mjs` (it bundles `ink`, `react` and `yoga-layout`; THIRD_PARTY_LICENSES picks up the new deps), `scripts/npm/smoke.mjs`, and `npm/sheperd/package.json` (no new runtime dependencies; everything is bundled)
- Create: `packages/tui/test/e2e.test.tsx`

**Interfaces:**
- Consumes: everything above, with the faux provider.

- [ ] **Step 1: Write the failing tests.**
  - E2E (`ink-testing-library` plus FauxProvider plus a temp repo):
    1. type `the add function is wrong`;
    2. the faux chat replies with `propose_run`;
    3. press `y`;
    4. the contract panel appears; press `a`;
    5. the tests panel appears; press `a`;
    6. the board reaches Commit `done`, and the transcript shows `verified → branch rewire/…`.
  - `smoke.mjs`:
    - the packed CLI with no TTY still prints the usage and exits 1;
    - `rewire chat </dev/null` exits 1 with `tui_requires_tty`;
    - the bundle contains no `require("react")`, so React is bundled, not external.
- [ ] **Step 2:** Run `pnpm -F @rewire/tui exec vitest run test/e2e.test.tsx && node scripts/npm/build.mjs && node scripts/npm/smoke.mjs`. Expected: FAIL.
- [ ] **Step 3:** Update the bundle config.
  - Ink's optional `react-devtools-core` import is marked as an esbuild `external` with a stub, so it is never loaded.
  - Confirm the bundle size grows by less than 3 MB.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit: `build(npm): bundle the TUI; smoke-test the interactive entry points`.

### Task 16: Docs and design decisions

**Files:**
- Modify: `README.md`, `docs/DESIGN-DECISIONS.md`, `CLAUDE.md`
- Test: `packages/pipeline/test/known-limitations.test.ts` (it must stay green)

- [ ] **Step 1:** Add `docs/DESIGN-DECISIONS.md` entries:
  - #29: Interactive session = chat, then gated run; the chat agent cannot write.
  - #30: Claude skills: sources, trust pinning, author stages only, host-side snapshot.
  - #31: Checkpoints: defaults, revise limit 3, `stopped_by_user`.
  - Each entry gets a **Why**.
- [ ] **Step 2:** Update the README:
  - a `## Interactive mode` section after Quick start: start with `rewire`, a sample session, the slash command table, and checkpoints;
  - a `## Skills` section: where skills are loaded from, trust prompts, and which stages use them;
  - `.rewire/sessions/` in the ignore list;
  - a Quick start step 4 alternative: `rewire` (interactive).
- [ ] **Step 3:** Update CLAUDE.md's package list with `skills`, `session` and `tui`, and their place in the dependency order.
- [ ] **Step 4:** Run `pnpm -r build && pnpm -r --workspace-concurrency=1 test && pnpm biome check .`. Expected: all green.
- [ ] **Step 5:** Commit: `docs: interactive mode, skills and checkpoints`.
