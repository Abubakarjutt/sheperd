import type { AgentTool } from "@rewire/loop";
import type { SandboxClient } from "@rewire/sandbox";
import { errorResult, fail, ok, protectedMessage, strArg, type ToolContext } from "./util.js";

export function editTool(client: SandboxClient, ctx: ToolContext): AgentTool {
  return {
    spec: {
      name: "edit",
      description:
        "Replace oldString with newString in a file. Fails if oldString is absent, or ambiguous without replaceAll.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          oldString: { type: "string" },
          newString: { type: "string" },
          replaceAll: { type: "boolean" },
        },
        required: ["path", "oldString", "newString"],
      },
    },
    async execute(args) {
      const path = strArg(args, "path");
      const oldString = strArg(args, "oldString");
      const newString = strArg(args, "newString");
      if (path === undefined || oldString === undefined || newString === undefined) {
        return fail("path, oldString and newString are required");
      }
      if (oldString === "") return fail("oldString must not be empty");
      try {
        const raw = await client.read(path);
        if (raw.includes("\0")) return fail("binary file, not editable");
        // A CRLF file is matched with LF line endings (what a model writes) and written back
        // with CRLF; a file with mixed or LF endings is matched as it is.
        const crlf = isCrlf(raw);
        const text = crlf ? raw.replace(/\r\n/g, "\n") : raw;
        const lf = (x: string): string => (crlf ? x.replace(/\r\n/g, "\n") : x);
        const find = lf(oldString);
        const replacement = lf(newString);
        const parts = text.split(find);
        const count = parts.length - 1;
        if (count === 0) return fail("oldString not found");
        if (count > 1 && args.replaceAll !== true) {
          return fail(`oldString matches ${count} times; pass replaceAll or add context`);
        }
        const all = args.replaceAll === true;
        const edited = all ? parts.join(replacement) : text.replace(find, () => replacement);
        const next = crlf ? edited.replace(/\r?\n/g, "\r\n") : edited;
        const c = await client.checkPath("write", path);
        if (!c.allowed) return fail(protectedMessage(c.canonical, c.rule, ctx.stage));
        await client.write(path, next);
        const n = all ? count : 1;
        return ok(`edited ${path} (${n} replacement${n === 1 ? "" : "s"})`);
      } catch (e) {
        return errorResult(e, ctx);
      }
    },
  };
}

/** Every line break in `s` is CRLF (and there is at least one). */
function isCrlf(s: string): boolean {
  const crlf = s.match(/\r\n/g)?.length ?? 0;
  const lf = s.match(/\n/g)?.length ?? 0;
  return crlf > 0 && crlf === lf;
}
