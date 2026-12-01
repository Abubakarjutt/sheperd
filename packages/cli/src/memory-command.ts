import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import { RewireError } from "@rewire/core";
import { loadMemory, memoryPaths, trustProject } from "@rewire/memory";
import { MemoryControl } from "./memory-control.js";
import { sanitize } from "./sanitize.js";
import { xdgDirs } from "./xdg.js";

export const MEMORY_USAGE = `usage:
  rewire memory [show] [--repo <path>]            your notes for every project and this repo's AGENTS.md
  rewire memory trust [--yes] [--repo <path>]     show this repo's AGENTS.md, then approve it as it is
  rewire memory remember [--global] <note> [--repo <path>]
                                                  add a note to this repo's AGENTS.md (--global: every project)
  rewire memory forget <id> [--repo <path>]       remove a learned note (ids are in: rewire memory)
rewire learns from your own messages in the TUI. A repo's AGENTS.md is used only once you approve it;
notes never change what rewire verifies.
`;

export type MemoryIo = {
  stdout: Writable;
  stdin: Readable;
  cwd: string;
  env: NodeJS.ProcessEnv;
  interactive: boolean;
  /** Test seam. */
  confirm?: (question: string) => Promise<boolean>;
};

async function ask(io: MemoryIo, q: string): Promise<boolean> {
  if (io.confirm) return io.confirm(q);
  const rl = createInterface({ input: io.stdin, output: io.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(q)).trim());
  } finally {
    rl.close();
  }
}

/** `rewire memory …` (#50); returns the exit code. */
export async function memoryCommand(
  o: {
    action: string | undefined;
    args: string[];
    repo: string | undefined;
    global: boolean;
    yes: boolean;
  },
  io: MemoryIo,
): Promise<number> {
  const repo = resolve(io.cwd, o.repo ?? ".");
  const paths = memoryPaths(xdgDirs(io.env).xdgConfig);
  const control = new MemoryControl({ repo, paths });
  const print = (lines: string[]): void => {
    for (const l of lines) io.stdout.write(`${sanitize(l)}\n`);
  };
  switch (o.action ?? "show") {
    case "show":
      print(await control.view());
      return 0;
    case "trust": {
      const mem = await loadMemory(repo, paths);
      if (!mem.project) {
        print(["There is no AGENTS.md in this repo to approve."]);
        return 1;
      }
      if (mem.project.trusted) {
        print(["This repo's AGENTS.md is already approved."]);
        return 0;
      }
      // The exact text being approved, then the question: the pin is this text's hash.
      io.stdout.write(`${sanitize(mem.project.text)}\n`);
      if (!o.yes) {
        if (!io.interactive) {
          throw new RewireError(
            "usage",
            "approving AGENTS.md needs a terminal to confirm",
            "read the file, then run again with --yes",
          );
        }
        if (!(await ask(io, `Use this AGENTS.md in rewire's prompts for ${repo}? [y/n] `))) {
          print(["Not approved."]);
          return 1;
        }
      }
      await trustProject(repo, paths, mem.project.sha256);
      print([`Approved (sha256 ${mem.project.sha256.slice(0, 12)}).`]);
      return 0;
    }
    case "remember": {
      const text = o.args.join(" ").trim();
      if (text === "") throw new RewireError("usage", "remember needs a note", MEMORY_USAGE);
      const lines = await control.remember(text, o.global);
      print(lines);
      return lines.some((l) => l.startsWith("Remembered") || l === "Already there.") ? 0 : 1;
    }
    case "forget": {
      const [id, ...extra] = o.args;
      if (id === undefined || extra.length > 0 || !/^[0-9a-f]{8}$/.test(id)) {
        throw new RewireError("usage", "forget needs one 8-character id", MEMORY_USAGE);
      }
      const lines = await control.forget(id);
      print(lines);
      return lines[0]?.startsWith("Forgot") ? 0 : 1;
    }
    default:
      throw new RewireError("usage", `unknown memory action: ${o.action}`, MEMORY_USAGE);
  }
}
