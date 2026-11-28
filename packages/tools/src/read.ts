import { createHash } from "node:crypto";
import { langForPath } from "@rewire/index";
import type { AgentTool, ToolResult } from "@rewire/loop";
import type { SandboxClient } from "@rewire/sandbox";
import { type CodeAccess, cleanCode, outlineText, tokensSaved } from "./code.js";
import { errorResult, fail, intArg, ok, strArg, type ToolContext } from "./util.js";

export const READ_LINE_CAP = 2000;
/** A `read` with no offset/limit of a longer file in a known language answers outline-first. */
export const OUTLINE_FIRST_MIN_LINES = 300;
/** The lines an outline-first `read` shows after the outline. */
export const OUTLINE_FIRST_HEAD_LINES = 60;
/** The outline part of an outline-first `read`, in UTF-8 bytes at most. */
const OUTLINE_MAX_BYTES = 24 * 1024;

const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

function capBytes(s: string, max: number): string {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= max) return s;
  let end = max;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end--;
  const head = buf.subarray(0, end).toString("utf8");
  const nl = head.lastIndexOf("\n");
  return `${nl > 0 ? head.slice(0, nl) : head}\n[outline cut at the size cap]`;
}

/**
 * The outline-first answer: a notice, the index's outline, the first 60 lines, and how to read
 * the rest. Undefined when the index cannot serve this exact content (unavailable, not indexed,
 * no outline, or the file changed since): the caller then reads as usual.
 */
async function outlineFirst(
  code: CodeAccess,
  path: string,
  text: string,
  lines: string[],
  signal: AbortSignal | undefined,
): Promise<ToolResult | undefined> {
  try {
    await code.index.refresh(signal);
  } catch {
    return undefined;
  }
  const rec = code.index.file(path);
  // The content shown is the sandbox's read; the outline must describe exactly that content.
  if (rec === undefined || rec.lang === null || rec.hash !== sha256(text)) return undefined;
  const o = outlineText(code.index, path);
  if (o.sources.length === 0) return undefined;
  const n = lines.length;
  const head = lines.slice(0, OUTLINE_FIRST_HEAD_LINES).join("\n");
  const next = OUTLINE_FIRST_HEAD_LINES + 1;
  const content = [
    `[outline-first read: ${path} has ${n} lines, so this shows its outline and lines 1-${OUTLINE_FIRST_HEAD_LINES}. For more, call read with offset and limit (e.g. offset=${next} limit=200), or symbol for one definition.]`,
    "",
    "Outline:",
    capBytes(cleanCode(o.text), OUTLINE_MAX_BYTES),
    "",
    `Lines 1-${OUTLINE_FIRST_HEAD_LINES}:`,
    head,
    `[${n - OUTLINE_FIRST_HEAD_LINES} more lines: read with offset=${next} and a limit, or symbol]`,
  ].join("\n");
  if (code.onSaved) {
    try {
      // A plain read would have shown at most READ_LINE_CAP lines: that is what was saved.
      const full = lines.slice(0, READ_LINE_CAP).join("\n").length;
      code.onSaved({
        tool: "read",
        tokens: tokensSaved([{ path, chars: full }], content, code.estimator),
      });
    } catch {
      // an observer must not break the tool
    }
  }
  return ok(content);
}

export function readTool(client: SandboxClient, ctx: ToolContext, code?: CodeAccess): AgentTool {
  const more = code
    ? ` Without offset/limit, a source file over ${OUTLINE_FIRST_MIN_LINES} lines returns its outline and first ${OUTLINE_FIRST_HEAD_LINES} lines; pass offset/limit to read exactly those lines.`
    : "";
  return {
    spec: {
      name: "read",
      description: `Read a text file (path relative to the worktree root). Output is capped at ${READ_LINE_CAP} lines; use offset (1-based line) and limit to page.${more}`,
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          offset: { type: "integer", description: "1-based first line" },
          limit: { type: "integer", description: "max lines" },
        },
        required: ["path"],
      },
    },
    async execute(args, signal) {
      const path = strArg(args, "path");
      if (path === undefined) return fail("path is required");
      try {
        const text = await client.read(path);
        if (text.includes("\0")) return ok("binary file, not shown");
        const lines = text.split("\n");
        if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
        const explicit =
          intArg(args, "offset") !== undefined || intArg(args, "limit") !== undefined;
        if (
          code !== undefined &&
          !explicit &&
          lines.length > OUTLINE_FIRST_MIN_LINES &&
          langForPath(path) !== undefined
        ) {
          const first = await outlineFirst(code, path, text, lines, signal);
          if (first) return first;
        }
        const offset = Math.max(1, intArg(args, "offset") ?? 1);
        const limit = Math.min(READ_LINE_CAP, Math.max(1, intArg(args, "limit") ?? READ_LINE_CAP));
        const window = lines.slice(offset - 1, offset - 1 + limit);
        const remaining = Math.max(0, lines.length - (offset - 1 + window.length));
        let out = window.join("\n");
        if (remaining > 0) out += `\n[truncated: ${remaining} more lines]`;
        return ok(out);
      } catch (e) {
        return errorResult(e, ctx);
      }
    },
  };
}
