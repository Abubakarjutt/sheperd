import type { AgentTool } from "@rewire/loop";
import type { SandboxClient } from "@rewire/sandbox";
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

export function missingRg(name: string): AgentTool["execute"] {
  return async () =>
    fail(`${name} is unavailable: ripgrep (rg) was not found on PATH when the tools were created`);
}

export function grepTool(
  client: SandboxClient,
  rg: string | undefined,
  ctx: ToolContext,
): AgentTool {
  return {
    spec: {
      name: "grep",
      description:
        "Search file contents with ripgrep (regex). path is relative to the worktree root; glob filters files. Hidden files are searched; gitignored files only with includeIgnored: true.",
      inputSchema: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          path: { type: "string" },
          glob: { type: "string" },
          includeIgnored: {
            type: "boolean",
            description: "also search gitignored files (build output, generated code)",
          },
        },
        required: ["pattern"],
      },
    },
    async execute(args) {
      if (rg === undefined) return missingRg("grep")(args);
      const pattern = strArg(args, "pattern");
      if (pattern === undefined || pattern === "") return fail("pattern is required");
      const path = strArg(args, "path") ?? ".";
      const glob = strArg(args, "glob");
      const includeIgnored = boolArg(args, "includeIgnored");
      const problem = relativePathProblem(path);
      if (problem) return fail(problem);
      // Separate argv elements, never a shell; `-e` and `--` stop option injection.
      const argv = [rg, "--line-number", "--no-heading", "--color", "never", "--max-count", "200"];
      argv.push(...rgScope(includeIgnored, path));
      if (glob) argv.push("-g", glob);
      argv.push("-e", pattern, "--", path);
      try {
        const r = await client.exec(argv, { timeoutMs: RG_TIMEOUT_MS });
        const none = includeIgnored ? "no matches" : `no matches ${IGNORED_NOT_SEARCHED}`;
        if (r.exitCode === 1) return ok(none);
        const denied = r.exitCode === 2 ? rgDeniedOnly(r.stderr) : undefined;
        if (r.exitCode !== 0 && denied === undefined) {
          return fail(`rg failed (exit code ${r.exitCode}): ${(r.stderr || r.stdout).trim()}`);
        }
        const out = r.stdout.replace(/\n$/, "");
        const body = out === "" ? none : capOutput(out);
        return ok(denied === undefined ? body : `${body}\n${deniedNote(denied)}`);
      } catch (e) {
        return errorResult(e, ctx);
      }
    },
  };
}
