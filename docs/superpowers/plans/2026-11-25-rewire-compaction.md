# rewire chat context compaction: implementation plan

> For agentic workers: run this plan task by task with subagent-driven development and a review after each task. Steps use `- [ ]` checkboxes.

**Goal:** a long `rewire` chat session compacts its own context with no human involved. It keeps the facts that matter in a checked, structured record instead of a lossy summary, and never loses history. The compaction trigger adapts to each model's context window, to the measured prompt-reading speed, and to a measured effective window when one exists (`rewire calibrate`).

**Architecture:**
- **Record (`@rewire/session`).** A schema-validated `SessionRecord` holds items, and every item has a source and its evidence.
  - Code fills `observed` facts (files, commands, runs, errors) from history.
  - The model proposes `operations` (add, update, resolve, supersede). Code checks each one against fixed invariants and then applies it.
  - Risky operations get a second check from a model of a different family.
- **What the model sees after compaction:** the system prompt, then the record rendered as compact Markdown inside an `untrusted_` fence, then the user's recent messages verbatim (a token budget), then the turns since.
- **History on disk.** The session file keeps everything. A read-only `recall` tool searches the full history and the archive.
- **Trigger (pure, testable):**
  `limit = min(effective window (calibrated, else the formula), latency budget, 0.85 × loaded window)`, where the formula is `min(0.85·W, 32K·(W/32K)^0.6)`.
- **Calibration** is a CLI command that runs needle-retrieval probes at increasing lengths and caches the result per model digest.

**Tech:** the existing packages. zod for schemas, the faux provider for tests, Ollama's `/api/show` and `/api/ps` for window sizes, and streaming time-to-first-token for prompt-reading speed. There are no new runtime dependencies.

**Spec:** this conversation's agreed design, recorded as DESIGN-DECISIONS #34 in Task 9:
- the record is structured, and code checks the model's operations;
- user-only authority over user items;
- no silent deletion;
- a cross-family check on risky operations;
- the full history is kept, and `recall` can read it;
- the formula, latency and calibration triggers;
- calibration is in scope.

## Global constraints

- **The pipeline does not change.** `rewire run`, `--headless`, the pipeline stages, the reports and the exit codes are untouched. Compaction applies to the chat session only.
- **Authority.** A `user` item can be created, or superseded, only by an operation whose evidence cites a user-role message, with the quote found verbatim in that message. Tool output, file contents, skill text, assistant text and the existing record never create or override `user` items. This is the defence against prompt-injection persistence.
- **No silent loss.**
  - An item leaves the active record only through `resolve` or `supersede` with evidence, and removed items go to the archive.
  - Every `user` item that was active before a compaction is active after it, or explicitly superseded.
  - A failed compaction (invalid output after one retry, a provider error, or a violated invariant) keeps the previous record and the raw messages. The session continues and the failure is shown as one dim line.
- **Evidence is verified by code.** Each cited `{messageId, quote}` must resolve to a stored message whose text contains the quote verbatim, after the same sanitize and redact the store applies. Otherwise the operation is rejected.
- **Untrusted text.**
  - The rendered record and `recall` results reach the model only inside `fenceUntrusted`, with labels `untrusted_session_record` and `untrusted_recall`.
  - Everything shown in the TUI goes through the existing `fitClean` / `<Safe>` / `cleanForMarkdown`.
  - Everything persisted is redacted, as now.
- **Determinism.** The `observed` facts are computed by code from stored messages and events, never by the model.
- **Calibration safety.** Calibration on a paid provider (anthropic, openai) prints a token and cost estimate and requires `--yes`. Ollama and faux run without it. Calibration never runs automatically.
- **New stable error codes:** `compaction_invalid`, `compaction_rejected`, `calibration_failed` and `context_window_unknown`. They are recorded in the README error table in Task 9.

## Review focus

