# rewire TUI polish: implementation plan

> For agentic workers: run this plan task by task, using subagent-driven development, with a review after each task. Steps use `- [ ]` checkboxes.

**Goal:** make the `rewire` TUI look and feel like Claude Code or Codex. That means four things:
- replies stream in, with a working spinner, and Esc interrupts them;
- markdown and code blocks render with highlighting;
- tool calls show result previews, and diffs are coloured;
- the window has a welcome header, a bordered input with a `/` command menu and an `@` file picker, and a status line.

**Architecture:**
- **Streaming.** Providers gain an optional `onDelta` callback. When it is unset, every request and response is byte-identical to today, so `rewire run`, `--headless` and the pipeline stages do not change. The loop passes it through, and `ChatSession` turns it into `assistant_delta` events.
- **Tool previews.** These come from the loop's existing `afterToolCall` hook.
- **Rendering.** Everything else is in `@rewire/tui`. All text still goes through the single sanitize + redact boundary (`<Safe>` and `sanitizeTerminal`), and the markdown renderer runs only on text that has already been sanitized.

**Tech:** Ink 8 and React 19.3 (as now). `marked` provides the markdown lexer, used for tokens only and never its HTML or ANSI output. `highlight.js` core with a small language set produces highlight tokens, which are mapped to Ink colours. Exact versions must be at least 2 weeks old (`minimumReleaseAge`). Everything stays bundled, and the bundle may grow by less than 1.5 MB.

**Spec:** the user asked for Claude Code / Codex parity and chose all four feature groups (streaming and spinner; markdown and highlighting; rich tool calls and diffs; header, input box and status line). It is recorded as DESIGN-DECISIONS #33 in Task 8. Decisions #29 to #32 still apply.

## Global constraints

- **Nothing else changes.** Without `onDelta`, providers send the same request as today: no `stream: true`, and the same parsing. The pipeline, `rewire run`, `--headless`, the exit codes and the reports stay unchanged. The existing snapshot tests must stay green.
- **Terminal safety.** Streamed text is sanitized and redacted on every render of the accumulated buffer, never per delta. That way a secret or an escape sequence split across deltas is still caught. Markdown parsing and highlighting run only on text that is already sanitized. Their output is Ink `<Text>` segments with colour props, never raw ANSI.
- **Streaming errors.** A streaming request that fails mid-stream maps to the same error codes as today: `ollama_timeout`, `ollama_request_dropped`, provider errors, and `aborted` on abort. `REWIRE_OLLAMA_TIMEOUT_S` keeps its meaning as the whole-call wall clock.
- **Keys:**
  - Esc interrupts the in-flight chat turn and keeps whatever text has already streamed, marked "(interrupted)".
  - Esc does not abort a gated run; Ctrl-C still does that, as today. Esc still cancels the checkpoint revise box, and it closes the `/` menu and the `@` picker.
