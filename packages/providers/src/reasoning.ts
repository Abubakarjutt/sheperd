import { normalizeOllamaHost, ollamaCapabilityThinking } from "./ollama.js";
import { builtinProvider, type ModelRef } from "./types.js";

/**
 * How much a model may reason before it answers (`ChatRequest.reasoning`, models.toml
 * `reasoning`). Each provider maps it to its own control:
 * - Ollama: `reasoning_effort` on /v1/chat/completions, `off` as `none`, and only for a model
 *   whose /api/show capabilities include `thinking` (a model without it refuses a think
 *   setting). The installed server's own validation names the accepted values: "minimal",
 *   "low", "medium", "high", "xhigh", "ultra", "max", or "none".
 * - OpenAI and OpenAI-compatible endpoints: `reasoning_effort` (`off` sends nothing: an o-series
 *   model cannot turn reasoning off, and a non-reasoning model refuses the field).
 * - Anthropic (and Claude on the clouds): extended thinking with `ANTHROPIC_THINKING_BUDGET`
 *   tokens on top of `max_tokens`; `off` sends no thinking.
 */
export const REASONING_LEVELS = ["off", "low", "medium", "high"] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

/** Anthropic `thinking.budget_tokens` per level (the API's minimum is 1024). */
export const ANTHROPIC_THINKING_BUDGET: Readonly<Record<Exclude<ReasoningLevel, "off">, number>> = {
  low: 2048,
  medium: 8192,
  high: 16_384,
};

/** Model ids that reason by default (their reasoning counts against the output cap). */
const REASONING_NAME =
  /(^|[/:._-])(o1|o3|o4|gpt-5|deepseek-r1|qwq|magistral|phi-?4-reasoning|gpt-oss)|thinking|reason/i;

/**
 * Whether `ref` reasons before answering by default, so its thinking spends the output cap: for
 * Ollama, /api/show `capabilities` lists `thinking` (cached per server and model; undefined when
 * the server cannot say); for others, an id known for it (o-series, gpt-5, deepseek-r1, qwq...).
 * Claude thinks only when asked (`reasoning`), so it is false.
 */
export async function modelThinks(
  ref: ModelRef,
  opts: { env?: NodeJS.ProcessEnv; baseUrl?: string } = {},
): Promise<boolean | undefined> {
  const provider = builtinProvider(ref.provider);
  if (provider === "faux") return false;
  if (provider === "anthropic" || provider === "bedrock" || provider === "vertex") return false;
  if (provider === "foundry") return false;
  if (provider === "ollama") {
    let base: string;
    try {
      base = opts.baseUrl ?? normalizeOllamaHost((opts.env ?? process.env).OLLAMA_HOST);
    } catch {
      return undefined;
    }
    return ollamaCapabilityThinking(base, ref.model);
  }
  return REASONING_NAME.test(ref.model);
}
