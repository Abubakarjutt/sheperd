import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import { RewireError } from "@rewire/core";
import { FAILURE_REPORT_FILE, ISSUE_REPO, parseFailureReport } from "@rewire/pipeline";
import { oneLine } from "./sanitize.js";

export const REPORT_USAGE = `usage: rewire report <run-id> [--repo <path>]
  Shows the run's failure report and, after you confirm, files it as an issue on
  ${ISSUE_REPO} with your gh login. Nothing is sent without your yes.
`;

export type ReportIo = {
  stdout: Writable;
  stdin: Readable;
  cwd: string;
  /** A terminal is attached: the only case in which rewire asks, and so can file. */
  interactive: boolean;
  /** Test seam: files the issue, returns its URL (default: `gh issue create`). */
  file?: (title: string, body: string) => Promise<string>;
  /** Test seam: the yes/no answer (default: a readline prompt). */
  confirm?: (question: string) => Promise<boolean>;
};

const RUN_ID = /^[A-Za-z0-9._-]+$/;

/** Reads a run's failure report (#47); throws `report_not_found`. */
export async function readFailureReport(
  repo: string,
  runId: string,
): Promise<{ title: string; body: string; path: string }> {
  if (!RUN_ID.test(runId)) throw new RewireError("usage", `not a run id: ${oneLine(runId, 80)}`);
  const path = join(repo, ".rewire", "runs", runId, FAILURE_REPORT_FILE);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new RewireError(
      "report_not_found",
      `run ${runId} has no failure report`,
      "a report is written when a run escalates for a reason that is not your own choice",
    );
  }
  const parsed = parseFailureReport(text);
  if (!parsed) throw new RewireError("report_not_found", `${path} is not a failure report`);
  return { ...parsed, path };
}

/** `gh issue create` with the user's own login; the URL it prints. */
export function ghIssueCreate(title: string, body: string): Promise<string> {
  return new Promise((ok, fail) => {
    const child = execFile(
      "gh",
      ["issue", "create", "--repo", ISSUE_REPO, "--title", title, "--body-file", "-"],
      { timeout: 60_000 },
      (err, stdout, stderr) => {
        if (err) {
          const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
          fail(
            new RewireError(
              "report_not_filed",
              missing
                ? "gh is not installed"
                : `gh issue create failed: ${oneLine(stderr || err.message, 300)}`,
              missing
                ? "install the GitHub CLI and run gh auth login, or copy the report into a new issue by hand"
                : "check gh auth status, then try again",
            ),
          );
        } else ok(stdout.trim());
      },
    );
    // gh failing early (not installed, not logged in) closes stdin: EPIPE is not the error.
    child.stdin?.on("error", () => {});
    child.stdin?.end(body);
  });
}

async function ask(io: ReportIo, question: string): Promise<boolean> {
  if (io.confirm) return io.confirm(question);
  const rl = createInterface({ input: io.stdin, output: io.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

/** `rewire report <run-id>`: show, confirm, file. Returns the exit code. */
export async function reportCommand(
  o: { runId: string; repo?: string | undefined },
  io: ReportIo,
): Promise<number> {
  const repo = resolve(io.cwd, o.repo ?? ".");
  const r = await readFailureReport(repo, o.runId);
  io.stdout.write(`Title: ${r.title}\n\n${r.body}\n\n`);
  if (!io.interactive) {
    io.stdout.write(`(not filed: run rewire report ${o.runId} in a terminal to file it)\n`);
    return 0;
  }
  if (!(await ask(io, `File this as an issue on ${ISSUE_REPO} with your gh login? [y/N] `))) {
    io.stdout.write("not filed\n");
    return 0;
  }
  const url = await (io.file ?? ghIssueCreate)(r.title, r.body);
  io.stdout.write(`filed: ${url}\n`);
  return 0;
}
