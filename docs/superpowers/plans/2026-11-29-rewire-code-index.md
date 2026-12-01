# Code Index Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Models navigate a repo by structure instead of reading whole files: a built-in, always-fresh code index (repo map, file outlines, symbol spans, callers/callees, ranked search) plus an outline-first `read` for large files, so a task that read three 64 KB files (~50K tokens) needs a few thousand.

**Architecture:** A new `@rewire/index` package (depends on `core`) parses files with Tree-sitter (WASM, no native build), extracts definitions, references, imports and doc comments per language, stores per-file records keyed by content hash under `.rewire/index/`, refreshes changed files before each query, and answers queries. `@rewire/tools` exposes five read-only tools and changes `read` for large files. Session and pipeline give them to every agent stage that already has `read`.

**Tech Stack:** TypeScript, `web-tree-sitter` + per-language grammar `.wasm` files (pinned versions, sha256-checked like the sandbox binary), vitest.

**Spec:** user decisions 2026-11-29: build our own, built in (no LLM, no telemetry, always fresh); Tree-sitter, many languages; structure only (no model-written summaries, later add-on); large-file `read` returns the outline first. Motivation (RCA, DD #39): a Trivio chat turn read three ~64 KB files whole and grew to 107K tokens; at ~90 tok/s local prompt reading that exceeded the reply timeout.

## Global Constraints

- **Languages (v1):** TypeScript, TSX, JavaScript (incl. JSX), Python, Go, Rust, Java. Unknown extensions: no outline (read behaves as today), still listed in the map.
- **Grammars:** pinned exact versions; `.wasm` files shipped in the npm bundle and verified by sha256 at load (refuse a mismatch with an existing error code, like the sandbox binary pin). No network at runtime.
- **What gets indexed:** `git ls-files --cached --others --exclude-standard` (respects .gitignore), minus everything the sandbox `chat`/`implementer` profile denies reading (the policy's `credentialDenyGlobs` and repo `.env` rules — reuse the same functions, never a copy), minus files over 1 MB and binary files. A file the agent cannot `read` is never in the index, its outline, symbols or search results.
- **Freshness:** before every query, files whose (mtime, size) changed since their record are re-hashed and re-parsed if the hash changed; deleted files are dropped. First query builds the index (bounded: stop and answer from what is indexed after 20 s, say so, continue in the background). Records are keyed by content hash, so an unchanged file never re-parses.
- **Storage:** `.rewire/index/` in the repo (already untracked); a version field — a format change rebuilds. Never read by any other repo's process.
- **Tools (read-only, same stages as `read`: chat, spec, test-writer, implementer; never reviewers or verifiers):**
  - `code_map` — token-budgeted (default 1,500 tokens) repo orientation: directories with file counts and languages, the most-referenced files and symbols (hubs), entry points (package `main`/`bin`, `index.*`).
  - `outline(path)` — every definition (kind, name, signature line, start–end lines), nested, with doc-comment first lines; ≤ 400 entries, says when cut.
  - `symbol(name, path?)` — the definition's exact span text (capped 200 lines; beyond that the outline of the span plus "read lines a–b"); several matches listed with path:line, best first (same file > imported > by reference count).
  - `references(name, path?, direction: "callers" | "callees")` — call/reference sites grouped by enclosing symbol with path:line, ≤ 50, name-matched (state that it is name-based; prefer same-name definitions reachable through the file's imports when ambiguous).
  - `code_search(query)` — ranked over symbol names (exact > prefix > fuzzy), file paths, doc comments; falls back to ripgrep in the sandbox for text, with hits grouped by enclosing symbol. ≤ 30 results.
- **Outline-first `read`:** a `read` without `offset`/`limit` of a file over 300 lines with a known language returns: a one-line notice, the outline, and the first 60 lines, ending with how to get the rest (`read` with offset/limit, or `symbol`). Explicit `offset`/`limit` always reads exactly that. Files ≤ 300 lines and unknown languages read as today.
- **Output safety:** names, signatures and doc comments come from repo files: same handling as `read` output today (redact, control-stripping); every tool result is capped well under the loop's 64 KiB and the in-turn clearing (DD #39) applies to them like any tool result. Tools give safe `summary(args)` labels (the AgentTool hook) — path/name only.
- **Measurement:** each index tool result carries how many tokens a full read of the files it answered from would have cost; the chat sums "≈N tokens saved" per turn into an event the TUI can show and `/context` lists. No guessing: estimate with the session's TokenEstimator.
- **Pipeline:** prompts mention the tools only where they are present; a run with no index-capable files behaves exactly as before (tools listed but `outline` says "no outline for this language"). Gates/reviewers unchanged.
- **Error codes:** tool failures are tool results; grammar integrity failure reuses the sandbox pin's code or a policy/config code — add a code only if proven necessary (README table + DD).
- Commit attribution line: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A file the sandbox denies (`.env`, `~/.ssh/*`, credential globs) never appears in the map, outline, symbol, references or search results.
2. An edit made by the implementer is visible to the very next query (freshness), including a new file and a deleted file.
3. A hostile file (escape sequences in names/comments, a 1 MB minified line, deeply nested code, a parse error) yields a bounded, sanitized result in bounded time.
4. Outline-first `read` never hides content the model asked for explicitly, and small files are unchanged.
5. Big repo: indexing rewire itself (~600 files) completes within the 20 s first-query bound on this Mac, and a warm query answers in < 200 ms.

---

### Task 1: `@rewire/index` — parsing, records, freshness

**Files:** Create `packages/index/` (package.json, tsconfig, src/{index,languages,parse,queries/*.scm,store,refresh,files}.ts, grammars/ with pinned `.wasm` + `SHA256SUMS`, test/ with fixtures per language). Add to the workspace and CLAUDE.md order (after `core`/`policy`).

**Interfaces — Produces:** `openIndex(repo, o: { policy, estimator? }): CodeIndex`; `CodeIndex.refresh(signal?): Promise<{ indexed, changed, removed, partial }>`; `CodeIndex.file(path): FileRecord | undefined` where `FileRecord = { path, lang, hash, lines, defs: Def[], refs: Ref[], imports: Import[] }`, `Def = { kind, name, signature, start, end, doc?, parent? }`, `Ref = { name, line, enclosing? }`.

- [x] Tests first: per-language fixtures produce the expected defs (functions, classes, methods, interfaces/types, structs/enums/traits, nested), refs (calls) and imports; deny rules exclude `.env` and credential globs (reusing policy/sandbox functions); .gitignore respected; 1 MB / binary skipped; freshness (edit, add, delete, rename) picked up on the next refresh; unchanged files not re-parsed (count parses); grammar sha256 mismatch refused; parse errors yield partial records, never throw; a pathological input finishes in bounded time.
- [x] Implement; `pnpm -F @rewire/index build && pnpm -F @rewire/index test`.
- [x] Commit `feat(index): Tree-sitter code index with freshness and deny rules`.

### Task 2: Queries — map, outline, symbol, references, search

**Files:** `packages/index/src/{map,outline,symbol,references,search,rank}.ts`, tests.

- [x] Tests first: `code_map` stays within its token budget and lists hubs/entry points on a fixture repo and on rewire itself; `outline` nesting/caps; `symbol` exact span text, multiple matches ranked (same file > imported > reference count), long spans capped with "read lines a–b"; `references` callers/callees grouped by enclosing symbol, import-aware disambiguation for same-named functions, ≤ 50; `code_search` ranking (exact > prefix > fuzzy; paths; doc comments) and ripgrep fallback grouping; performance: full index of this repo < 20 s, warm query < 200 ms (assert loosely in CI with `PERF_BUDGET_MS = process.env.CI ? 10× : 1×`, the existing pattern).
- [x] Implement; build + test.
- [x] Commit `feat(index): repo map, outlines, symbol spans, references and ranked search`.

### Task 3: Tools, outline-first read, stage wiring

**Files:** `packages/tools/src/{code.ts,read.ts}`, `packages/session/src/chat.ts` + `prompts/chat.md`, `packages/pipeline/src/stages/{spec,test-writer,implementer}.ts` and prompts, tokens-saved event in `core` events.

- [x] Tests first: the five tools exist for chat, spec, test-writer and implementer and never for reviewers/verifiers; outline-first `read` (>300 lines, known language) vs explicit offset/limit vs small file vs unknown language; tool results capped and redacted; safe `summary` labels; tokens-saved computed; an implementer edit is visible to the next `outline`/`symbol` in the same run; faux e2e: a chat turn answers a question about a large fixture file via `outline` + `symbol` without a full `read`, and its context stays small.
- [x] Implement; `pnpm -r build && pnpm -F @rewire/tools test && pnpm -F @rewire/session test && pnpm -F @rewire/pipeline test`.
- [x] Commit `feat(tools,session,pipeline): code navigation tools and outline-first read`.

### Task 4: TUI, CLI, bundle, docs

**Files:** `packages/tui/src/transcript.tsx` (tool lines `● Outline(path)`, `● Symbol(name)`, `● References(name)`, `● Search("q")`, `● Map`, with `⎿` previews and "≈N tokens saved"), `/context` line, `packages/cli` (`rewire index [--rebuild]` shows files/languages/time; doctor `index` line: languages available, grammar check, index size/age), `scripts/npm/build.mjs` (ship grammars; smoke verifies an outline from the bundle), README ("Code navigation" section: tools, outline-first read, what's indexed and what never is, freshness, limits), DESIGN-DECISIONS (next free number: why structure-only, why Tree-sitter, deny-rule reuse, residuals: name-based references can be ambiguous; languages beyond v1 read as before), CLAUDE.md.

- [x] Tests first: TUI lines sanitized and rendered once; `rewire index` and doctor output; bundle smoke outlines a TS file.
- [x] Full suite `pnpm -r build && pnpm -r --workspace-concurrency=1 test && pnpm biome check .`; npm sequence + `node scripts/npm/smoke.mjs --faux-run`; report bundle size.
- [x] Commits `feat(tui,cli): code navigation lines, rewire index, doctor` and `docs: code index`.

### Task 5: Compaction — sane trigger, memory that survives, visible failures

**Motivation (RCA from the user's Trivio session `20261128-154556`, Ollama server-1.log):** compaction ran 7 times in ~200 messages at 10–24K tokens on a 32K window. `compactionLimit` takes the smallest candidate; the latency candidate (`tokensPerSec × latency_budget_s`, default 60 s) is 5–15K at 90–250 tok/s, so it wins over the 27K formula (it assumes the whole prompt is re-read every turn, which the prefix cache now prevents). The same low limit makes DD #39's in-turn clearing cut from 24K to 6K. After compaction the model sees only the record and the user's recent messages: every assistant reply (findings, recommendations, the options it offered) is dropped, so the user's answer `a` lost its question; the local compactor left that open question unresolved. Compaction failures are shown live only, so their cause is not on disk.

**Files:** `packages/session/src/{trigger,chat,compactor,record}.ts`, `prompts/compact.md`, `packages/pipeline/src/routing.ts` (default), `packages/tui` (`/context` line), tests, README "Context and compaction", DD #34/#39 amendments.

- [x] Reproduce first: run the compactor (+ verifier) on a COPY of `/Users/Apple/projects/Trivio/.rewire/sessions/20261128-154556-389473.jsonl` with the real local models (qwen chat/compactor, inkling verifier) via a script — never write into Trivio — and record the outcome and any failure code/message. Fix the real failure cause with a test.
- [x] Trigger: the latency candidate is floored at half the formula (or calibrated) value, and `[compaction] latency_budget_s` defaults to 300. Tests with the measured rates 90/150/250 tok/s on a 32K and a 131K window.
- [x] Memory: the retained block keeps the most recent conversation verbatim as real messages in order — user messages and the text of assistant replies (tool calls and tool results dropped from those retained assistant messages, so pairing stays valid) — within the recent budget (`recent_user_tokens`, still ≤ 25% of the limit), always including the latest assistant reply (head/tail cut if alone over budget). Assistant text remains model-written (never user authority); test that it can't create `user` items.
- [x] Compactor prompt: record the assistant's findings, recommendations and the options it offered (inferred, notFromUser rules unchanged); when a user message answers an open question (incl. very short answers like `a`, `yes`, `2`), resolve it into a `decision` with that user message as evidence (the whole-message rule already allows short quotes). Test with a faux compactor run and a prompt snapshot.
- [x] Failures: each failed or skipped compaction appends a `compaction_failed` line to the session (code, short reason, sizes, no message text); `/context` shows the last one; resume ignores it for context.
- [x] Evidence from the user's TUI (2026-11-29): `compaction skipped: compaction_rejected — kept full context`, then `automatic compaction paused: compaction cannot bring the context (72803 tokens) under 16426 tokens in this window`, then `ollama_timeout: not sent: estimated 74010 tokens at the measured 93 tokens/s ≈ 800s …`. The context had grown past twice the model's loaded 32K window (OLLAMA_CONTEXT_LENGTH=32768), so Ollama was truncating prompts from the front — dropping the system prompt and record — which is a second cause of "it forgot". Reproduce the `compaction_rejected` (which rule or verifier verdict) on a copy of the newest Trivio session and fix its cause.
- [x] Never exceed the loaded window: before sending, if the estimate exceeds the model's loaded window (refreshed from Ollama), clear old tool outputs from earlier turns as well as the current one (deterministic stubs, stored messages untouched, no model call), oldest first, down to the in-turn low-water mark; only if still over, refuse with a clear error. The prompt the model receives must never be truncated by the server.
- [x] A stuck session must recover without the user: when compaction is rejected, over budget or stuck, fall back to that deterministic clearing of earlier turns' tool outputs (record unchanged, so no verifier needed); `stuck` only after that too fails; `/context` explains which step is in effect.
- [x] Recap (user's diagnosis 2026-11-29: the record had no narrative — goal, a preserve item, a preference, two notes and an open question after ~150 messages of research): add a `recap` to the record — one model-written prose summary, ≤ 400 words, rewritten at every compaction (work done, findings, options offered and the recommendation, current state, next step). It is always `inferred`/notFromUser, never creates or changes `user` items, needs no per-sentence evidence, is redacted and fenced like the rest of the record, and renders after the checked items under "Recap (model-written)". The compactor prompt asks for it and for real use of `next_step` and `decision` items. Tests: recap present after a faux compaction; a recap claiming a user instruction cannot become a `user` item; render budget cuts the recap before any `user` item.
- [x] Commit `fix(session): compaction triggers at the real limit, keeps the recent conversation and records decisions`.
