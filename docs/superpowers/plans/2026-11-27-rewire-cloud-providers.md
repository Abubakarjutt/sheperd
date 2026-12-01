# Cloud and API Providers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** rewire can use Claude on Amazon Bedrock, Google Vertex AI and Microsoft Foundry, GPT on Azure OpenAI, Gemini through the Gemini API, and any OpenAI-compatible endpoint (OpenRouter, Groq, DeepSeek, Mistral, xAI, Together, …), all behind the existing `Provider` interface.

**Architecture:** Claude on clouds reuses `AnthropicProvider` (same param mapping, streaming, errors) with the platform's official Anthropic client injected. Azure OpenAI, Gemini and named endpoints reuse `OpenAIProvider` with an injected `openai` client (`AzureOpenAI`, or `OpenAI` with `baseURL`). New provider names: `bedrock`, `vertex`, `foundry`, `azure`, `gemini`, plus user-named endpoints declared in `models.toml` under `[endpoints.<name>]`.

**Tech Stack:** TypeScript, `@anthropic-ai/sdk` 1.11 (installed), `@anthropic-ai/bedrock-sdk` ^1.1.3, `@anthropic-ai/vertex-sdk` ^1.1.3, `@anthropic-ai/foundry-sdk` ^1.1.1 (all peer `@anthropic-ai/sdk >=1 <2`), `openai` 7.61 (has `AzureOpenAI`), zod, vitest.

