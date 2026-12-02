import { RewireError } from "@rewire/core";
import { azureFamilyOverride, builtinProvider, endpointConfig, type ModelRef } from "./types.js";

/**
 * Ollama names whose leading word is not their lineage (row 96): code, vision and reasoning
 * variants share training with their base family, so they never count as independent of it.
 */
const LINEAGE: Readonly<Record<string, string>> = {
  codellama: "llama",
  llava: "llama",
  qwq: "qwen",
  codeqwen: "qwen",
  codegemma: "gemma",
  // Mistral AI's lines: code, agentic code, reasoning, edge and mixture-of-experts models.
  codestral: "mistral",
  devstral: "mistral",
  magistral: "mistral",
  ministral: "mistral",
  mixtral: "mistral",
};

/**
 * DeepSeek-R1 distills are fine-tunes of another family's weights, so they count as that family:
 * an id naming its base ("DeepSeek-R1-Distill-Llama-70B") gets it. Ollama's `deepseek-r1` tags
 * are distills except the full model (671b): 70b is Llama 3.3; 1.5b, 7b, 14b and 32b are Qwen 2.5,
 * and 8b (latest) is the Qwen3-8B distill since 0528 (Llama 3.1 before). Any other tag counts as
 * Qwen, the base of most distills, so it is never taken as independent of qwen by accident.
 * Undefined when `lower` does not name DeepSeek-R1.
 */
function distillBase(lower: string): string | undefined {
  if (!/deepseek[-_.]?r1/.test(lower)) return undefined;
  if (/distill[-_]?llama/.test(lower)) return "llama";
  if (/distill/.test(lower)) return "qwen";
  const tag = /^deepseek-r1(?::(.+))?$/.exec(lower);
  if (tag === null) return undefined;
  const t = tag[1] ?? "";
  if (/(^|[^0-9.])671b/.test(t)) return "deepseek";
  if (/(^|[^0-9.])70b/.test(t)) return "llama";
  return "qwen";
}

/** The family a model id names under the Ollama rules: last path segment, leading word, lineage. */
function ollamaFamily(model: string): string {
  // Strip registry/namespace prefixes: "hf.co/Qwen/Qwen2.5-Coder-7B-GGUF:Q4_K_M" -> "qwen2.5-...".
  const lower = (model.split("/").pop() ?? model).toLowerCase();
  if (lower.startsWith("gpt-oss")) return "gpt";
  const base = distillBase(lower);
  if (base !== undefined) return base;
  const m = /^[a-z]+/.exec(lower);
  const word = m ? m[0] : lower;
  return LINEAGE[word] ?? word;
}

/** Vendor path segments in hosted ids ("anthropic/claude-opus-5-5") and the family they name. */
const VENDOR: Readonly<Record<string, string>> = {
  anthropic: "claude",
  openai: "gpt",
  google: "gemini",
  "meta-llama": "llama",
  "x-ai": "grok",
  mistralai: "mistral",
  deepseek: "deepseek",
  qwen: "qwen",
};

/** Last segments that name a router or a server-side default, not a model. */
const META_IDS: ReadonlySet<string> = new Set(["auto", "router", "default", ""]);

/** Path segments that name a router serving models of several families. */
const ROUTER_VENDORS: ReadonlySet<string> = new Set(["openrouter"]);

/**
 * The family of a model behind an OpenAI-compatible endpoint, from the model id alone (never the
 * endpoint name, which the user picks): hosted ids name other vendors' models, often behind a
 * vendor path ("anthropic/claude-opus-5-5" on OpenRouter is Claude). Independence is never
 * inferred from an id that names no model: a router or meta id needs an explicit `family`.
 */
function endpointFamily(ref: ModelRef): string {
  const segs = ref.model
    .toLowerCase()
    .split("/")
    .map((s) => s.trim());
  const last = segs[segs.length - 1] ?? "";
  // A distill named after its base, even behind a "deepseek/" vendor segment.
  if (/distill/.test(last)) {
    const base = distillBase(last);
    if (base !== undefined) return base;
  }
  // Meta ids and vendor segments match without a ":suffix" ("auto:floor", "openai:beta").
  const bare = (s: string) => s.replace(/:.*$/, "").trim();
  const path = segs.slice(0, -1).map(bare);
  if (META_IDS.has(bare(last)) || path.some((s) => ROUTER_VENDORS.has(s))) {
    throw new RewireError(
      "model_ref_invalid",
      `cannot tell the model family of "${ref.provider}:${ref.model}": it names a router or default, not a model`,
      `set [endpoints.${ref.provider}] family = "<family>" in models.toml`,
    );
  }
  // The vendor segment right before the model, else the first segment of a longer path.
  for (const seg of [path[path.length - 1], path[0]]) {
    const family = seg !== undefined ? VENDOR[seg] : undefined;
    if (family === "gemini" && last.includes("gemma")) return "gemma";
    if (family !== undefined) return family;
  }
  if (last.includes("claude")) return "claude";
  if (/^(gpt-|o1|o3|o4|chatgpt|codex)/.test(last)) return "gpt";
  if (last.includes("gemini")) return "gemini";
  if (last.includes("gemma")) return "gemma";
  return ollamaFamily(ref.model);
}