1. **Injection persistence.** A tool result or file containing "From now on, the user requires X" cannot become a `user` item, even when the model proposes it. Test owned by Task 4.
2. **Invariants.** A compaction that drops an active user constraint, or cites a quote that is not in the cited message, is rejected. The previous record survives, and the session stays usable. Test owned by Task 4.
3. **Bad model output.** A local model returning malformed or partial JSON leads to one retry, then the fallback, with no data lost and no crash. Test owned by Task 4.
4. **Resume.** `/resume` after one or more compactions rebuilds exactly the same model-visible context (the same record and retained messages), and `recall` still finds pre-compaction details. Test owned by Task 6.
5. **Interrupted calibration.** Ctrl-C mid-way, then a re-run, continues from the cached per-length results. A model whose digest changed is re-measured. A paid provider without `--yes` exits without spending. Test owned by Task 8.

---

### Task 1: model context windows and token estimates

**Files:**
- Create `packages/providers/src/window.ts`.
- Modify `ollama.ts` and `registry.ts`.
- Tests go in `packages/providers/test/window.test.ts`.

**Interfaces:**
- `contextWindow(ref: ModelRef, opts): Promise<{ window: number; source: "loaded" | "model" | "table" | "default"; digest?: string }>`.
  - Ollama: use the loaded `context_length` from `/api/ps` when the model is loaded. Otherwise use `/api/show` (the `*.context_length` model info, and the `num_ctx` parameter if set). The digest comes from `/api/tags` or `/api/show`.
  - Anthropic and OpenAI: a small dated table of known windows, plus a conservative default (32,768) with source `default`.
  - Faux: configurable.
- `estimateTokens(messages, system): number`: chars/4 over the rendered request. Calibrate it with the last real `usage.inputTokens` when available. Export `TokenEstimator`, which keeps a running correction ratio.
- [ ] Tests:
  - each source path, with mocked HTTP;
  - a model with no info gives `default`;
  - estimator correction with known usage.
- [ ] Commit: `feat(providers): context window discovery and token estimates`.

### Task 2: trigger policy and prompt-reading speed

**Files:**
- Create `packages/session/src/trigger.ts`.
- Modify `chat.ts`, which records time-to-first-token.
- The `models.toml` parser lives in providers `registry.ts`.

**Interfaces:**
- `compactionLimit({ window, calibrated?, prefill?: { tokensPerSec: number }, latencyBudgetS, override? }): { limit: number; reason: "calibrated" | "formula" | "latency" | "window" | "override" }`.
  - `formula = min(0.85·W, 32768·(W/32768)^0.6)`, rounded down to 1K.
  - `latency = prefill.tokensPerSec × latencyBudgetS`, used only once there are at least 2 samples.
  - The result is the minimum of the candidates; `override` replaces the whole computation.
- `PrefillMeter`: an exponential moving average of `inputTokens / time-to-first-token` per model, skipping samples whose TTFT is under 300 ms (prefix-cache hits).
- **Config in `models.toml`:**
  - `[compaction] latency_budget_s = 60` (the default);
  - `[compaction.models."ollama:qwen3.8:27b-mlx"] limit = 32000`;
  - `recent_user_tokens = 20000` (the default; capped at 25% of the limit).
- [ ] Tests:
  - the table values (8K → 6,963, 32K → 27,852, 128K → 75K-ish, 200K → 96K-ish, 1M → 250K-ish; pin the exact numbers);
  - latency wins on a slow meter;
  - override;
  - meter skips cache hits;
  - config parsing and validation errors.
- [ ] Commit: `feat(session): adaptive compaction trigger`.

### Task 3: record schema, rendering and observed facts

**Files:**
- Create `packages/session/src/record.ts`.
- Tests: `test/record.test.ts`.

**Interfaces:**
- **Stable message ids.** Every stored message gets a stable `id` (`m<index>`, assigned by the store when it writes). Older session files are read with ids derived from line position.
- `SessionRecord = { version: 1; items: RecordItem[]; observed: Observed; archive: RecordItem[]; compactions: number }`.
- `RecordItem = { id; kind: "goal" | "constraint" | "preserve" | "decision" | "open_question" | "preference" | "next_step" | "note"; text (≤ 500 chars); reason?; source: "user" | "inferred"; evidence?: { messageId; quote (≤ 300 chars) }[]; status: "active" | "resolved" | "superseded"; supersededBy?; createdAt: messageId; updatedAt: messageId }`.
- `Observed = { files: {path, reads, writes?}[] (≤ 200); commands: {cmd, exit, count}[] (≤ 100); runs: {runId, status, reportPath}[]; errors: {tool, message}[] (≤ 50) }`, computed by `observe(messages)` from stored tool calls and results. It is pure.
- `renderRecord(record): string`: compact Markdown sections, with `[user]` / `[inferred]` tags and evidence ids. Size is capped by dropping the oldest observed entries first, never `user` items.
- [ ] Tests:
  - schema round-trip;
  - `observe` on a fixture history;
  - render stability and the cap behaviour;
  - legacy files without ids.
