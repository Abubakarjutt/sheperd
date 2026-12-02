import Anthropic from "@anthropic-ai/sdk";
import { RewireError } from "@rewire/core";
import { providerError, streamCallbackFailed } from "./errors.js";
import { ANTHROPIC_THINKING_BUDGET } from "./reasoning.js";
import type { ChatRequest, ChatResponse, Provider, StopReason, ToolCall, Usage } from "./types.js";

type CacheControl = { cache_control?: { type: "ephemeral" } };
type Block = (
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string }
) &
  CacheControl;
type AMessage = { role: "user" | "assistant"; content: string | Block[] };
type SystemBlock = { type: "text"; text: string } & CacheControl;

const EPHEMERAL = { type: "ephemeral" } as const;

/** Breakpoints on the last user messages; with the system's, 3 of the API's 4. */
const MESSAGE_BREAKPOINTS = 2;

/**
 * Prompt caching: `cache_control` breakpoints on the system prompt (which caches the tools before
 * it too) and on the last block of the last two user messages: the newest caches the whole
 * prompt for the next call, the one before it is where this call finds the previous call's
 * cache (each breakpoint looks back at most 20 blocks). An agent turn only appends, so each call
 * re-reads only what is new. Prompts under the model's minimum cacheable length are simply not
 * cached. Mutates `params`.
 */
function addCacheBreakpoints(params: {
  system: string | SystemBlock[];
  messages: AMessage[];
}): void {
  if (typeof params.system === "string" && params.system !== "") {
    params.system = [{ type: "text", text: params.system, cache_control: EPHEMERAL }];
  }
  let left = MESSAGE_BREAKPOINTS;
  for (let i = params.messages.length - 1; i >= 0 && left > 0; i--) {
    const m = params.messages[i] as AMessage;
    if (m.role !== "user") continue;
    if (typeof m.content === "string") {
      if (m.content === "") continue;
      m.content = [{ type: "text", text: m.content, cache_control: EPHEMERAL }];
    } else {
      const last = m.content[m.content.length - 1];
      if (last === undefined) continue;
      m.content[m.content.length - 1] = { ...last, cache_control: EPHEMERAL };
    }
    left--;
  }
}

export type AnthropicParamOptions = {
  /** Add prompt-caching breakpoints (`addCacheBreakpoints`). Default false. */
  cache?: boolean;
};

/** The thinking and redacted_thinking blocks among `blocks` (opaque, as the API sent them). */
function reasoningOf(blocks: unknown[] | undefined): Block[] {
  return (blocks ?? []).filter(
    (b): b is Block =>
      typeof b === "object" &&
      b !== null &&
      ((b as { type?: unknown }).type === "thinking" ||
        (b as { type?: unknown }).type === "redacted_thinking"),
  );
}