**Spec:** docs/DESIGN-DECISIONS.md (add #35 for this feature). User decision (2026-11-27): "Claude on clouds + common APIs" — Claude on Bedrock/Vertex/Foundry, Azure OpenAI for GPT, Gemini API, one generic OpenAI-compatible provider set by base URL in models.toml. Not in scope: non-Claude models on Bedrock/Vertex/Foundry, Claude subscription OAuth (forbidden by Anthropic's terms), Entra ID auth for Foundry.

## Global Constraints

- Pipeline and existing providers unchanged: requests sent by `anthropic`, `openai`, `ollama`, `faux` stay byte-identical (existing tests must pass untouched); streaming stays opt-in via `onDelta` (#33).
- Use each platform's dedicated client class, never the first-party client with a `baseURL` override, for Claude: Bedrock `AnthropicBedrockMantle` from `@anthropic-ai/bedrock-sdk` (`new AnthropicBedrockMantle({ awsRegion })`), Vertex `AnthropicVertex` from `@anthropic-ai/vertex-sdk` (`new AnthropicVertex({ projectId, region })`), Foundry default export `AnthropicFoundry` from `@anthropic-ai/foundry-sdk`. Verify constructor option names against the installed package's `.d.ts`; never guess.
- Model ids: Bedrock takes the `anthropic.` prefix (`bedrock:anthropic.claude-opus-5-5`); Vertex bare ids (`vertex:claude-opus-5-5`, dated snapshots use `@`); Foundry the deployment name; Azure the deployment name; Gemini the Gemini model id (`gemini:gemini-2.5-pro`).
- Auth comes only from env or the platform's standard credential chain; rewire never reads, copies, logs or stores credential files or token values, and never prints a key in an error (redact via `@rewire/core`).
  - bedrock: AWS default chain; region from `[providers.bedrock] region`, else `AWS_REGION`, else `AWS_DEFAULT_REGION`; none → `provider_auth_missing`.
  - vertex: GCP ADC; project from `[providers.vertex] project`, else `ANTHROPIC_VERTEX_PROJECT_ID`, else `GOOGLE_CLOUD_PROJECT`; region from `[providers.vertex] region`, else `CLOUD_ML_REGION`, else `"global"`; no project → `provider_auth_missing`.
  - foundry: `ANTHROPIC_FOUNDRY_API_KEY` (required) and resource from `[providers.foundry] resource` or `ANTHROPIC_FOUNDRY_RESOURCE`, or a base URL from `[providers.foundry] base_url` / `ANTHROPIC_FOUNDRY_BASE_URL`.
  - azure: `AZURE_OPENAI_API_KEY` and endpoint from `[providers.azure] endpoint` or `AZURE_OPENAI_ENDPOINT`; API version from `[providers.azure] api_version` or `OPENAI_API_VERSION`, else the `openai` SDK default.
  - gemini: `GEMINI_API_KEY` (or `GOOGLE_API_KEY`), base URL `https://generativelanguage.googleapis.com/v1beta/openai/`.
  - endpoints: `[endpoints.<name>] base_url` (https required except loopback http), `api_key_env` (name of the env var holding the key; optional for loopback), optional `family`, optional `context_window` (int ≥ 4096), optional `max_tokens_field` (`max_completion_tokens` | `max_tokens`, default `max_tokens`).
- Endpoint names: `^[a-z][a-z0-9-]{0,31}$`, must not collide with a built-in provider name; unknown keys in any new table are `models_file_invalid` (same as today).
- Model families (cross-family review is security-relevant): bedrock/vertex/foundry → `claude` (a model id without `claude` → `model_ref_invalid`: only Claude is supported there); azure → `gpt`; gemini → `gemini`; endpoint → its `family` if set, else derived from the model id's last path segment with the Ollama rules plus: contains `claude` → `claude`, starts `gpt-`/`o1`/`o3`/`o4`/`gpt-oss` → `gpt`, contains `gemini`/`gemma` → `gemini`/`gemma`. A family is never derived from the endpoint name.
- Paid providers for `rewire calibrate --yes`: everything except `ollama`, `faux`, and an endpoint whose `base_url` is loopback.
- Context windows: Claude on clouds uses the `anthropic` table; azure the `openai` table; gemini a new table (`gemini-2.5` and later 1_048_576, `gemini-` 1_048_576 default, else DEFAULT); endpoints their `context_window`, else the table matching the derived family, else DEFAULT (provisional).
- Error codes are API: reuse `provider_auth_missing`, `provider_unknown`, `model_ref_invalid`, `models_file_invalid`; add none unless a task proves it needs one (then README table + DD).
- Auto-detection (`discoverModels`) adds only `GEMINI_API_KEY` → `gemini:<REWIRE_GEMINI_MODEL or gemini-2.5-pro>`; clouds, Azure and endpoints need `models.toml` (their credentials are ambiguous).
- Cloud SDKs are imported lazily (dynamic `import()` inside the factory) so `rewire` startup does not load AWS/Google auth libraries unless used; the npm bundle must still include them (check `scripts/npm/build.mjs` bundling) and the bundle-size change is reported.
- Commit attribution line: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A Bedrock/Vertex/Foundry request must reach the right URL with platform auth (SigV4 / Bearer from ADC / Foundry key header) and the same body `toAnthropicParams` builds — tested with an injected `fetch` asserting URL, method, auth header presence (never value) and body.
2. Family spoofing: an endpoint model `anthropic/claude-opus-5-5` on OpenRouter is `claude`, so it cannot be the cross-family reviewer of a `bedrock:` Claude implementer; an endpoint `family = "x"` override is honoured but logged in doctor.
3. A missing region/project/key gives `provider_auth_missing` naming the env var or toml key to set, at provider creation — not an SDK stack trace mid-run.
4. Secrets: an SDK error that echoes a key or signed URL is redacted before it reaches events, the TUI or stderr.
5. `rewire doctor` lists each configured cloud provider with what it resolved (region, project, endpoint host) and never prints a credential.

---

### Task 1: Provider names, endpoint refs and families

**Files:** Modify `packages/providers/src/types.ts`, `family.ts`, `registry.ts`; `packages/pipeline/src/routing.ts` (models.toml schema: `[providers.*]`, `[endpoints.*]`); tests in `packages/providers/test/family.test.ts`, `packages/pipeline/test/routing.test.ts`.

**Interfaces — Produces:**
- `PROVIDER_NAMES` gains `"bedrock" | "vertex" | "foundry" | "azure" | "gemini"`.
- `type EndpointConfig = { baseUrl: string; apiKeyEnv?: string; family?: string; contextWindow?: number; maxTokensField?: "max_completion_tokens" | "max_tokens" }`.
- `type ProviderSettings = { bedrock?: { region?: string }; vertex?: { project?: string; region?: string }; foundry?: { resource?: string; baseUrl?: string }; azure?: { endpoint?: string; apiVersion?: string } }`.
- `registerEndpoints(endpoints: Record<string, EndpointConfig>): () => void` — makes `<name>:<model>` parse and resolve; returns an undo (tests).
- `ModelRef.provider` is `ProviderName | string` validated by `parseModelRef` against built-ins plus registered endpoints.
- `modelFamily(ref)` implements the family rules above.
- `loadModelsFile` returns `providers?: ProviderSettings` and `endpoints?: Record<string, EndpointConfig>` and registers the endpoints.

- [ ] Tests first: family table (each rule above, including `openrouter:anthropic/claude-opus-5-5` → `claude`, `bedrock:anthropic.llama3` → `model_ref_invalid`, endpoint `family` override); models.toml parsing (valid tables; unknown key, bad name, name colliding with `openai`, http non-loopback `base_url`, `context_window` < 4096 → `models_file_invalid`); `parseModelRef("groq:llama-3.3-70b")` fails before registration and parses after.
- [ ] Implement; run `pnpm -F @rewire/providers build && pnpm -F @rewire/providers test && pnpm -F @rewire/pipeline build && pnpm -F @rewire/pipeline test`.
- [ ] Commit `feat(providers): cloud provider names, OpenAI-compatible endpoints and their model families`.

### Task 2: Claude on Bedrock, Vertex and Foundry

**Files:** Modify `packages/providers/src/anthropic.ts` (constructor accepts an injected client; keep `new AnthropicProvider(apiKey)` working), `registry.ts`, `window.ts`, `package.json`; create `packages/providers/src/claude-cloud.ts`; tests `packages/providers/test/claude-cloud.test.ts`.

**Interfaces — Consumes:** Task 1 names and `ProviderSettings`. **Produces:** `createClaudeCloudClient(provider: "bedrock" | "vertex" | "foundry", settings: ProviderSettings, env, fetchFn?)`; factories registered for the three names (lazy `import()`); `contextWindow` handles them via the anthropic table after stripping the `anthropic.` prefix / `@` snapshot suffix.

- [ ] Tests first, with an injected `fetch` (the SDK clients accept `fetch`): each platform sends one non-streamed and one streamed (`onDelta`) chat request; assert the URL (Bedrock Mantle host for the region; Vertex `…/projects/<p>/locations/<r>/publishers/anthropic/models/<m>:rawPredict` / `:streamRawPredict` or what the installed SDK uses — read its source), auth header present (SigV4 `authorization` for Bedrock with fake AWS env creds; for Vertex inject a fake auth client/`GoogleAuth` so no real ADC is read; Foundry key header), and the body equals `toAnthropicParams(req)` minus fields the platform moves (e.g. `model` into the URL on Vertex). Missing region/project/key → `provider_auth_missing` with the env var/toml key in the hint. An SDK error containing a fake key is redacted in the thrown `RewireError`.
- [ ] Add deps with `pnpm -F @rewire/providers add @anthropic-ai/bedrock-sdk@^1.1.3 @anthropic-ai/vertex-sdk@^1.1.3 @anthropic-ai/foundry-sdk@^1.1.1`.
- [ ] Implement; build and test providers.
- [ ] Commit `feat(providers): Claude on Amazon Bedrock, Google Vertex AI and Microsoft Foundry`.

### Task 3: Azure OpenAI, Gemini and OpenAI-compatible endpoints

**Files:** Modify `packages/providers/src/openai.ts` (inject a client and `OpenAIParamOptions`; existing `new OpenAIProvider(apiKey)` unchanged), `registry.ts`, `window.ts`; create `packages/providers/src/openai-compatible.ts`; tests `packages/providers/test/openai-compatible.test.ts`.

**Interfaces — Consumes:** Task 1. **Produces:** factories for `azure`, `gemini` and each registered endpoint; Gemini window table; endpoint windows per Global Constraints.

- [ ] Tests first with injected `fetch`: Azure hits `<endpoint>/openai/deployments/<deployment>/chat/completions?api-version=…` with an `api-key` header; Gemini hits the OpenAI-compat base with Bearer auth; an endpoint hits `<base_url>/chat/completions` with Bearer from `api_key_env`, uses its `max_tokens_field`; a loopback endpoint without `api_key_env` sends no auth header; tool calls round-trip; streaming with `onDelta` works; missing key → `provider_auth_missing` naming the env var.
- [ ] Implement; build and test providers.
- [ ] Commit `feat(providers): Azure OpenAI, Gemini and OpenAI-compatible endpoints`.

### Task 4: CLI wiring — discovery, doctor, calibrate, chat

**Files:** Modify `packages/cli/src/models.ts`, `doctor.ts`, `calibrate.ts`, and wherever `createProvider` is called with settings (grep); tests in `packages/cli/test/`.

- [ ] Tests first: `discoverModels` adds `gemini:` when `GEMINI_API_KEY` is set (model from `REWIRE_GEMINI_MODEL`); doctor prints one line per configured cloud provider/endpoint with region/project/endpoint host and the env var names it found, never a value (assert a fake key string is absent from output); calibrate's paid gate covers the new providers and exempts loopback endpoints; the `no_models_available` hint mentions `GEMINI_API_KEY` and `--models` for clouds; `rewire chat`/`run` with a models.toml that uses an endpoint resolves the provider (faux-free unit test with an injected fetch or a registered fake factory).
- [ ] Implement; `pnpm -r build && pnpm -F @rewire/cli test`.
- [ ] Commit `feat(cli): cloud providers in discovery, doctor and calibrate`.

### Task 5: Docs, bundle and full verification

**Files:** `README.md` (a "Providers" section: one example `models.toml` per provider, the env vars, the family rules, the paid gate, the not-supported list incl. subscription login), `docs/DESIGN-DECISIONS.md` #35 (why platform clients, why families never come from endpoint names, lazy imports, residuals), `CLAUDE.md` providers line, `scripts/npm/smoke.mjs` if a check fits.

- [ ] Run the CI npm sequence (`node scripts/npm/build.mjs sandbox|platform|sheperd|pack`, `node scripts/npm/smoke.mjs --faux-run`) and report the sheperd tarball size change against main.
- [ ] Full suite: `pnpm -r build && pnpm -r --workspace-concurrency=1 test && pnpm biome check .`.
- [ ] Commit `docs: cloud and API providers`.
