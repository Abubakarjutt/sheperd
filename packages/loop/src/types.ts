// Design adapted from pi-mono packages/agent/src/agent-loop.ts — MIT License, © 2025 Mario Zechner
import type { RewireError, RunEvent } from "@rewire/core";
import type { ChatMessage, Provider, ToolCall, ToolSpec, Usage } from "@rewire/providers";

export type ToolResult = {
  content: string;
  isError: boolean;
  /**
   * Display-only lines for a UI's preview of this result, instead of the start of `content`
   * (e.g. the web tools' result titles). Never sent to the model; untrusted text, so a renderer
   * still sanitizes and redacts it.
   */
  preview?: string[];
};

export type AgentTool = {
  spec: ToolSpec;
  execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>;
  /**
   * What the `tool_call` event shows after the tool name, instead of the raw JSON arguments
   * (for a tool whose arguments may carry what must never be logged). A throwing hook shows
   * `[summary unavailable]`, never the arguments.
   */
  summary?(args: Record<string, unknown>): string;
  /**
   * Arguments to keep in the message history instead of the model's own, or undefined to keep
   * them (for a call whose arguments must never be stored or sent again, e.g. a refused secret).
   * The tool still runs with the real arguments. A throwing hook stores
   * `{ refused: "arguments unavailable" }`, never the arguments.
   */
  storedArguments?(args: Record<string, unknown>): Record<string, unknown> | undefined;
};

export type LoopState = { messages: ChatMessage[]; turns: number; lastText: string };

export type LoopHooks = {
  beforeToolCall?(call: ToolCall): Promise<{ block: true; reason: string } | undefined>;
  afterToolCall?(call: ToolCall, result: ToolResult): Promise<ToolResult | undefined>;
  finishTurn?(
    state: LoopState,
  ): Promise<{ action: "end" } | { action: "continue"; inject: string }>;
};

export type RunAgentOptions = {
  provider: Provider;
  model: string;
  system: string;
  prompt: string;
  /** Prior conversation; the loop continues from it. Must not end in a dangling tool call. */
  history?: ChatMessage[];
  tools: AgentTool[];
  hooks?: LoopHooks;
  maxTurns: number;
  /**
   * Warn the model as turns run out, and make the last turn a summary. With 3 or fewer calls
   * left (counting the next), the request ends with a note of how many remain; the last call
   * says it is the last and sends `toolChoice: "none"`, so the model writes a final summary
   * (`lastText`) instead of starting work it cannot finish. Tool calls it sends anyway are
   * answered "not executed" and the run ends `max_turns` as before. The notes are never stored
   * in `messages`. Unset: no notes, the last turn has tools, exactly as before.
   */
  wrapUp?: boolean;
  /** The output cap of each call; default `DEFAULT_MAX_TOKENS` (8192). */
  maxTokens?: number;
  emit: (e: RunEvent) => void;
  runId: string;
  stage: string;
  signal?: AbortSignal;
  /**
   * Streamed assistant text: passed to each model call as `ChatRequest.onDelta`, so the provider
   * streams. Raw model text (not redacted or sanitized). When unset, requests carry no `onDelta`
   * and are sent exactly as before. A throw from it fails the call (`provider_stream_callback_failed`).
   */
  onText?: (delta: string) => void;
  /** Called after each successful model call with that call's usage. A throw is ignored. */
  onUsage?: (usage: Usage) => void;
  /**
   * Keep every request inside the model's context (design decision #42). Before each call the
   * oldest tool results become stubs once the estimate passes the window's formula limit, and a
   * request over 0.85 of the window even then is not sent (`context_overflow`). Each clearing
   * batch emits `context_cleared`. Unset: requests are sent as built, exactly as before.
   */
  context?: ContextBudget;
};

export type ContextBudget = {
  /**
   * The model's context window now. Called before the first call and once more after it, since
   * a local server reports the window it loaded the model with only once the model is loaded.
   * A throw or a non-positive value keeps the previous window (at first, the default).
   */
  window: () => Promise<number>;
  /** Estimated input tokens of a request; fed each call's real count when it has `observe`. */
  estimator: {
    estimate(system: string, messages: ChatMessage[], tools?: ToolSpec[]): number;
    observe?(estimated: number, actualInputTokens: number): void;
  };
  /** Clearing starts over this many tokens; default `formulaLimit(window)`. */
  limit?: (window: number) => number;
  /**
   * The server's reply timeout (Ollama), which bounds reading the prompt and writing the reply:
   * once a call has shown how fast this model reads at least, a prompt it could not read in 0.8
   * of this is cleared down further (`reading_time`; design decision #46). Unset: no such guard.
   */
  replyTimeoutMs?: number;
};

export type RunAgentResult = {
  messages: ChatMessage[];
  turns: number;
  usage: Usage;
  lastText: string;
  endedBy: "model" | "max_turns" | "aborted" | "error";
  /** Present only when endedBy is "error". */
  error?: RewireError;
};