export function toAnthropicParams(req: ChatRequest, opts: AnthropicParamOptions = {}) {
  const thinking = req.reasoning !== undefined && req.reasoning !== "off";
  const messages: AMessage[] = [];
  for (const m of req.messages) {
    if (m.role === "tool") {
      if (!m.toolCallId) {
        throw new RewireError("provider_bad_request", "tool message is missing toolCallId");
      }
      const block: Block = { type: "tool_result", tool_use_id: m.toolCallId, content: m.content };
      const prev = messages[messages.length - 1];
      if (
        prev &&
        prev.role === "user" &&
        Array.isArray(prev.content) &&
        prev.content.every((b) => b.type === "tool_result")
      ) {
        prev.content.push(block);
      } else {
        messages.push({ role: "user", content: [block] });
      }
    } else if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      // With thinking on, a tool-using turn's thinking blocks go back first, unchanged.
      const content: Block[] = thinking ? reasoningOf(m.reasoningBlocks) : [];
      if (m.content !== "") content.push({ type: "text", text: m.content });
      for (const c of m.toolCalls) {
        content.push({ type: "tool_use", id: c.id, name: c.name, input: c.arguments });
      }
      messages.push({ role: "assistant", content });
    } else {
      messages.push({ role: m.role, content: m.content });
    }
  }
  const params: {
    model: string;
    system: string | SystemBlock[];
    max_tokens: number;
    messages: AMessage[];
    tools?: { name: string; description: string; input_schema: Record<string, unknown> }[];
    tool_choice?: { type: "none" };
    thinking?: { type: "enabled"; budget_tokens: number };
  } = { model: req.model, system: req.system, max_tokens: req.maxTokens, messages };
  if (thinking) {
    // The budget comes on top of the reply's own cap, so thinking never eats the answer.
    const budget =
      ANTHROPIC_THINKING_BUDGET[req.reasoning as keyof typeof ANTHROPIC_THINKING_BUDGET];
    params.thinking = { type: "enabled", budget_tokens: budget };
    params.max_tokens = req.maxTokens + budget;
  }
  if (req.tools && req.tools.length > 0) {
    params.tools = req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
    }));
    // The tools stay: a request whose history has tool_use blocks must define tools.
    if (req.toolChoice === "none") params.tool_choice = { type: "none" };
  }
  if (opts.cache === true) addCacheBreakpoints(params);
  return params;
}

export function mapAnthropicStopReason(r: string | null | undefined): StopReason {
  switch (r) {
    case "end_turn":
    case "stop_sequence":
      return "end";
    case "tool_use":
      return "tool_use";
    case "max_tokens":
      return "length";
    default:
      return "error";
  }
}

type AResponse = {
  content: ReadonlyArray<{ type: string; [k: string]: unknown }>;
  stop_reason: string | null;
  usage?: {
    input_tokens?: number | null;
    output_tokens?: number | null;
    cache_read_input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
  };
};

/**
 * Anthropic's `input_tokens` counts only the tokens after the last cache breakpoint; the prompt
 * is that plus the tokens read from and written to the cache. `inputTokens` is the whole prompt
 * (what the context budget's estimator compares with), the cache parts are reported beside it.
 */
function anthropicUsage(u: AResponse["usage"]): Usage {
  const read = u?.cache_read_input_tokens ?? 0;
  const write = u?.cache_creation_input_tokens ?? 0;
  return {
    inputTokens: (u?.input_tokens ?? 0) + read + write,
    outputTokens: u?.output_tokens ?? 0,
    ...(u?.cache_read_input_tokens != null ? { cachedInputTokens: read } : {}),
    ...(u?.cache_creation_input_tokens != null ? { cacheWriteTokens: write } : {}),
  };
}

export function fromAnthropicResponse(resp: AResponse): ChatResponse {
  let text = "";
  const toolCalls: ToolCall[] = [];
  const reasoningBlocks: unknown[] = [];
  for (const b of resp.content) {
    if (b.type === "thinking" || b.type === "redacted_thinking") {
      reasoningBlocks.push({ ...b });
    } else if (b.type === "text" && typeof b.text === "string") {
      text += b.text;
    } else if (b.type === "tool_use") {
      const input = b.input;
      if (typeof input !== "object" || input === null || Array.isArray(input)) {
        throw new RewireError("provider_bad_response", "anthropic tool_use input is not an object");
      }
      if (typeof b.id !== "string" || b.id === "" || typeof b.name !== "string" || b.name === "") {
        throw new RewireError("provider_bad_response", "anthropic tool_use block lacks id or name");
      }
      toolCalls.push({
        id: b.id,
        name: b.name,
        arguments: input as Record<string, unknown>,
      });
    }
  }
  return {
    message: { text, toolCalls, ...(reasoningBlocks.length > 0 ? { reasoningBlocks } : {}) },
    stopReason: mapAnthropicStopReason(resp.stop_reason),
    usage: anthropicUsage(resp.usage),
  };
}

