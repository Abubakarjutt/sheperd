import type { AgentTool } from "@rewire/loop";
import type { SandboxClient } from "@rewire/sandbox";
import { missingRg } from "./grep.js";
import {
  boolArg,
  capOutput,
  deniedNote,
  errorResult,
  fail,
  IGNORED_NOT_SEARCHED,
  ok,
  relativePathProblem,
  rgDeniedOnly,
  rgScope,
  strArg,
  type ToolContext,
} from "./util.js";

const RG_TIMEOUT_MS = 30_000;

export function findTool(
  client: SandboxClient,
  rg: string | undefined,
  ctx: ToolContext,
): AgentTool {
  return {
    spec: {
      name: "find",
      description:
        "List files matching a glob (e.g. **/*.ts), relative to the worktree root. Hidden files are listed; gitignored files only with includeIgnored: true.",
      inputSchema: {
        type: "object",
        properties: {
          glob: { type: "string" },
          includeIgnored: {
            type: "boolean",
            description: "also list gitignored files (build output, generated code)",
          },
        },
        required: ["glob"],
      },
    },
    async execute(args) {
      if (rg === undefined) return missingRg("find")(args);
      const glob = strArg(args, "glob");
      if (glob === undefined || glob === "") return fail("glob is required");
      const problem = relativePathProblem(glob.replace(/^!/, ""));
      if (problem) return fail(problem.replace("path", "glob"));
      try {
        const includeIgnored = boolArg(args, "includeIgnored");
        const argv = [rg, "--files", "--color", "never", ...rgScope(includeIgnored, glob)];
        argv.push("-g", glob);
        const r = await client.exec(argv, { timeoutMs: RG_TIMEOUT_MS });
        const none = includeIgnored ? "no matches" : `no matches ${IGNORED_NOT_SEARCHED}`;
        if (r.exitCode === 1) return ok(none);
        const denied = r.exitCode === 2 ? rgDeniedOnly(r.stderr) : undefined;
        if (r.exitCode !== 0 && denied === undefined) {
          return fail(`rg failed (exit code ${r.exitCode}): ${(r.stderr || r.stdout).trim()}`);
        }
        const out = r.stdout.replace(/\n$/, "");
        const body = out.trim() === "" ? none : capOutput(out);
        return ok(denied === undefined ? body : `${body}\n${deniedNote(denied)}`);
      } catch (e) {
        return errorResult(e, ctx);
      }
    },
  };
}
