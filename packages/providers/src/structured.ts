import { RewireError } from "@rewire/core";
import { z } from "zod";
import type { ChatMessage, ChatRequest, ModelRef, Provider } from "./types.js";

/** Returns the first top-level balanced JSON object in `s`, respecting strings and escapes. */
export function extractFirstJsonObject(s: string): string | undefined {
  const from = s.indexOf("{");
  if (from < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = from; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return s.slice(from, i + 1);
  }
  return undefined;
}

function describeError(err: z.ZodError): string {
  const pretty = (z as { prettifyError?: (e: z.ZodError) => string }).prettifyError;
  return pretty ? pretty(err) : JSON.stringify(err.issues);
}

/** How much larger the output cap of the retry after a `length` stop is. */
export const LENGTH_RETRY_FACTOR = 4;
/** The retry after a `length` stop gets at least this many output tokens. */
export const LENGTH_RETRY_MIN_TOKENS = 4096;
/** ...and at most this many (a cap, not a target: a model stops when it is done). */
export const LENGTH_RETRY_MAX_TOKENS = 65_536;

/** The output cap for the retry of a reply cut off at `maxTokens`. */
export function lengthRetryTokens(maxTokens: number): number {
  return Math.max(
    maxTokens,
    Math.min(
      LENGTH_RETRY_MAX_TOKENS,
      Math.max(LENGTH_RETRY_MIN_TOKENS, maxTokens * LENGTH_RETRY_FACTOR),
    ),
  );
}

/**
 * One JSON object conforming to `schema`, asked of the model with up to one retry: a reply that
 * does not parse or validate is sent back with the problem; a reply cut off at the output cap is
 * asked again unchanged with `lengthRetryTokens` (4x, at least 4096). Then
 * `structured_output_invalid`.
 */
export async function structured<T>(
  provider: Provider,
  ref: ModelRef,
  schema: z.ZodType<T>,
  req: Omit<ChatRequest, "model">,
): Promise<T> {
  const jsonSchema = JSON.stringify(z.toJSONSchema(schema));
  const system = `${req.system}\n\nReply with a single JSON object only, no prose and no code fences. It must conform to this JSON schema:\n${jsonSchema}`;
  const messages: ChatMessage[] = [...req.messages];
  let lastProblem = "";
  let maxTokens = req.maxTokens;
  for (let attempt = 0; attempt < 2; attempt++) {
    const resp = await provider.chat({ ...req, model: ref.model, system, messages, maxTokens });
    const reply = resp.message.text;
    if (resp.stopReason === "length") {
      // Cut off at the output cap, usually by a reasoning model's thinking: the same budget
      // would be cut off again, so the one retry sends the same prompt with a larger one.
      lastProblem = `provider stopped with "length" at ${maxTokens} output tokens`;
      maxTokens = lengthRetryTokens(maxTokens);
      continue;
    }
    if (resp.stopReason === "error") {
      lastProblem = `provider stopped with "${resp.stopReason}"`;
    } else {
      const json = extractFirstJsonObject(reply);
      let problem: string | undefined;
      if (json === undefined) {
        problem = "no JSON object found in reply";
      } else {
        let value: unknown;
        try {
          value = JSON.parse(json);
        } catch (e) {
          problem = `invalid JSON: ${e instanceof Error ? e.message : String(e)}`;
        }
        if (problem === undefined) {
          const parsed = schema.safeParse(value);
          if (parsed.success) return parsed.data;
          problem = describeError(parsed.error);
        }
      }
      lastProblem = problem;
    }
    messages.push(
      { role: "assistant", content: reply },
      {
        role: "user",
        content: `Your reply was not valid:\n${lastProblem}\n\nReturn corrected JSON only: a single JSON object conforming to the schema.`,
      },
    );
  }
  throw new RewireError(
    "structured_output_invalid",
    `model did not return valid structured output after retry: ${lastProblem}`,
  );
}
