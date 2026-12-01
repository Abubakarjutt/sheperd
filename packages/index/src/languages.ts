import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { assetRoot, BUNDLE_VERSION, RewireError } from "@rewire/core";

export type LangId = "typescript" | "tsx" | "javascript" | "python" | "go" | "rust" | "java";

/** How a definition's doc comment is found. */
export type DocStyle =
  /** A `/** ... *\/` block comment directly before the definition (JSDoc, Javadoc). */
  | "jsdoc"
  /** `//` line comments directly before (Go). */
  | "line-slashes"
  /** `///` or `/** *\/` outer doc comments directly before, attributes skipped (Rust). */
  | "rustdoc"
  /** A string literal as the first statement of the body (Python). */
  | "docstring";

export type LangSpec = {
  id: LangId;
  extensions: string[];
  grammar: string;
  query: string;
  doc: DocStyle;
};

export const LANGUAGES: readonly LangSpec[] = [
  {
    id: "typescript",
    extensions: [".ts", ".mts", ".cts"],
    grammar: "tree-sitter-typescript.wasm",
    query: "typescript.scm",
    doc: "jsdoc",
  },
  {
    id: "tsx",
    extensions: [".tsx"],
    grammar: "tree-sitter-tsx.wasm",
    query: "typescript.scm",
    doc: "jsdoc",
  },
  {
    id: "javascript",
    extensions: [".js", ".jsx", ".mjs", ".cjs"],
    grammar: "tree-sitter-javascript.wasm",
    query: "javascript.scm",
    doc: "jsdoc",
  },
  {
    id: "python",
    extensions: [".py", ".pyi"],
    grammar: "tree-sitter-python.wasm",
    query: "python.scm",
    doc: "docstring",
  },
  {
    id: "go",
    extensions: [".go"],
    grammar: "tree-sitter-go.wasm",
    query: "go.scm",
    doc: "line-slashes",
  },
  {
    id: "rust",
    extensions: [".rs"],
    grammar: "tree-sitter-rust.wasm",
    query: "rust.scm",
    doc: "rustdoc",
  },
  {
    id: "java",
    extensions: [".java"],
    grammar: "tree-sitter-java.wasm",
    query: "java.scm",
    doc: "jsdoc",
  },
];

const BY_EXT = new Map(LANGUAGES.flatMap((l) => l.extensions.map((e) => [e, l] as const)));

export function langSpec(id: LangId): LangSpec {
  const l = LANGUAGES.find((x) => x.id === id);
  if (!l) throw new Error(`unknown language ${id}`);
  return l;
}

/** The language of a path by extension, or undefined (no outline; still listed). */
export function langForPath(path: string): LangId | undefined {
  return BY_EXT.get(extname(path).toLowerCase())?.id;
}

export type Assets = { grammarsDir: string; queriesDir: string };

/**
 * The package's `grammars/` and `queries/` for a module directly in its dist/ (`moduleUrl`):
 * the package directory from source, `assets/index/` next to dist/ in the shepherd-ai bundle
 * (scripts/npm/build.mjs copies them there).
 */
export function assetsFor(moduleUrl: string, bundleVersion = BUNDLE_VERSION): Assets {
  const root = assetRoot("index", moduleUrl, bundleVersion);
  return { grammarsDir: join(root, "grammars"), queriesDir: join(root, "queries") };
}

/** Where the pinned grammars and the queries live (the package's `grammars/` and `queries/`). */
export const DEFAULT_ASSETS: Assets = assetsFor(import.meta.url);

/**
 * The Tree-sitter runtime (web-tree-sitter's own `.wasm`), vendored next to the grammars and
 * pinned in the same `SHA256SUMS`: `Parser.init` gets its verified bytes, never a file it finds.
 */
export const RUNTIME_WASM = "web-tree-sitter.wasm";

/** `SHA256SUMS` (`<hex>  <file>` per line) as a map. */
export function readSums(grammarsDir: string): Map<string, string> {
  const sums = new Map<string, string>();
  let text: string;
  try {
    text = readFileSync(join(grammarsDir, "SHA256SUMS"), "utf8");
  } catch (e) {
    throw integrity(`has no readable SHA256SUMS: ${e instanceof Error ? e.message : String(e)}`);
  }
  for (const line of text.split("\n")) {
    const m = /^([0-9a-f]{64}) [ *]?(\S+)$/.exec(line.trim());
    if (m) sums.set(m[2] as string, m[1] as string);
  }
  return sums;
}

/**
 * The grammar's bytes, refused unless they match the pinned sha256. Reuses the sandbox binary
 * pin's code (`binary_missing`): both are shipped native-ish artifacts that must be byte-exact.
 */
export function readGrammar(assets: Assets, file: string): Uint8Array {
  const want = readSums(assets.grammarsDir).get(file);
  if (!want) throw integrity(`has no pinned sha256 for ${file}`);
  let bytes: Buffer;
  try {
    bytes = readFileSync(join(assets.grammarsDir, file));
  } catch (e) {
    throw integrity(`cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const got = createHash("sha256").update(bytes).digest("hex");
  if (got !== want) throw integrity(`${file} sha256 ${got} does not match the pinned ${want}`);
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function integrity(why: string): RewireError {
  return new RewireError(
    "binary_missing",
    `the code index grammar set ${why}`,
    "reinstall shepherd-ai; the Tree-sitter grammars must match the pinned SHA256SUMS",
  );
}

/** A digest of the grammar pins and queries: a change rebuilds the index. */
export function assetsDigest(assets: Assets): string {
  const h = createHash("sha256");
  try {
    h.update(readFileSync(join(assets.grammarsDir, "SHA256SUMS")));
  } catch {
    h.update("no-sums");
  }
  for (const q of [...new Set(LANGUAGES.map((l) => l.query))].sort()) {
    try {
      h.update(q).update(readFileSync(join(assets.queriesDir, q)));
    } catch {
      h.update(`${q}:missing`);
    }
  }
  return h.digest("hex").slice(0, 16);
}