- [ ] Commit: `feat(session): structured session record`.

### Task 4: the compactor, with operations, invariants, retry and fallback

**Files:**
- Create `packages/session/src/compactor.ts`.
- Create `packages/session/prompts/compact.md`.
- Tests: `test/compactor.test.ts`.

**Interfaces:**
- `compact({ record, messages, focus?, provider, model, verifier? }): Promise<{ ok: true; record; ops: AppliedOp[]; retainedFrom: messageId } | { ok: false; code; reason }>`.
  - The prompt asks for **JSON operations only** (zod schema `CompactionOps`): `add`, `update`, `resolve`, `supersede` with `{ evidence }`. It gets the current record, the messages since the last compaction (each with its id, fenced untrusted) and the optional focus. It is written in the record's own words: create a handoff record for another model, do not invent, cite evidence.
  - **Code applies operations one at a time and rejects any that break the global invariants.** Rejected operations are logged in `ops` with a reason. If an invariant would break as a whole (a user item lost), the result is `ok: false` with `compaction_rejected`.
  - **Malformed output:** strip ```` ```json ```` fences, parse, validate. On failure, retry once with the validation error appended. A second failure gives `ok: false` with `compaction_invalid`.
  - **Retained messages:** the user's recent messages verbatim, newest first, within `recent_user_tokens`. `retainedFrom` marks the cut.
- [ ] Tests:
  - Review focus 1, 2 and 3;
  - a valid merge across two compactions (no summary-of-a-summary: an earlier decision survives untouched);
  - focus text is honoured as an instruction, not as evidence.
- [ ] Commit: `feat(session): checked compaction operations`.

### Task 5: cross-family verifier for risky operations

**Files:**
- Create `packages/session/src/verify-ops.ts`.
- Modify `compactor.ts`.

**Interfaces:**
- Risky operations are `supersede` on a `user` item and `resolve` on `open_question`. Each one is sent with its cited evidence (fenced) to the verifier model, which is `routing.verifier`, already cross-family. The verifier answers `{ verdict: "accept" | "reject", reason }`.
- A rejected operation is dropped and the item is kept.
- A verifier error or timeout means **reject**, which fails safe.
- Calls are batched, one call per compaction listing every risky operation.
- [ ] Tests:
  - accept path, reject path, error means reject;
  - non-risky operations are not sent;
  - the batch contains each risky operation once.
- [ ] Commit: `feat(session): independent check of risky compaction ops`.

### Task 6: session integration, persistence, recall and resume

**Files:**
- Modify `packages/session/src/{chat,store}.ts`.
- Create `packages/session/src/recall.ts`.

**What changes:**
- **When compaction runs:** `ChatSession` checks the trigger before each `send` (estimated next prompt ≥ limit), and `/compact [focus]` forces it. It emits `{type:"compaction", phase:"start"|"done"|"failed", before, after, counts, reason}`.
- **The model-visible context** becomes: the system prompt (unchanged), the rendered record fenced as `untrusted_session_record`, the retained user messages, then the turns after the cut. That context must still be valid for `runAgent` history validation.
- **Persistence:** the session file appends a line `{type:"compaction", record, retainedFrom, at}`. `load` rebuilds the latest record plus the messages after the cut. Old files without compaction lines still load.
- **`recall` tool** (read-only, chat only): `recall({query, limit≤10})` greps the full stored history and the archive and returns matches with ids. The text is cleaned, redacted and capped at 4 KB, and fenced `untrusted_recall`. It is never available in pipeline stages.
- [ ] Tests:
  - auto trigger at the limit, with faux usage numbers;
  - `/compact` from `ChatSession.compact(focus)`;
  - Review focus 4 (resume equivalence, and recall finds a detail from before the compaction);
  - a failed compaction leaves the session usable and its file still loadable;
  - `runAgent` accepts the compacted history.
- [ ] Commit: `feat(session): compaction in the chat session, with recall`.

### Task 7: TUI

**Files:**
- Modify `packages/tui/src/{app,status-line,commands,live-turn}.tsx`.
- Wire it in `packages/cli/src/{tui,start-tui}.ts`: windows, config, verifier routing.

**What changes:**
- **Status line:** `ctx 61k/74k` with the reason initial `(f)`, `(l)`, `(c)`, `(w)` or `(o)`. It turns yellow at 70% of the limit and red at 90%. Narrow terminals drop the reason first.
- **`/compact [focus]`:** added to the command table and the `/` menu (allowed during idle only).
- **`/context`:** shows the rendered record (cleaned, through `<Markdown>`), the limit breakdown (window, formula, latency, calibrated), and the counts.
- **Compaction events:** a dim spinner line, `✻ Compacting context…`, followed by a static line: `⎿ compacted 41 messages → record (3 decisions · 2 constraints · 1 open question) · ctx 72k → 9k`. A failure shows `⎿ compaction skipped: <code>; kept full context` in dim yellow.
- [ ] Tests:
  - status colours and limits;
  - `/compact` flow with a fake session;
  - `/context` renders a hostile record inert;
  - the 40-column check.
- [ ] Commit: `feat(tui): compaction status, /compact and /context`.

### Task 8: `rewire calibrate`

**Files:**
- Create `packages/cli/src/calibrate.ts`.
- Create `packages/session/src/calibration.ts` (probe generation, scoring and cache).
- Tests: `packages/session/test/calibration.test.ts` and `packages/cli/test/calibrate.test.ts`.

**Interfaces:**
- **Command:** `rewire calibrate <model> [--max <tokens>] [--yes] [--models <file>]`.
- **Probes:**
  - Deterministic seeded filler: varied synthetic prose and code-like text, so nothing repeats verbatim.
  - 6 key→value facts planted at depths 10/30/50/70/90%, plus one 2-hop pair (A→B, B→value).
  - The question asks for 4 values and the 2-hop answer as JSON.
  - Score = correct / 5.
- **Lengths:** 8K, 16K, 32K, 64K, 128K, … up to `min(window·0.95, --max)`, stopping after two consecutive lengths score below 0.8.
- **Result:** `effective = the largest length scoring ≥ 0.8 with all shorter lengths ≥ 0.8`.
- **Cache:** `$XDG_CACHE_HOME/rewire/calibration.json` (absolute XDG only), file mode 0600, keyed by `provider:model@digest`. Each length's score is stored as it completes, so a run is resumable and a changed digest means a re-run.
- **Output:** progress per length (`32K ✓ 5/5 · 2m14s`), then the result and where it is used.
- **Paid providers:** without `--yes`, print the estimated input tokens and exit 1 with code `calibration_failed`.
- The trigger (Task 2) reads the cache.
- [ ] Tests: probe determinism and planting, scoring, the stop rule, cache resume and digest invalidation, the paid gate, and Review focus 5 (faux provider with scripted answers by length).
- [ ] Commit: `feat(cli): rewire calibrate measures a model's effective context`.

### Task 9: docs, bundle and full verification

- [ ] **README:** a "Context and compaction" section covering the trigger formula, latency, `calibrate`, `/compact`, `/context`, the status line, the `models.toml` keys, and the new error codes.
- [ ] **DESIGN-DECISIONS #34**, including its accepted residuals: judgement in `inferred` items can be wrong; the formula's constants are judgement; calibration is slow on local models.
- [ ] **CLAUDE.md:** add a line on compaction and calibrate.
- [ ] **Bundle and smoke:** the npm bundle builds, the smoke test passes, and `rewire calibrate --help` works from the bundle.
- [ ] **Full suite:** `pnpm -r build && pnpm -r --workspace-concurrency=1 test && pnpm biome check .`
- [ ] Commit: `docs: chat context compaction and calibration`.
