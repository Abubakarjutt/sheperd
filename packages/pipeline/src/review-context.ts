import type { DiffSummary } from "@rewire/reviewers";

/** The part of a code-index file record this module reads (structural: no index import). */
type Rec = {
  path: string;
  defs: Array<{ kind: string; name: string; signature: string; start: number }>;
  refs: Array<{ name: string; line: number }>;
  imports: Array<{ names: string[] }>;
};
export type RelatedIndex = {
  refresh(signal?: AbortSignal): Promise<unknown>;
  file(path: string): Rec | undefined;
  files(): Rec[];
};

/** Cap on the rendered context (the quality reviewer's `<related>` block). */
export const RELATED_TEXT_CAP = 16 * 1024;
const MAX_NEW_DEFS = 40;
const MAX_MATCHES = 5;
const MIN_NAME = 3;

/** Case, `_` and `-` folded: `format_bytes`, `formatBytes` and `FormatBytes` match. */
const fold = (n: string): string => n.toLowerCase().replace(/[_-]/g, "");

/**
 * Code-index context for the quality reviewer (#5): for each definition whose name line the diff
 * added, the existing definitions elsewhere with the same folded name (a likely duplicate), and
 * whether anything in the index calls, constructs or imports it (a likely dead addition). Pure
 * repository text and counts; the reviewer fences it as untrusted. Never throws: an index that
 * cannot answer gives "" (the reviewer then simply has less context).
 */
export async function relatedContext(
  index: RelatedIndex,
  diff: DiffSummary,
  signal?: AbortSignal,
): Promise<string> {
  try {
    await index.refresh(signal);
    const all = index.files();
    const byName = new Map<string, Array<{ path: string; line: number; signature: string }>>();
    const used = new Map<string, number>();
    for (const r of all) {
      for (const d of r.defs) {
        const k = fold(d.name);
        const list = byName.get(k) ?? [];
        list.push({ path: r.path, line: d.start, signature: d.signature });
        byName.set(k, list);
      }
      for (const ref of r.refs) used.set(ref.name, (used.get(ref.name) ?? 0) + 1);
      for (const imp of r.imports) for (const n of imp.names) used.set(n, (used.get(n) ?? 0) + 1);
    }
    const lines: string[] = [];
    let n = 0;
    for (const f of diff.files) {
      const added = new Set(f.addedLines);
      const rec = index.file(f.path);
      if (!rec || added.size === 0) continue;
      for (const d of rec.defs) {
        if (!added.has(d.start) || d.name.length < MIN_NAME) continue;
        if (n++ >= MAX_NEW_DEFS) break;
        const others = (byName.get(fold(d.name)) ?? []).filter(
          (o) => !(o.path === f.path && o.line === d.start),
        );
        const head = `new ${d.kind} \`${d.name}\` at ${f.path}:${d.start}`;
        const callers = used.get(d.name) ?? 0;
        const parts = [
          callers === 0
            ? "no caller, construction or import found in the index"
            : `${callers} use(s) in the index`,
        ];
        if (others.length > 0) {
          parts.push(
            `same-named definitions: ${others
              .slice(0, MAX_MATCHES)
              .map((o) => `${o.path}:${o.line} \`${o.signature}\``)
              .join("; ")}`,
          );
        }
        lines.push(`- ${head}: ${parts.join("; ")}`);
      }
    }
    const text = lines.join("\n");
    return text.length > RELATED_TEXT_CAP
      ? `${text.slice(0, RELATED_TEXT_CAP)}\n[truncated]`
      : text;
  } catch {
    // The index is an aid for an advisory reviewer; a failed index never fails the review.
    return "";
  }
}