/**
 * The Messages surface AnthropicProvider uses. The first-party client and the Bedrock, Vertex
 * and Foundry clients (all built on `@anthropic-ai/sdk`) expose it unchanged.
 */
export type AnthropicMessagesClient = {
  messages: Pick<Anthropic["messages"], "create" | "stream">;
};

export type AnthropicProviderOptions = {
  /** The provider name in errors (default `anthropic`). */
  name?: string;
  /** Values redacted literally from error messages, beside `apiKey`. */
  secrets?: readonly string[];
  /** Prompt-caching breakpoints on every request (`toAnthropicParams` `cache`). Default true. */
  promptCache?: boolean;
};

/**
 * The SDK refuses a non-streamed request whose `max_tokens` could take over 10 minutes
 * (60 min x max_tokens / 128000 > 10 min): larger requests are streamed internally.
 */
export const ANTHROPIC_NONSTREAMING_MAX_TOKENS = 21_333;

const ignoreDelta = (): void => {};

export class AnthropicProvider implements Provider {
  private readonly client: AnthropicMessagesClient;
  private readonly apiKey: string;
  private readonly name: string;
  private readonly secrets: readonly string[];
  private readonly promptCache: boolean;
  constructor(
    apiKey: string,
    client?: AnthropicMessagesClient,
    opts: AnthropicProviderOptions = {},
  ) {
    this.apiKey = apiKey;
    this.client = client ?? new Anthropic({ apiKey });
    this.name = opts.name ?? "anthropic";
    this.secrets = opts.secrets ?? [];
    this.promptCache = opts.promptCache ?? true;
  }
  async chat(req: ChatRequest): Promise<ChatResponse> {
    let resp: unknown;
    const params = toAnthropicParams(req, { cache: this.promptCache });
    try {
      if (req.onDelta || params.max_tokens > ANTHROPIC_NONSTREAMING_MAX_TOKENS) {
        // The SDK's MessageStream accumulates content blocks (tool_use input from
        // input_json_delta included) into the same Message shape `messages.create` returns.
        const stream = this.client.messages.stream(
          params as unknown as Anthropic.MessageStreamParams,
          req.signal ? { signal: req.signal } : undefined,
        );
        const onDelta = req.onDelta ?? ignoreDelta;
        const onFirstChunk = req.onFirstChunk;
        let callbackError: RewireError | undefined;
        let stopped = false;
        let first = true;
        stream.on("streamEvent", (event) => {
          if (event.type === "message_stop") stopped = true;
          // The first content event of any kind (thinking and tool_use included); message_start
          // is only the envelope and arrives before the prompt is read.
          if (
            first &&
            (event.type === "content_block_start" || event.type === "content_block_delta")
          ) {
            first = false;
            if (onFirstChunk && !callbackError) {
              try {
                onFirstChunk();
              } catch (err) {
                callbackError = streamCallbackFailed(err, "onFirstChunk");
                stream.abort();
              }
            }
          }
        });
        stream.on("text", (delta) => {
          if (callbackError) return;
          try {
            onDelta(delta);
          } catch (err) {
            // Surface the caller's throw as-is: stop the request and rethrow it below.
            callbackError = streamCallbackFailed(err);
            stream.abort();
          }
        });
        try {
          resp = await stream.finalMessage();
        } catch (err) {
          if (callbackError) throw callbackError;
          throw err;
        }
        if (callbackError) throw callbackError;
        // A stream that closes before message_stop is a failed request, never a partial reply.
        if (!stopped) throw new Error("stream ended before message_stop");
      } else
        resp = await this.client.messages.create(
          params as unknown as Anthropic.MessageCreateParamsNonStreaming,
          req.signal ? { signal: req.signal } : undefined,
        );
    } catch (err) {
      throw providerError(this.name, err, {
        apiKey: this.apiKey,
        secrets: this.secrets,
        signal: req.signal,
      });
    }
    return fromAnthropicResponse(resp as AResponse);
  }
}
