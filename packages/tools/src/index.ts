import type { AgentTool } from "@rewire/loop";
import type { Policy } from "@rewire/policy";
import type { SandboxClient, StageName } from "@rewire/sandbox";
import { bashTool } from "./bash.js";
import { type CodeAccess, createCodeTools, markIndexDirty } from "./code.js";
import { editTool } from "./edit.js";
import { findTool } from "./find.js";
import { grepTool } from "./grep.js";
import { readTool } from "./read.js";
import { resolveRg } from "./util.js";
import { writeTool } from "./write.js";

export type ToolName = "read" | "write" | "edit" | "bash" | "grep" | "find";

/** The tools that can change files under the root. */
const WRITERS: ReadonlySet<ToolName> = new Set(["write", "edit", "bash"]);

export type ToolsOptions = {
  policy: Policy;
  stage: StageName;
  allow: ToolName[];
  /**
   * The code navigation tools (`code_map`, `outline`, `symbol`, `references`, `code_search`,
   * after the others) and the outline-first `read`, over this index of the client's root. Only
   * the chat, spec, test-writer and implementer get them; absent, the tools are as before.
   */
  code?: CodeAccess;
};

/**
 * Every filesystem/process action goes through the SandboxClient; the sandbox is the enforcement
 * boundary (#21). Checks inside tools exist only for fast, clear error messages. Tools never throw.
 */
export function createTools(client: SandboxClient, opts: ToolsOptions): AgentTool[] {
  const ctx = { stage: opts.stage };
  const rg = resolveRg(); // pinned once on the host (#25)
  const all: Record<ToolName, () => AgentTool> = {
    read: () => readTool(client, ctx, opts.code),
    write: () => writeTool(client, ctx),
    edit: () => editTool(client, ctx),
    bash: () => bashTool(client, opts.policy, ctx),
    grep: () => grepTool(client, rg, ctx),
    find: () => findTool(client, rg, ctx),
  };
  const base = (Object.keys(all) as ToolName[])
    .filter((n) => opts.allow.includes(n))
    .map((n) => all[n]());
  if (!opts.code) return base;
  // New tools (a new stage): the root may have changed since; and every call that can write
  // marks the index dirty, before and after it runs (#12).
  const index = opts.code.index;
  markIndexDirty(index);
  const marked = base.map((t): AgentTool => {
    if (!WRITERS.has(t.spec.name as ToolName)) return t;
    return {
      ...t,
      async execute(args, signal) {
        markIndexDirty(index);
        try {
          return await t.execute(args, signal);
        } finally {
          markIndexDirty(index);
        }
      },
    };
  });
  return [...marked, ...createCodeTools(client, rg, opts.code)];
}

export type { CodeIndex } from "@rewire/index";
export {
  CLEAN_TTL_MS,
  CODE_NOTICE,
  CODE_RESULT_MAX_BYTES,
  CODE_TOOL_NAMES,
  type CodeAccess,
  type CodeToolName,
  createCodeTools,
  markIndexDirty,
  refreshIndex,
  SHARED_MAX,
  sharedCodeIndex,
  TEST_WRITER_CODE_NOTICE,
  TEST_WRITER_CODE_TOOLS,
  tokensSaved,
  worktreeCodeIndex,
} from "./code.js";
export { evaluateBashCommand } from "./commands.js";
export {
  OUTLINE_FIRST_HEAD_LINES,
  OUTLINE_FIRST_MIN_LINES,
  READ_BYTE_CAP,
  READ_LINE_CAP,
  READ_LINE_CHAR_CAP,
} from "./read.js";
export {
  createWebTools,
  WEB_NOTICE,
  WEB_RESULT_MAX_BYTES,
  WEB_TOOL_NAMES,
  type WebAccess,
  type WebRequest,
  type WebToolName,
  type WebToolsOptions,
  webToolsOn,
} from "./web.js";
