# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

rewire is an anti-slop coding harness. It turns a task into a contract, writes the tests first and freezes them, then has a model implement against those tests inside a sandbox. It commits a result to the branch `rewire/<runId>` only after hard gates and an independent multi-model review pass. It is a TypeScript pnpm monorepo (`packages/*`, plus `bench`) with one Rust crate (`crates/rewire-sandbox`).

On npm it's published as **`shepherd-ai`** (the CLI binary is `rewire`), with per-platform sandbox packages `shepherd-ai-<os>-<arch>`.

Design rationale lives in `docs/DESIGN-DECISIONS.md`, as a numbered decision table that also covers decisions from live runs. Read it before changing pipeline behaviour, and add a numbered entry when you make a new design decision.

## Commands

```sh
cargo build --release -p rewire-sandbox   # sandbox helper; the CLI finds target/{release,debug} in a checkout
cargo test --workspace
pnpm install --frozen-lockfile
pnpm -r build                             # tsc per package; required before tests (see below)
pnpm -r --workspace-concurrency=1 test    # = pnpm test; CI runs tests serially
pnpm biome check .                        # = pnpm lint (biome is both linter and formatter)
```

CI runs these commands on Ubuntu and macOS, split across machines (design decision #49): `.github/workflows/ci.yml` has, per OS, a `packages` job (cargo tests, every package's tests except the pipeline's `test/e2e/` files, then the npm package smoke test with `scripts/npm/build.mjs` and `scripts/npm/smoke.mjs`) and five `e2e` jobs (`vitest run test/e2e --shard=k/5`), all set up by `.github/actions/setup`; `.github/workflows/lint.yml` runs `biome check`. Changes to Markdown, `docs/` or `npm/shepherd-ai/package.json` alone run lint only. The pipeline's end-to-end tests live in `packages/pipeline/test/e2e/` (shared helpers in `helpers.ts`); shards are balanced by file count, so add a new test to the lightest file, or add a file and raise `E2E_SHARDS` and the matrix's `e2e` parts together.

Single package, file or test:

```sh
pnpm -F @rewire/pipeline test
pnpm -F @rewire/pipeline exec vitest run test/spec.test.ts
pnpm -F @rewire/pipeline exec vitest run -t "name of the test"
```

**Packages import each other through `dist/`.** Each package's `exports` points at `dist/index.js`, so after changing package A, rebuild A (`pnpm -F @rewire/A build`, or `pnpm -r build`) before testing a package that depends on it. `@rewire/cli` rebuilds itself in `pretest`.

Running the CLI from source: `node packages/cli/dist/main.js run "<task>" --repo <path> [--models <file>] [--headless]`, and `... doctor`, and `... index [--repo <path>] [--rebuild]`.

The deterministic **faux provider** needs no models or network. Set `REWIRE_FAUX_SCRIPT=<json file>` and it scripts the model turns (`packages/cli/src/faux.ts`, `packages/providers/src/faux.ts`). Pipeline and CLI tests use it.

Bench (`bench/README.md`):

- `pnpm bench:validate` checks tasks and traps with no models, so it's free;
- `pnpm -F bench test` runs the scorer unit tests;
- `pnpm -F bench selftest` runs end to end with the faux provider;
- `pnpm bench` calls **real models and costs money**.

The system tools the gates need at runtime are git, ripgrep, semgrep and gitleaks, plus bubblewrap on Linux; macOS uses the built-in `sandbox-exec`.

## Architecture

Package dependency direction, from bottom to top: `core`, then `web`, `policy` and `providers`, then `sandbox`, `pack-typescript`, `loop` and `skills`, then `memory` and `index`, then `gates` and `tools`, then `reviewers`, then `pipeline`, then `session`, then `tui`, then `cli`.

- **`core`**: zod schemas (contract, criteria with `kind: change | preserve`, events), `RewireError(code, message, hint)`, run ids, secret redaction, and `fenceUntrusted()`.
  - Errors are identified by a stable snake_case `code` (e.g. `preserve_fails_now`, `ollama_request_dropped`). Tests and docs refer to codes, so treat them as API.
  - Anything model-written or user-written that goes into another model's prompt is fenced as data with `fenceUntrusted`.
  - The diagnostics log (`logging.ts`, design decision #55): `logEvent(kind, fields)` from anywhere, metadata only (never prompts, replies, file contents), context via `withLogContext`; written only after the CLI's `startLogging`, to `$XDG_STATE_HOME/rewire/logs/`. Model calls are logged by `instrumentProvider` (providers), runs/stages/tools/sandbox/chat/TUI at their own seams. `ensureRewireDir` / `writeRewireIgnore` keep `.rewire/` out of git (#54).
- **`pipeline`**: `orchestrator.ts` `runPipeline()` drives the stages.
  1. **spec** (`stages/spec.ts`): task → contract. Ambiguity escalates with `clarification_required` in headless mode. A contract with no `change` criterion is refused.
  2. **test-writer**: writes tests, then runs the red check against the unchanged repo. `change` tests must fail on an assertion and `preserve` tests must pass. Every test must assert, and the harness probes that the runner enforces this.
  3. **Freeze**: tests are frozen and hashed (`frozen.ts`, written to `manifest.json`).
  4. **implementer** works in a git worktree. `tree-guard.ts` and `node-modules-guard.ts` protect it.
  5. **gates**, then **reviewers**, then **fix loop** (`fix-loop.ts`, using `loop` for progress and oscillation detection and re-planning).
  6. **report** (`report.ts`), then commit.
  - **Plans** (`plan.ts` `runPlan`, design decision #52): a Markdown plan (`parsePlan` in `core`) runs each task as one `runPipeline` with `base` set to the previous task's verified commit, on `rewire/plan-<id>`; open questions become recorded rulings, a task escalation stops the plan (resumable), and `reviewRange` reviews the whole branch with up to two gated fix runs. State in `.rewire/plans/<id>/`.
  - Each run writes `.rewire/runs/<runId>/{events.jsonl, contract.json, manifest.json, report.md, process.json}` into the target repo.
  - The spec compiles the contract as the final turn of its exploration conversation (`SpecSession`, #59); criteria carry `verification: test|typecheck|review`, contracts carry `assumptions[]`; the user's task (fenced `untrusted_task`) reaches the test writer and implementer. The fix loop scores items inside gates (failing tests, diagnostics), not gates. Resume works from an approved contract, along resume chains and for abandoned runs.
- **`web`** (depends on `core` only): every web call made from the rewire process, never from inside the sandbox.
  - `webFetch` is an SSRF-guarded direct GET. Every hop is resolved and refused if any address is loopback, private, link-local, CGNAT, multicast or unspecified, and the socket is pinned to the vetted IP. It follows at most 5 redirects by hand and reads only text types, with HTML turned into text that keeps its links.
  - `webSearch` uses a pluggable backend chosen by `resolveSearch`: Ollama (the default), Tavily, Brave or SearXNG, set by `[web]` in models.toml or picked by whichever key is present.
  - `checkOutgoing` refuses a query or URL that carries a `SECRET`. Refusals throw `WebError`, which has no code.
- **`providers`**: Anthropic, OpenAI, Ollama and faux behind one interface, plus Claude on Bedrock, Vertex and Foundry, Azure OpenAI, Gemini and `[endpoints.<name>]` OpenAI-compatible endpoints (design decision #35). Cloud SDKs are imported lazily. An endpoint's family comes from its `family` key or the model id, never the endpoint name (`family.ts`).
  - `registry.ts` resolves `models.toml` or env auto-detection.
  - `family.ts` decides model families. Reviewer and verifier are chosen cross-family from the implementer when possible.
  - `fitness.ts` probes models.
  - Ollama serves one request at a time per model. The reply timeout is `REWIRE_OLLAMA_TIMEOUT_S`, else `[providers.ollama] timeout_s` in models.toml, else 900 s (`resolveOllamaTimeout` says which). A streamed reply gets it only until its first chunk, then a 120 s idle timeout (design decision #37).
  - Streaming is opt-in via `onDelta`; only the TUI chat passes it (design decision #33). Ollama streams every call internally anyway (no-op sink), so first-chunk and idle timeouts apply to pipeline calls too (#58).
  - Per-role output (#58): `ChatRequest.reasoning` and `toolChoice`, models.toml `[output.<role>]` / `[output.models."<ref>"]` (`max_tokens`, `reasoning`, `thinking`), applied by `tuneProvider` (`pipeline/src/output.ts`); `modelThinks` decides reasoning-model defaults. The loop continues after a length stop, returns malformed tool arguments to the model, and has an optional `wrapUp` (turns-left note, final turn without tools).
- **`sandbox`** (TS) wraps **`crates/rewire-sandbox`** (Rust). All agent writes and command execution go through it: bubblewrap on Linux, `sandbox-exec` profiles on macOS.
  - The CLI's binary lookup order (`REWIRE_SANDBOX_BIN`, then the checkout's `target/`, then the sha256-pinned `shepherd-ai-<os>-<arch>` package, then `PATH`) is security-relevant and documented in the README. Keep the two in sync.
- **`index`**: the code index. Tree-sitter (WASM) parses TypeScript, TSX, JavaScript, Python, Go, Rust and Java into per-file records (definitions, call references, imports, doc comments), keyed by content hash and stored under `.rewire/index/`.
  - Grammars and the `web-tree-sitter.wasm` runtime are vendored in `packages/index/grammars/` and refused unless they match `SHA256SUMS` (`binary_missing`, like the sandbox pin). `Parser.init` gets the verified runtime bytes (`wasmBinary`). Queries are in `packages/index/queries/*.scm`. In the npm bundle, both directories ship under `assets/index/` (`assetsFor`, via `assetRoot`). A web-tree-sitter bump has to re-copy the runtime `.wasm`, and a test checks it.
  - It indexes `git ls-files --cached --others --exclude-standard`, minus symlinks, any path reached through a symlinked directory, binary files, files over 1 MB, and whatever the sandbox binary denies reading. That last decision comes from one `rewire-sandbox check-paths` run per refresh, under the `readDeny` of the `profileFor` profiles. There is no TypeScript matcher, and verdicts are never cached. Without the binary, the index refuses to index.
  - `refresh()` checks (mtime, size), then the content hash, and parses only new content. It answers `partial` after 20 s and keeps going in the background.
  - Its `git ls-files` is hardened: no hooks, no fsmonitor, and no system or global config. `.rewire/index` is a run artifact, so it never counts toward `dirty_tree`. Design decision #40 covers the rationale and the residuals.
- **`gates`**: hard blocks, never advisory. They are tests (including `requireAssertions`), types, lint, semgrep, gitleaks, dependency audit, suppressions (added `@ts-ignore`, `eslint-disable`, `as any`…) and frozen-test integrity (frozen helpers included). Language specifics come from **`pack-typescript`**, the only language pack in v0.1.
  - Real projects (#56): the test harness is built from the project's own unchanged vitest/jest config (`harness.ts`: aliases incl. tsconfig `paths`, setupFiles, environment, plugins); base tests run only where the project's own include/exclude and repo-only `testGateExclude` select them; frozen tests always run. Gates may implement `baseline()`: run once per base commit (`pipeline/src/gate-baseline.ts`, cached in `.rewire/cache/baselines/`), and only new failures block. Fixtures mirroring a Next.js project live in `packages/gates/test/fixtures/ts-vitest-app`.
- **`policy`**: tighten-only layering: built-in, then org, then the repo's `.rewire/policy.toml`, then the run. Protected paths (policy, CI, lint configs) are never writable by any agent stage.
  - `[web]` (`enabled`, `deny_domains`, `allow_domains`, snake_case) only tightens: `enabled` can only go false (`policy_loosening`), deny lists form a union, allow lists intersect.
- **`tools`**: the implementer agent's tools (read, write, edit, find, grep, bash), routed through the sandbox and policy.
  - `code.ts` `createCodeTools` provides `code_map`, `outline`, `symbol`, `references` and `code_search` over one `CodeIndex`.
    - The chat, spec and implementer get all five; the test-writer gets `code_map` and `outline` only (`TEST_WRITER_CODE_TOOLS`); reviewers and verifiers get none.
    - Results are `redact(sanitizeTerminal())` and capped at 48 KiB. Failures are tool results, never throws.
    - Each answer reports tokens saved via `onSaved`, which feeds the chat and run `tokens_saved` events.
    - The same access turns on the outline-first `read` (over 300 lines, known language, no offset or limit). Plain `read` output stays raw.
  - `web.ts` `createWebTools` gives `web_search` and `web_fetch` to the chat, spec and implementer only (never the test-writer, reviewers or verifiers; design decision #38). It is the one sink for web text: `stripControls`, `redact`, an `untrusted_web` fence, policy filtering of result URLs, and a `web_request` audit event per call. Policy also covers the search service's host, and the literal values of configured search keys are refused outgoing and redacted incoming. Its `summary` hook keeps raw arguments out of `tool_call` events, its `storedArguments` hook keeps a refused call's arguments out of the history, and its display-only `ToolResult.preview` lines feed the TUI (`● WebSearch("…")`, `● Fetch(host/path)`). With policy web off (`webOffReason`) there are no tools and the prompts are byte-identical. Faux mode gets no web access.
- **`reviewers`**: security, spec-compliance, correctness (owns `broken`) and silent-failure reviewers, an advisory quality reviewer (slop categories, severity ≤1, harness-built `<related>` code-index context, no tools), plus a verifier that tries to refute findings. Findings must cite evidence. spec-compliance and the verifier see the task and the frozen tests (read-only): a `fake_verification` finding on a frozen test escalates. The verifier may answer `unverifiable`; prompts are sized to the model window (#60).
- **`skills`**: discovers, validates, trusts, hashes and snapshots `SKILL.md` skills.
  - Skills are off by default (design decision #48): one loads only when the user turned it on for the project, in their own `$XDG_CONFIG_HOME/rewire/projects.json` (`activation.ts`). They are found in `~/.claude/skills`, `$XDG_CONFIG_HOME/rewire/skills` and the repo's `.claude/skills`; a repo skill that is on also needs trust pinned to a sha256 in `$XDG_CONFIG_HOME/rewire/trusted-skills.json`.
  - `catalog-data.ts` lists the official Anthropic and OpenAI skills (regenerate with `scripts/skills-catalog.mjs`); `install.ts` installs from the catalog, GitHub or a local dir after the user confirms; `search.ts` backs `/skills` and `rewire skills`.
  - Skills reach only the chat, spec, test-writer and implementer. Reviewers and the verifier never get them (design decision #30).
- **`memory`**: the AGENTS.md notes (design decision #50). `$XDG_CONFIG_HOME/rewire/AGENTS.md` (the user's) and `<repo>/AGENTS.md`, which is used only at a sha256 the user approved (`trusted-agents.json`, the skills trust store's format).
  - `agents-file.ts` parses and renders the file; rewire edits only the `<!-- rewire:learned -->` section and refuses notes that would loosen verification (`loosensVerification`). `store.ts` reads (symlinks only inside the folder), writes atomically under a lock in the config dir, and re-pins after its own edits; it never writes into an unapproved file. `notes.ts` renders the fenced prompt block; `learn.ts` turns a user message into add/remove ops (cue-gated, structured call).
  - Only the user's own words are learned from (chat messages, `/continue` answers; the CLI's `memory-control.ts`). Notes reach the chat, spec, test-writer and implementer, never reviewers or the verifier. The root `AGENTS.md` is a protected path and is excluded from `dirty_tree`.
- **`session`**: the chat agent (`read`, `grep`, `find`, `bash` under the sandbox `chat` profile, no writes), session persistence in `.rewire/sessions/`, and the controller that runs one gated pipeline at a time.
  - The chat model is the author model (`routing.spec`).
  - Chat context compaction (design decision #34): a code-checked structured record (`record.ts`, `compactor.ts`, `verify-ops.ts`) replaces old turns past the limit from `trigger.ts`, a read-only `recall` tool searches the full history, and the pipeline never compacts. Only `[user …]` items carry the user's authority; `inferred` items are never instructions. Nothing rendered is stored: a resume rebuilds the context from the stored record, fence id and render budget.
- **`tui`**: the Ink app: transcript, run board, checkpoints and slash commands, rendered from the `RunEvent` stream. All displayed text goes through `sanitize`.
  - Streaming is opt-in via `onDelta`, and only the chat uses it; the pipeline never streams. Streamed text is sanitized and redacted over the whole buffer on every render, never per delta (design decision #33).
  - `/model` (alias `/models`) is a two-step role picker over the CLI's `RoutingControl` (`packages/cli/src/routing-control.ts`): session-only overrides, the family refusal rule, and a rebuild by resume when the chat model or verifier changes (design decision #36). `/skills` is a list with per-skill details; its review row opens the trust prompt (never during a run). Both share `list-picker.tsx` and keep the chat input off while open.
  - Code tool calls are drawn once from `tool_call` and `tool_result` and their safe summaries: `● Map`, `● Outline(path)`, `● Symbol(name)`, `● References(name callers)`, `● Search("q")` (`TOOL_NAMES` in `transcript.tsx`). The chat's `tokens_saved` event becomes one dim line per turn, and `/context` shows the session's total.
  - `REWIRE_TUI_SELFCHECK=1` is an internal smoke-test switch.
  - Faux-provider caveat: chat and spec share one faux turn queue when they use the same model name, so a script must list the chat turns and spec turns in the order they are consumed.
- **`cli`**: the `run`, `doctor`, `chat` and `index` commands (bare `rewire` on a TTY opens the TUI), plus wiring.
  - `rewire index [--repo] [--rebuild]` (`index-command.ts`) builds the repo's `.rewire/index` and prints counts only.
  - `doctor`'s `index` line (`doctor-index.ts`) checks three things: the grammars and runtime verify and load, the located sandbox binary has `check-paths`, and the store's size and age. An old platform binary gives `✗ index`.
  - `doctor` prints a `web` line (`doctor-web.ts`): the search backend and the env var name it found, never a value, plus the policy state.
  - `run --no-web` adds `[web] enabled = false` as the run-layer policy; the bench passes it on every run.
  - `rewire plan <file>` and `rewire plan --resume <plan-id> --answer <text>` run plans (#52); the TUI has `/plan <file>`, the chat `propose_plan`, and `/continue` resumes a stopped plan.
  - `rewire runs`, `rewire diff <id>`, `rewire merge <id>` and the TUI's `/runs`, `/diff`, `/merge`, `/continue [run-id] <answer>` (#61); run outcomes are session `run_note` lines, fenced as `untrusted_run_result` for the chat, which also has a read-only `run_status` tool.
  - `rewire publish [status|push|pr|off|<id>]` and `/publish` (`publish.ts`, design decision #53): per-project opt-in, in the user's `publish.json`, to push each verified `rewire/<id>` branch (never forced, git hooks off), optionally `gh pr create --repo <pushed repo>` and `--auto-merge` (only onto a base with required checks). A `Publisher` (`autoPublisher`) goes to `RunControllerOptions.publish` and `runCommand`; plans push progress through `runPlan`'s `onProgress`; `publish_start`/`publish_end` events, logged to `publish.jsonl`. `run --no-publish` skips one run.
  - `run --no-memory` leaves the AGENTS.md notes out (the bench passes it too); `rewire memory [show|trust|remember|forget]` (`memory-command.ts`) and the TUI's `/memory`, `/remember`, `/forget` go through `MemoryControl` (`memory-control.ts`).
  - Exit codes: 0 only when verified, 1 for usage or prerequisite errors, 2 when the run escalates, 130 on a forced quit.
  - `--headless` writes events to stdout and the summary to stderr.
  - `rewire calibrate <model> [--max] [--yes] [--fresh]` measures a model's effective context with planted-fact probes (`calibrate.ts`). It is resumable, never automatic, and needs `--yes` on paid providers. Its exit codes differ from `run`: 0 when complete, 130 on the first Ctrl-C (it stops after the recorded lengths) as well as on a forced quit, and 1 on `calibration_failed` (including the paid gate without `--yes`).
- **`bench`**: 20 trap tasks (`bench/tasks/<id>/{fixture,hidden-tests,task.md}`).
  - Hidden tests are copied in only after the run, and run inside `rewire-sandbox`.
  - `bench/tasks/**` fixtures are deliberately not workspace members.

## Release

The `release.yml` workflow is triggered by a `v*` tag and publishes with npm Trusted Publishing (OIDC, no token) under the `next` dist-tag. A required reviewer gates it through the `npm-publish` environment.

The version to release is `npm/shepherd-ai/package.json`'s version together with its four `optionalDependencies` pins, which must match. A release is a version-bump PR (that file plus `docs/RELEASING.md` and the checklist), then a tag on the merge commit. See `docs/RELEASING.md`.

## Code navigation

`graft/` (gitignored, locally generated) holds an index of the codebase (`graft/INDEX.md`, with cards per package and crate). Prefer it for "where is X / what calls Y" questions before grepping.
