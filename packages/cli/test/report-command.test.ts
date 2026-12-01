import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { FAILURE_REPORT_FILE, renderFailureReport } from "@rewire/pipeline";
import { describe, expect, test, vi } from "vitest";
import { reportCommand } from "../src/report-command.js";

function repoWithReport(runId: string): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "rewire-report-")));
  const dir = join(repo, ".rewire", "runs", runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, FAILURE_REPORT_FILE),
    renderFailureReport({
      title: "[run failure] ollama_timeout in implementer (stage_error)",
      body: "## What failed\n\n- run: `x`",
    }),
  );
  return repo;
}

function io(interactive: boolean, yes: boolean) {
  let out = "";
  const stdout = new Writable({
    write(c, _e, cb) {
      out += String(c);
      cb();
    },
  });
  const file = vi.fn(async () => "https://github.com/Abubakarjutt/sheperd/issues/99");
  const confirm = vi.fn(async () => yes);
  return {
    io: { stdout, stdin: new PassThrough(), cwd: "/", interactive, file, confirm },
    file,
    confirm,
    out: () => out,
  };
}

describe("rewire report (#47)", () => {
  test("shows the exact text, and files it only after a yes", async () => {
    const repo = repoWithReport("r1");
    const t = io(true, true);
    expect(await reportCommand({ runId: "r1", repo }, t.io)).toBe(0);
    expect(t.out()).toContain("Title: [run failure] ollama_timeout in implementer (stage_error)");
    expect(t.out()).toContain("## What failed");
    expect(t.confirm).toHaveBeenCalledWith(
      "File this as an issue on Abubakarjutt/sheperd with your gh login? [y/N] ",
    );
    expect(t.file).toHaveBeenCalledWith(
      "[run failure] ollama_timeout in implementer (stage_error)",
      "## What failed\n\n- run: `x`",
    );
    expect(t.out()).toContain("filed: https://github.com/Abubakarjutt/sheperd/issues/99");
  });

  test("a no files nothing", async () => {
    const t = io(true, false);
    await reportCommand({ runId: "r1", repo: repoWithReport("r1") }, t.io);
    expect(t.file).not.toHaveBeenCalled();
    expect(t.out()).toContain("not filed");
  });

  test("without a terminal it never asks and never files", async () => {
    const t = io(false, true);
    await reportCommand({ runId: "r1", repo: repoWithReport("r1") }, t.io);
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.file).not.toHaveBeenCalled();
    expect(t.out()).toContain("(not filed: run rewire report r1 in a terminal to file it)");
  });

  test("a run without a report is report_not_found", async () => {
    const t = io(true, true);
    await expect(
      reportCommand({ runId: "nope", repo: repoWithReport("r1") }, t.io),
    ).rejects.toMatchObject({
      code: "report_not_found",
    });
  });
});
