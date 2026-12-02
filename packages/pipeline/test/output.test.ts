import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatRequest, ModelRef } from "@rewire/providers";
import { FauxProvider, text } from "@rewire/providers";
import { describe, expect, test, vi } from "vitest";
import {
  defaultOutputConfig,
  loadModelsFile,
  THINKING_AGENT_MAX_TOKENS,
  THINKING_SINGLE_MAX_TOKENS,
  tuneProvider,
  tuneRequest,
} from "../src/index.js";

const file = (body: string): string => {
  const p = join(mkdtempSync(join(tmpdir(), "rw-models-")), "models.toml");
  writeFileSync(p, body);
  return p;
};

const ollama: ModelRef = { provider: "ollama", model: "qwen3.8:27b-mlx" };
const agentReq: ChatRequest = {
  model: "m",
  system: "s",
  messages: [],
  maxTokens: 8192,
  tools: [{ name: "read", description: "r", inputSchema: { type: "object" } }],
};
const singleReq: ChatRequest = { model: "m", system: "s", messages: [], maxTokens: 768 };

describe("models.toml [output]", () => {
  test("per-role and per-model max_tokens, reasoning and thinking", async () => {
    const m = await loadModelsFile(
      file(
        `available = ["ollama:qwen3.8:27b-mlx"]
[output.implementer]
max_tokens = 24000
reasoning = "low"
[output.verifier]
reasoning = "high"
[output.models."ollama:qwen3.8:27b-mlx"]
max_tokens = 40000
reasoning = "medium"
thinking = true
`,
      ),
    );
    expect(m.output.roles).toEqual({
      implementer: { maxTokens: 24000, reasoning: "low" },
      verifier: { reasoning: "high" },
    });
    expect(m.output.models["ollama:qwen3.8:27b-mlx"]).toEqual({
      maxTokens: 40000,
      reasoning: "medium",
      thinking: true,
    });
  });

  test("absent: empty; bad values, unknown keys and unknown roles are refused", async () => {
    expect((await loadModelsFile(file(`available = ["anthropic:a"]\n`))).output).toEqual(
      defaultOutputConfig(),
    );
    for (const bad of [
      `[output.implementer]\nreasoning = "max"\n`,
      `[output.implementer]\nmax_tokens = 10\n`,
      `[output.implementer]\nthinking = true\n`,
      `[output.planner]\nreasoning = "low"\n`,
      `[output.models."nope:x"]\nreasoning = "low"\n`,
    ]) {
      await expect(
        loadModelsFile(file(`available = ["anthropic:a"]\n${bad}`)),
      ).rejects.toMatchObject({ code: "models_file_invalid" });
    }
  });
});

describe("tuneRequest", () => {
  test("a model that does not reason: the request is unchanged", () => {
    expect(tuneRequest(agentReq, ollama, {}, false)).toBe(agentReq);
    expect(tuneRequest(singleReq, ollama, {}, false)).toBe(singleReq);
  });

  test("an Ollama model that reasons: room to think, low effort for agent turns, medium for single calls", () => {
    expect(tuneRequest(agentReq, ollama, {}, true)).toMatchObject({
      maxTokens: THINKING_AGENT_MAX_TOKENS,
      reasoning: "low",
    });
    expect(tuneRequest(singleReq, ollama, {}, true)).toMatchObject({
      maxTokens: THINKING_SINGLE_MAX_TOKENS,
      reasoning: "medium",
    });
    // A stage asking for more keeps it.
    expect(tuneRequest({ ...singleReq, maxTokens: 50_000 }, ollama, {}, true).maxTokens).toBe(
      50_000,
    );
  });

  test("other providers that reason get room but keep their own reasoning default", () => {
    const o3 = { provider: "openai", model: "o3" };
    const r = tuneRequest(agentReq, o3, {}, true);
    expect(r.maxTokens).toBe(THINKING_AGENT_MAX_TOKENS);
    expect(r).not.toHaveProperty("reasoning");
  });

  test("role settings beat model settings, which beat the defaults", () => {
    const role = { maxTokens: 4096, reasoning: "off" as const };
    const model = { maxTokens: 40_000, reasoning: "high" as const };
    expect(tuneRequest(agentReq, ollama, { role, model }, true)).toMatchObject(role);
    expect(tuneRequest(agentReq, ollama, { model }, true)).toMatchObject(model);
    expect(tuneRequest(agentReq, ollama, { model }, false)).toMatchObject(model);
  });
});

describe("tuneProvider", () => {
  test("asks whether the model thinks once, and sends every call tuned", async () => {
    const faux = new FauxProvider([text("a"), text("b")]);
    const probe = vi.fn(async () => true);
    const p = tuneProvider(faux, ollama, "verifier", defaultOutputConfig(), probe);
    await p.chat(singleReq);
    await p.chat(agentReq);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(faux.requests.map((r) => [r.maxTokens, r.reasoning])).toEqual([
      [THINKING_SINGLE_MAX_TOKENS, "medium"],
      [THINKING_AGENT_MAX_TOKENS, "low"],
    ]);
  });

  test("configured thinking skips the probe; a failing probe counts as not thinking", async () => {
    const config = defaultOutputConfig();
    config.models["ollama:qwen3.8:27b-mlx"] = { thinking: false };
    const probe = vi.fn(async () => true);
    const faux = new FauxProvider([text("a")]);
    await tuneProvider(faux, ollama, "spec", config, probe).chat(singleReq);
    expect(probe).not.toHaveBeenCalled();
    expect(faux.requests[0]?.maxTokens).toBe(768);
    const failing = new FauxProvider([text("a")]);
    await tuneProvider(failing, ollama, "spec", defaultOutputConfig(), async () => {
      throw new Error("down");
    }).chat(singleReq);
    expect(failing.requests[0]).toMatchObject({ maxTokens: 768 });
    expect(failing.requests[0]).not.toHaveProperty("reasoning");
  });

  test("a role's own settings apply only to that role", async () => {
    const config = defaultOutputConfig();
    config.roles.reviewer = { maxTokens: 12_000, reasoning: "high" };
    const faux = new FauxProvider([text("a"), text("b")]);
    const no = async () => false;
    await tuneProvider(faux, ollama, "reviewer", config, no).chat(singleReq);
    await tuneProvider(faux, ollama, "implementer", config, no).chat(singleReq);
    expect(faux.requests[0]).toMatchObject({ maxTokens: 12_000, reasoning: "high" });
    expect(faux.requests[1]).toMatchObject({ maxTokens: 768 });
    expect(faux.requests[1]).not.toHaveProperty("reasoning");
  });
});
