import { createHash } from "node:crypto";
import { langForPath } from "@rewire/index";
import type { AgentTool, ToolResult } from "@rewire/loop";
import type { SandboxClient } from "@rewire/sandbox";
import { type CodeAccess, cleanCode, outlineText, refreshIndex, tokensSaved } from "./code.js";
import { errorResult, fail, intArg, ok, strArg, type ToolContext } from "./util.js";

export const READ_LINE_CAP = 2000;
/**
 * A page of `read` output is at most this many UTF-8 bytes, under the agent loop's 64 KiB cap on
 * a tool result, so a page always ends on a whole line with its paging footer intact.
 */
export const READ_BYTE_CAP = 48 * 1024;
/** A longer line (minified code, a data blob) is cut at this many characters, with a marker. */
export const READ_LINE_CHAR_CAP = 2000;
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
    await refreshIndex(code.index, signal);
  } catch {
    return undefined;
  }
  const rec = code.index.file(path);
  // The content shown is the sandbox's read; the outline must describe exactly that content.
  if (rec === undefined || rec.lang === null || rec.hash !== sha256(text)) return undefined;
  const o = outlineText(code.index, path);
  if (o.sources.length === 0) return undefined;
  const n = lines.length;
  const head = lines.slice(0, OUTLINE_FIRST_HEAD_LINES).map(capLine).join("\n");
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

/** One line, cut at {@link READ_LINE_CHAR_CAP} characters with a marker saying so. */
function capLine(line: string): string {
  if (line.length <= READ_LINE_CHAR_CAP) return line;
  return `${line.slice(0, READ_LINE_CHAR_CAP)} [line cut: ${line.length - READ_LINE_CHAR_CAP} more chars]`;
}

/**
 * Lines `offset`..: at most `limit` lines and {@link READ_BYTE_CAP} bytes, never a partial line
 * (a single over-long line is cut by {@link capLine}). When the file goes on, the page ends with
 * the exact offset to continue from. A whole file that fits is returned raw.
 */
export function page(lines: string[], offset: number, limit: number): string {
  const out: string[] = [];
  let bytes = 0;
  for (let i = offset - 1; i < lines.length && out.length < limit; i++) {
    const line = capLine(lines[i] as string);
    const size = Buffer.byteLength(line, "utf8") + 1;
    if (out.length > 0 && bytes + size > READ_BYTE_CAP) break;
    out.push(line);
    bytes += size;
  }
  if (out.length === 0 && offset > 1) {
    return `[offset ${offset} is past the end: the file has ${lines.length} lines]`;
  }
  const last = offset - 1 + out.length;
  const remaining = Math.max(0, lines.length - last);
  let text = out.join("\n");
  if (remaining > 0) {
    text += `\n[truncated: ${remaining} more lines; showing lines ${offset}-${last} of ${lines.length}; next: offset=${last + 1}]`;
  }
  return text;
}

export function readTool(client: SandboxClient, ctx: ToolContext, code?: CodeAccess): AgentTool {
  const more = code
    ? ` Without offset/limit, a source file over ${OUTLINE_FIRST_MIN_LINES} lines returns its outline and first ${OUTLINE_FIRST_HEAD_LINES} lines; pass offset/limit to read exactly those lines.`
    : "";
  return {
    spec: {
      name: "read",
      description: `Read a text file (path relative to the worktree root). Output is capped at ${READ_LINE_CAP} lines and about ${READ_BYTE_CAP / 1024} KB; a cut page ends with the offset to continue from. Use offset (1-based line) and limit to page.${more}`,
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
        return ok(page(lines, offset, limit));
      } catch (e) {
        return errorResult(e, ctx);
      }
    },
  };
}
