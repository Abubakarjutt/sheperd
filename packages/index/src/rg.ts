/**
 * What every sandboxed rg search covers: hidden files too (`.github/**`, `.eslintrc.json`),
 * never `.git`, and no `.ignore`/`.rgignore` or `--ignore-file` rules, which a model could
 * write to hide files. `.gitignore` rules still apply (they are protected config).
 */
export const RG_SCOPE_ARGS: readonly string[] = [
  "--hidden",
  "--glob",
  "!.git",
  "--no-ignore-dot",
  "--no-ignore-files",
];

const RG_DENIED =
  /^rg: (.+): (?:Operation not permitted \(os error 1\)|Permission denied \(os error 13\))$/;

/**
 * The paths rg could not open, when every line of its stderr is such a refusal; else undefined.
 * On macOS the sandbox refuses a read-denied path (`.env*`) at open, and rg then exits 2 although
 * it searched everything else. Any other message (a bad regex, an I/O error) is a real failure.
 */
export function rgDeniedOnly(stderr: string): string[] | undefined {
  const lines = stderr.split("\n").filter((l) => l.trim() !== "");
  if (lines.length === 0) return undefined;
  const paths: string[] = [];
  for (const l of lines) {
    const m = RG_DENIED.exec(l);
    if (!m?.[1]) return undefined;
    paths.push(m[1].replace(/^\.\//, ""));
  }
  return [...new Set(paths)].sort();
}