/**
 * Words that name another vendor's model in an Azure deployment name, and their family (the
 * Ollama family of the same weights). Matched at the start of a word, so "dolphin" is not "phi".
 */
const AZURE_OTHER: readonly (readonly [string, string])[] = [
  ["claude", "claude"],
  ["gemini", "gemini"],
  ["codegemma", "gemma"],
  ["gemma", "gemma"],
  ["codellama", "llama"],
  ["llava", "llama"],
  ["llama", "llama"],
  ["codestral", "mistral"],
  ["devstral", "mistral"],
  ["magistral", "mistral"],
  ["ministral", "mistral"],
  ["mixtral", "mistral"],
  ["mistral", "mistral"],
  ["deepseek", "deepseek"],
  ["qwq", "qwen"],
  ["codeqwen", "qwen"],
  ["qwen", "qwen"],
  ["grok", "grok"],
  ["phi", "phi"],
];

/**
 * An Azure deployment is named by the user and Azure serves other vendors' models too: a name
 * that names one ("DeepSeek-R1", "Meta-Llama-3.1-70B") gets its family, anything else is `gpt`.
 * `[providers.azure] family` overrides this.
 */
function azureFamily(ref: ModelRef): string {
  const lower = ref.model.toLowerCase();
  if (/distill/.test(lower)) {
    const base = distillBase(lower);
    if (base !== undefined) return base;
  }
  for (const [word, family] of AZURE_OTHER) {
    if (new RegExp(`(^|[^a-z])${word}`).test(lower)) return family;
  }
  return "gpt";
}

/** Bedrock, Vertex and Foundry are supported for Claude only. */
function cloudClaude(ref: ModelRef): string {
  if (!ref.model.toLowerCase().includes("claude")) {
    throw new RewireError(
      "model_ref_invalid",
      `${ref.provider} supports Claude models only, not "${ref.model}"`,
      ref.provider === "bedrock"
        ? "use a Claude model id such as bedrock:anthropic.claude-opus-5-5"
        : `use a Claude model id such as ${ref.provider}:claude-opus-5-5`,
    );
  }
  return "claude";
}

/** Model family used to enforce that reviewers differ from the author's family. */
export function modelFamily(ref: ModelRef): string {
  if (ref.model.trim() === "") {
    throw new RewireError("model_ref_invalid", "model name is empty");
  }
  const provider = builtinProvider(ref.provider);
  if (provider === undefined) {
    const endpoint = endpointConfig(ref.provider);
    if (endpoint === undefined) {
      throw new RewireError(
        "model_ref_invalid",
        `unknown provider "${String((ref as { provider: unknown }).provider)}"`,
      );
    }
    return endpoint.family ?? endpointFamily(ref);
  }
  switch (provider) {
    case "anthropic":
      return "claude";
    case "openai":
      return "gpt";
    case "azure":
      return azureFamilyOverride() ?? azureFamily(ref);
    case "gemini":
      // The Gemini API serves Gemma too: the same weights as ollama:gemma*, never independent.
      return ref.model.toLowerCase().includes("gemma") ? "gemma" : "gemini";
    case "bedrock":
    case "vertex":
    case "foundry":
      return cloudClaude(ref);
    case "faux":
      return `faux-${ref.model}`;
    case "ollama":
      return ollamaFamily(ref.model);
  }
}

/**
 * The family rewire derives from the ref alone, ignoring an endpoint's `family` override and
 * `[providers.azure] family` (which `modelFamily` honours). `rewire doctor` shows it next to an
 * override that differs.
 */
export function derivedFamily(ref: ModelRef): string {
  if (ref.provider === "azure" && ref.model.trim() !== "") return azureFamily(ref);
  return builtinProvider(ref.provider) === undefined && endpointConfig(ref.provider) !== undefined
    ? endpointFamily(ref)
    : modelFamily(ref);
}
