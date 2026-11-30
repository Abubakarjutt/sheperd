import { lstatSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Writable } from "node:stream";
import { RewireError } from "@rewire/core";
import { LANGUAGES, openIndex } from "@rewire/index";
import { loadPolicy } from "@rewire/policy";
import { formatBytes, STORE_FILE } from "./doctor-index.js";
import { oneLine } from "./sanitize.js";

export const INDEX_USAGE = "usage: rewire index [--repo <path>] [--rebuild]\n";

/** No answer before the build finishes: the command waits for the whole pass. */
const CLI_BUDGET_MS = 24 * 3_600_000;

export type IndexIo = { stdout: Writable; cwd: string };

/** A directory that is really one (lstat), or absent; anything else is refused. */
function realDirOrAbsent(p: string, what: string): boolean {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(p);
  } catch {
    return false;
  }
  if (st.isSymbolicLink()) {
    throw new RewireError(
      "usage",
      `${what} is a symlink; --rebuild clears only a real directory inside the repo`,
      `remove ${what} yourself if it should go`,
    );
  }
  if (!st.isDirectory()) {
    throw new RewireError("usage", `${what} is not a directory`, `remove ${what}`);
  }
  return true;
}

/**
 * `rewire index [--repo] [--rebuild]`: builds or refreshes the repo's code index
 * (`.rewire/index`) and prints how many files it holds, by language, the definitions, how long
 * it took and the store's size. Counts only: no path or content of any file is printed.
 */
export async function indexCommand(
  o: { repo?: string | undefined; rebuild: boolean },
  io: IndexIo,
  signal?: AbortSignal,
): Promise<number> {
  const repo = resolve(io.cwd, o.repo ?? ".");
  if (!statSync(repo, { throwIfNoEntry: false })?.isDirectory()) {
    throw new RewireError("usage", `--repo ${oneLine(repo, 300)} is not a directory`);
  }
  const policy = await loadPolicy(repo);
  if (o.rebuild) {
    const dot = join(repo, ".rewire");
    if (realDirOrAbsent(dot, ".rewire") && realDirOrAbsent(join(dot, "index"), ".rewire/index")) {
      rmSync(join(dot, "index"), { recursive: true, force: true });
    }
    io.stdout.write("cleared the index store\n");
  }
  const t0 = performance.now();
  const idx = openIndex(repo, { policy, budgetMs: CLI_BUDGET_MS });
  let partial: boolean;
  try {
    partial = (await idx.refresh(signal)).partial;
  } catch (e) {
    if (!(e instanceof RewireError) && /git ls-files/.test(String(e))) {
      throw new RewireError(
        "not_a_repo",
        `${oneLine(repo, 300)} is not a git repository: the index lists files with git`,
        "run rewire index inside a git repository (or pass --repo)",
      );
    }
    throw e;
  }
  if (partial) {
    io.stdout.write("interrupted: the index was not saved\n");
    return 130;
  }
  await idx.close();
  const secs = (performance.now() - t0) / 1000;
  const files = idx.files();
  const by = new Map<string, number>();
  let defs = 0;
  for (const f of files) {
    by.set(f.lang ?? "other", (by.get(f.lang ?? "other") ?? 0) + 1);
    defs += f.defs.length;
  }
  const order = [...LANGUAGES.map((l) => l.id as string), "other"];
  const langs = [...by.entries()]
    .sort((a, b) => b[1] - a[1] || order.indexOf(a[0]) - order.indexOf(b[0]))
    // "other" (unknown languages: listed, not parsed) always last
    .sort((a, b) => Number(a[0] === "other") - Number(b[0] === "other"))
    .map(([l, n]) => `${l} ${n}`);
  const skipped = new Map<string, number>();
  for (const s of idx.skipped()) skipped.set(s.reason, (skipped.get(s.reason) ?? 0) + 1);
  const out = [
    `indexed ${files.length} file${files.length === 1 ? "" : "s"} in ${oneLine(repo, 300)} (${secs.toFixed(1)} s, ${idx.parses} parsed)`,
    `languages: ${langs.length > 0 ? langs.join(" · ") : "none"}`,
    `definitions: ${defs}`,
  ];
  if (skipped.size > 0) {
    const n = [...skipped.values()].reduce((a, b) => a + b, 0);
    const why = [...skipped.entries()].map(([r, c]) => `${oneLine(r, 60)} ${c}`).join(" · ");
    out.push(`skipped: ${n} (${why})`);
  }
  const store = statSync(join(repo, STORE_FILE), { throwIfNoEntry: false });
  out.push(`store: .rewire/index (${store ? formatBytes(store.size) : "not written"})`);
  io.stdout.write(`${out.join("\n")}\n`);
  return 0;
}
