import { logEvent } from "@rewire/core";
import {
  type ChatRequest,
  type ModelRef,
  modelThinks,
  type Provider,
  type ReasoningLevel,
} from "@rewire/providers";
import type { Role } from "./routing.js";

/**
 * Output and reasoning per role and per model (`[output]` in models.toml). Each role's model
 * calls get, in order of precedence: the role's setting (`[output.<role>]`), the model's
 * (`[output.models."<provider:model>"]`), then the defaults (`tuneRequest`).
 */
export type OutputSettings = {
  /** The output cap of every call of the role (or model), replacing the stage's own. */
  maxTokens?: number;
  reasoning?: ReasoningLevel;
};
export type ModelOutputSettings = OutputSettings & {
  /** Whether the model reasons by default (its thinking spends the output cap); else probed. */
  thinking?: boolean;
};
export type OutputConfig = {
  roles: Partial<Record<Role, OutputSettings>>;
  /** Keyed by canonical `provider:model`. */
  models: Record<string, ModelOutputSettings>;
};

export const defaultOutputConfig = (): OutputConfig => ({ roles: {}, models: {} });

/**
 * The output cap a reasoning model's agent turn (a request with tools) gets at least by default:
 * a local reasoning model was seen spending all of 8,192 on thinking before its first tool call.
 */
export const THINKING_AGENT_MAX_TOKENS = 32_768;
/** ...and a single tool-less call (contract compilation, a review, a verdict, a JSON answer). */
export const THINKING_SINGLE_MAX_TOKENS = 16_384;

/**
 * The default reasoning of an Ollama model that thinks (only there, where nothing else bounds
 * it): `low` for agent turns, which are many and mostly exploration, `medium` for the single
 * calls that compile, review or judge. Other providers keep their own default unless set.
 */
export const DEFAULT_AGENT_REASONING: ReasoningLevel = "low";
export const DEFAULT_SINGLE_REASONING: ReasoningLevel = "medium";

const show = (r: ModelRef): string => `${r.provider}:${r.model}`;

/** The request a role's call is sent as: its settings, else the defaults for `thinks`. */
export function tuneRequest(
  req: ChatRequest,
  ref: ModelRef,
  settings: { role?: OutputSettings; model?: ModelOutputSettings },
  thinks: boolean,
): ChatRequest {
  const agent = (req.tools?.length ?? 0) > 0;
  const configured = settings.role?.maxTokens ?? settings.model?.maxTokens;
  const floor = thinks ? (agent ? THINKING_AGENT_MAX_TOKENS : THINKING_SINGLE_MAX_TOKENS) : 0;
  const maxTokens = configured ?? Math.max(req.maxTokens, floor);
  const reasoning =
    req.reasoning ??
    settings.role?.reasoning ??
    settings.model?.reasoning ??
    (thinks && ref.provider === "ollama"
      ? agent
        ? DEFAULT_AGENT_REASONING
        : DEFAULT_SINGLE_REASONING
      : undefined);
  if (maxTokens === req.maxTokens && reasoning === req.reasoning) return req;
  return { ...req, maxTokens, ...(reasoning !== undefined ? { reasoning } : {}) };
}

/**
 * `provider` for `role` on `ref`, with its calls tuned (`tuneRequest`). Whether the model thinks
 * is the configured `thinking`, else asked once (`modelThinks`; unknown counts as no).
 */
export function tuneProvider(
  provider: Provider,
  ref: ModelRef,
  role: Role,
  config: OutputConfig = defaultOutputConfig(),
  probe: (ref: ModelRef) => Promise<boolean | undefined> = (r) => modelThinks(r),
): Provider {
  const model = config.models[show(ref)];
  const settings = {
    ...(config.roles[role] ? { role: config.roles[role] } : {}),
    ...(model ? { model } : {}),
  };
  let thinks: Promise<boolean> | undefined;
  return {
    async chat(req: ChatRequest) {
      thinks ??= (async () => {
        if (model?.thinking !== undefined) return model.thinking;
        try {
          return (await probe(ref)) === true;
        } catch {
          return false;
        }
      })();
      const t = await thinks;
      const sent = tuneRequest(req, ref, settings, t);
      if (sent !== req) {
        logEvent("output_tuned", {
          role,
          thinks: t,
          maxTokens: sent.maxTokens,
          stageMaxTokens: req.maxTokens,
          ...(sent.reasoning !== undefined ? { reasoning: sent.reasoning } : {}),
        });
      }
      return provider.chat(sent);
    },
  };
}