- **Width.** Every new line respects `useColumns()` and the 40-column floor. A resize never throws (Review Focus #4 of the previous plan still holds).
- **The `@` picker.** It lists repo files with `git ls-files` (host side, capped at 5000 paths, never following symlinks outside the repo). It only inserts the path text; the chat agent reads the file with its own sandboxed tools.
- **Performance.** Re-render streaming text at most every 50 ms, throttled. The spinner ticks at 100 ms or slower. Highlighting is memoized per finished code block.

## Review focus

1. A streamed reply containing `\x1b]52;…` split across two deltas, or an `sk-ant-…` key split across deltas, is rendered inert and redacted. Test owned by Task 2.
2. A Markdown code block with a 2,000-character line, at 40 columns, renders without throwing and without overflowing the width. Test owned by Task 3.
3. Esc during a streaming reply stops the provider request: the abort signal fires and the fake's stream ends. The partial text stays in the transcript, the session can send again, and nothing dangling is persisted. Test owned by Task 4.
4. With the pipeline run on the faux provider, the requests are byte-identical with and without this change (the snapshot). Test owned by Task 1.
5. Typing `/` then `ru` then Tab completes to `/run `, and Esc closes the menu without sending anything. `@src/ma` then Tab inserts `@src/math.ts`. Test owned by Task 6.

---

### Task 1: streaming in the providers

**Files:**
- Modify: `packages/providers/src/{types,openai,ollama,anthropic,faux}.ts`.
- Tests go in the existing provider tests.

**Interfaces:**
- `ChatRequest.onDelta?: (text: string) => void`.
- When it is set, the OpenAI and Ollama providers use the chat-completions stream (`stream: true`, `stream_options: {include_usage: true}`). They accumulate text and tool-call deltas into the same `ChatResponse` as before, and call `onDelta` for each text delta. Anthropic uses `messages.stream`. Faux calls `onDelta` once with the full scripted text.
- `ChatResponse` is unchanged.

Steps:
- [ ] Write failing tests:
  - deltas arrive in order, and the final `ChatResponse` equals the non-streamed one, tool calls included (each provider has a mocked transport);
  - an abort mid-stream throws `aborted`;
  - an Ollama timeout mid-stream throws `ollama_timeout`;
  - without `onDelta`, the request body has no `stream` field.
- [ ] Implement, run `pnpm -F @rewire/providers test`, then commit `feat(providers): optional token streaming via onDelta`.

### Task 2: the loop and session emit streaming text and tool previews

**Files:**
- Modify: `packages/loop/src/{types,agent-loop}.ts`, `packages/session/src/chat.ts`.

**Interfaces:**
- `RunAgentOptions.onText?: (delta: string) => void` is passed to `ChatRequest.onDelta`.
- `ChatEvent` gains:
  - `{type:"assistant_delta"; text}`, which carries raw delta text (not yet redacted or sanitized; the TUI handles that on the buffer);
  - `{type:"tool_result"; tool; preview: string[]; more: number; isError}`, from `afterToolCall`. It holds the first 4 lines of the result, each capped at 300 chars and redacted, and `more` counts the lines left out;
  - `{type:"usage"; inputTokens; outputTokens}`, emitted once per model call.
- [ ] Tests:
  - the deltas concatenate to the final text;
  - Review Focus 1, at the session level: the deltas are delivered raw, so assert that the TUI-facing contract is documented, and leave the render test to Task 4;
  - tool_result preview truncation and redaction;
  - usage events are emitted;
  - `history()` and persistence are unchanged: deltas are never persisted.
- [ ] Commit `feat(session): stream assistant text, tool result previews and usage`.

### Task 3: Markdown and code highlighting renderer

**Files:**
- Create `packages/tui/src/markdown.tsx` and `packages/tui/src/highlight.ts`.
- Tests: `test/markdown.test.tsx`.

**Interfaces:**
- `<Markdown text={string} width={number} />` renders a string that has already been sanitized and redacted. It covers headings, bold, italic, inline code, bullet and numbered lists, block quotes, links (text plus a dim URL), fenced code in a dim border box with a language label, horizontal rules and tables (simple aligned columns, truncated to width).
- `highlight(code, lang): Segment[][]` returns lines of `{text, color?}`, using highlight.js core with these languages: ts, js, json, bash, python, go, rust, diff, yaml, markdown. An unknown language renders plain.
- [ ] Tests:
  - each construct renders its text without markdown syntax characters such as `**`;
  - a ts block colours keywords;
  - Review Focus 2 (a long line at 40 columns);
  - unterminated fences and a malformed table don't throw;
  - the output contains no ESC byte except Ink's own SGR codes.
- [ ] Commit `feat(tui): markdown and syntax-highlighted code blocks`.

### Task 4: live turn, with a spinner, Esc and rich tool lines

**Files:**
- Modify: `packages/tui/src/{app,transcript}.tsx`.
- Create `packages/tui/src/{live-turn,spinner}.tsx`.

**What changes:**
- While a chat turn runs, the dynamic area shows the streamed text as `<Markdown>`, throttled to 50 ms. It is sanitized and redacted per render of the whole buffer. Above it are the tool lines for this turn: `● Read(src/x.ts)`, then `  ⎿ ` with up to 4 dim preview lines and `… +N lines`, in red when there is an error.
- The spinner line reads `✻ <verb>… (12s · ↓ 1.2k tokens · esc to interrupt)`. The verb rotates from a fixed list.
- When the turn ends, the entries move to the `<Static>` transcript, and the assistant text is rendered with `<Markdown>`.
- Esc during a turn aborts it. The partial text is kept with a dim "(interrupted)", and the session stays usable.
- [ ] Tests:
  - Review Focus 1, at render level: deltas `"\x1b]5"` then `"2;c;eHg=\x07ok"`, and a split `sk-ant-` key, give no ESC and show `[redacted]`;
  - Review Focus 3;
  - the spinner shows elapsed time;
  - a tool preview renders with `⎿` and `… +N lines`;
  - the 40-column test.
- [ ] Commit `feat(tui): streaming replies, spinner, Esc to interrupt, tool previews`.

### Task 5: header, bordered input and status line

**Files:**
- Modify `packages/tui/src/{app,input,theme}.tsx`.
- Create `packages/tui/src/{header,status-line}.tsx`.

**What changes:**
- **Startup header.** A round-bordered box, printed once through `<Static>`:
  - `✻ Welcome to rewire`;
  - the cwd, with `~` for home;
  - the chat model and the run models (spec, impl, reviewers);
  - the number of active skills and the pending repo skills;
  - one tip line: `/help for commands · /run <task> for a gated change · @ to mention a file`.
- **Input.** A round-bordered input box with the `> ` prompt and the dim placeholder `Ask about the code, or /run a task`. Multi-line input grows the box.
- **Status line** below the input, dim and fitted to width: `<chat model> · <N>k tokens this session · checkpoints: contract,tests · <mode>`, where mode is `chat`, `run: <stage>` or `checkpoint`. On the right it shows `? for shortcuts`. `?` with an empty input shows a key help panel.
- [ ] Tests:
  - the header has the cwd and model;
  - the status line updates mode during a fake run;
  - the 40-column width holds;
  - `?` toggles the help.
- [ ] Commit `feat(tui): welcome header, bordered input and status line`.

### Task 6: `/` command menu and `@` file picker

**Files:**
- Create `packages/tui/src/{command-menu,file-picker}.tsx` and `packages/tui/src/files.ts`.
- Modify `input-state.ts`.

**What changes:**
- **`/` menu.** Typing `/` at the start of the input opens a menu under the input. It lists the commands from `commands.ts` with their descriptions (add a description table), filtered by prefix. ↑/↓ select, Tab or Enter complete, and Esc closes. During a run, only the commands allowed in a run are listed.
- **`@` picker.** `@` followed by text shows up to 8 fuzzy matches from `files.ts listRepoFiles(repo)`, which runs `git ls-files -co --exclude-standard`, is capped at 5000 paths, is cached per session and is refreshed by `/clear`. Tab or Enter inserts the path, and Esc closes.
- [ ] Tests: Review Focus 5, the fuzzy ranking, the cap, and a non-git directory, which gives an empty list with no throw.
- [ ] Commit `feat(tui): slash command menu and @ file picker`.

### Task 7: coloured diffs and checkpoint polish

**Files:**
- Modify `packages/tui/src/checkpoint.tsx`.
- Create `packages/tui/src/diff-view.tsx`.

**What changes:**
- `<DiffView>` renders a unified diff: `+` green, `-` red, `@@` cyan, file headers bold, with line numbers where the hunk header gives them. It is capped to the visible rows, with ↑/↓ or PgUp/PgDn to scroll.
- Use it in the commit checkpoint `[v]iew`. The tests checkpoint view uses `<Markdown>`-style highlighted code (via `highlight`).
- Each checkpoint panel gets a bordered card style that matches the header.
- [ ] Tests: diff colouring, scrolling bounds, the 40-column limit, and sanitize/redact still applied (secret and OSC fixtures).
- [ ] Commit `feat(tui): coloured diffs and checkpoint cards`.

### Task 8: bundle, smoke test, docs

- [ ] Rebuild the npm bundle. Check that the size grows by less than 1.5 MB, that the licences include marked and highlight.js, and that `smoke.mjs` passes.
- [ ] README "Interactive mode": update the sample session to the new look, and add the Esc, `/` menu, `@` picker and `?` shortcuts.
- [ ] Add DESIGN-DECISIONS #33: TUI parity, streaming kept off for the pipeline, the sanitize-the-buffer rule, Esc vs Ctrl-C.
- [ ] Run the full suite (`pnpm -r build && pnpm -r --workspace-concurrency=1 test && pnpm biome check .`).
- [ ] Commit `docs: TUI polish`.
