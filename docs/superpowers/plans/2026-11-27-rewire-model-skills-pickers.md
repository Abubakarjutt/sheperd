# Interactive /model and /skills Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/model` (alias `/models`) opens an arrow-key picker that sets any role's model for this session, and `/skills` opens an arrow-key list of skills with a detail view and the repo-skill trust review.

**Architecture:** A `RoutingControl` in `packages/cli` owns the session's role overrides on top of the models file's `[roles]`, re-resolves routing with `resolveRouting`, validates it, and pre-creates providers before applying. The TUI gets it as a dep (`routingControl`) and renders two pickers built on one shared list component. Changing the chat model (`spec`) swaps the ChatSession by resuming the same stored session on the new model; runs read the routing current at their start.

**Tech Stack:** TypeScript, Ink 8, React, vitest, ink-testing-library.

**Spec:** user decision 2026-11-27: "/model — Any role: a two-step picker: choose a role (chat/author, implementer, reviewer, verifier), then its model. Overrides routing for this session; cross-family rules still apply and a same-family reviewer is refused." `/skills`: controller ruling — a browsable list with details and the existing trust review; no enable/disable (no such feature exists).

## Global Constraints

- Roles are exactly `spec` (shown as "chat & spec"), `test-writer`, `implementer`, `reviewer`, `verifier` (the `Role` type in `packages/pipeline/src/routing.ts`). Session overrides are not persisted: nothing writes models.toml.
- Effective overrides = models-file `[roles]` overridden by session picks; routing = `resolveRouting(available, effective)`. A "default" pick removes the session override for that role (back to the file's override or automatic routing).
- Refusal rule: an applied routing must not make the reviewer or the verifier the same family as the implementer (`modelFamily`) when `available` holds a model of a different family; such a pick is refused with a message naming both families, and nothing changes. When no other family exists, the pick applies and the note says `same-family`.
- Before applying, `createRoutedProviders(newRouting, providers)` must succeed (a misconfigured provider is refused with its `provider_auth_missing` message; nothing changes). No network I/O at pick time.
- A pick is refused while a gated run is active or a chat turn / compaction is in flight (message says why). The routing in use by a run never changes mid-run.
- Changing `spec`: the current conversation continues on the new model — resume the same session id via the existing session swap path, so messages, record and compaction state carry over; the new model's context window is looked up as at session start.
- All displayed text goes through `sanitize`/`Safe` (model names, skill names, descriptions, paths). Keys: ↑/↓ (and k/j) move, Enter selects, Esc goes back/closes, the list scrolls within the frame (reuse `POPUP_ROWS`/`menuWindow` from `command-menu.tsx`).
- `/model` with arguments is not required; bare `/model` and `/models` open the picker. In a non-interactive context (no `routingControl` dep) `/model` keeps printing the routing text.
- Commit attribution line: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A refused pick leaves routing, providers and the chat session exactly as they were.
2. Switching the chat model mid-conversation keeps the conversation (same session id, messages, record) and the status line shows the new model and its limit.
3. A run started after a pick uses the new routing; a run in progress is never affected, and picks are refused during it.
4. Skill names/descriptions with terminal escapes render sanitized; a long list scrolls; Esc never leaks to the input.
5. Keys typed while a picker is open never reach the chat input.

---

### Task 1: RoutingControl and its wiring

**Files:** Create `packages/cli/src/routing-control.ts`; modify `packages/cli/src/tui.ts` (chatCommand, `chatSessions`, `newRunController`), `packages/tui/src/app.tsx` / `index.ts` deps type; tests `packages/cli/test/routing-control.test.ts`, `packages/cli/test/tui.test.ts`.

**Interfaces — Produces:**
- `type RoutingPick = { ok: true; routing: RoleRouting; note: string } | { ok: false; reason: string }`
- `class RoutingControl { constructor(o: { available: ModelRef[]; fileOverrides: Partial<Record<Role, ModelRef>>; providers: (ref: ModelRef) => Provider }); current(): RoleRouting; available(): readonly ModelRef[]; source(role): "session" | "file" | "auto"; set(role: Role, ref: ModelRef | undefined): RoutingPick; onChange(fn: (r: RoleRouting) => void): () => void }`
- TUI dep `routingControl?: { current(): RoleRouting; available(): readonly ModelRef[]; source(role): ...; set(role, ref): RoutingPick | Promise<RoutingPick> }` — the CLI's `set` wrapper also swaps the chat session when `spec` changed (resolve only after the swap succeeded; on swap failure restore the previous override and return `ok: false`).
- `chatSessions` reads the chat model and routing from the control at each session build; `newRunController` reads `current()` at run start.

- [ ] Tests first: refusal rule (same family reviewer/verifier refused when another family exists; allowed with `same-family` note otherwise; implementer change that would make an explicit reviewer override same-family is refused); default pick clears the session override; provider creation failure refused with routing unchanged; `onChange` fires only on applied picks; chat-model change resumes the same session id on the new model (fake sessions); run controller built after a pick gets the new routing.
- [ ] Implement; `pnpm -r build && pnpm -F @rewire/cli test && pnpm -F @rewire/tui test`.
- [ ] Commit `feat(cli): session routing control for /model`.

### Task 2: /model picker

**Files:** Create `packages/tui/src/list-picker.tsx` (shared scrolling list: items with label, detail, disabled; selected index; window), `packages/tui/src/model-picker.tsx`; modify `packages/tui/src/commands.ts` (`/models` alias, help text "choose the model for each role"), `packages/tui/src/app.tsx`; tests `packages/tui/test/model-picker.test.tsx`, `packages/tui/test/commands.test.ts`.

- [ ] Tests first: `/model` and `/models` open the picker; step 1 lists the five roles with current `provider:model`, family and source (`session`/`models.toml`/`auto`); Enter → step 2 lists `available` with family and a `default` row, current marked; Enter applies and shows the note (or the refusal in red) and closes; Esc in step 2 returns to step 1, Esc in step 1 closes; ↑/↓ and k/j wrap or clamp consistently; refused while a run or turn is in flight; keys never reach the input; without `routingControl` `/model` prints routing text as before; the status line shows the new chat model after a `spec` pick.
- [ ] Implement; `pnpm -F @rewire/tui build && pnpm -F @rewire/tui test`.
- [ ] Commit `feat(tui): interactive /model picker for every role`.

### Task 3: /skills picker and docs

**Files:** Create `packages/tui/src/skills-picker.tsx`; modify `packages/tui/src/app.tsx`, README (commands table + a short "Choosing models" paragraph), `docs/DESIGN-DECISIONS.md` #36 (session routing overrides: why session-only, the refusal rule, chat-model swap via resume), CLAUDE.md tui line; tests `packages/tui/test/skills-picker.test.tsx`.

- [ ] Tests first: `/skills` opens a list of found skills (name, source user/repo, state active / pending trust / not trusted), sorted active first then by name; Enter opens a detail view (description, source, path, files via `listSkillFiles`, sanitized, bounded); a "Review pending repo skills" row appears when `pendingRepo` is non-empty and no run is active, and opens the existing trust prompt; Esc goes back / closes; empty state text when no skills; terminal escapes in names/descriptions are sanitized; keys never reach the input.
- [ ] Implement; full suite `pnpm -r build && pnpm -r --workspace-concurrency=1 test && pnpm biome check .`; npm bundle + `node scripts/npm/smoke.mjs --faux-run`.
- [ ] Commit `feat(tui): interactive /skills list with details and trust review` and `docs: /model and /skills pickers`.
