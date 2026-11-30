import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Language, type Node, Parser, Query, type QueryMatch } from "web-tree-sitter";
import {
  type Assets,
  DEFAULT_ASSETS,
  type DocStyle,
  LANGUAGES,
  type LangId,
  RUNTIME_WASM,
  readGrammar,
} from "./languages.js";

/** A definition; lines are 1-based and inclusive. */
export type Def = {
  kind: string;
  name: string;
  /** The source line holding the name, trimmed, at most 200 characters. */
  signature: string;
  start: number;
  end: number;
  /** The doc comment's text (markers stripped), at most 1,000 characters. */
  doc?: string;
  /** The enclosing definition's name (a Go method's receiver type, a Rust impl's type). */
  parent?: string;
};

/** A call or construction site, by name; `enclosing` is the innermost definition around it. */
export type Ref = { name: string; line: number; enclosing?: string };

/**
 * One import statement. `names` are the imported names as the source module spells them;
 * `*` is the whole module (namespace import, `import x` in Python/Go, `require`, a wildcard),
 * `default` a default import.
 */
export type Import = { source: string; names: string[]; line: number };

export type Extracted = { defs: Def[]; refs: Ref[]; imports: Import[] };

export type ParseOutcome =
  | ({ ok: true; partial: boolean } & Extracted)
  | { ok: false; reason: string };

export const PARSE_TIMEOUT_MS = 2_000;
const MAX_DEFS = 5_000;
const MAX_REFS = 5_000;
const MAX_IMPORTS = 1_000;
const MAX_IMPORT_PARTS = 10_000;
const MAX_NAME = 200;
const MAX_SIGNATURE = 200;
const MAX_DOC = 1_000;
/** Kinds whose function members are methods. */
const CONTAINERS = new Set(["class", "interface", "impl", "trait", "struct", "record", "enum"]);
/** Nodes a definition sits inside whose doc comment precedes the wrapper, not the definition. */
const WRAPPERS = new Set(["export_statement", "type_declaration", "const_declaration"]);

type Loaded = { parser: Parser; query: Query; doc: DocStyle };

let runtime: Promise<void> | undefined;

/** Parses files and extracts definitions, references and imports. Synchronous per file. */
export class Extractor {
  /** How many parses ran (tests use it to prove unchanged files are not re-parsed). */
  parses = 0;

  private constructor(private readonly langs: Map<LangId, Loaded>) {}

  /** Loads every grammar, each verified against `SHA256SUMS` (refused with `binary_missing`). */
  static async create(opts: { assets?: Assets } = {}): Promise<Extractor> {
    const assets = opts.assets ?? DEFAULT_ASSETS;
    // Verify every pin (the runtime's too, on every create) before any wasm is loaded.
    const wasmBinary = readGrammar(assets, RUNTIME_WASM);
    const bytes = new Map(LANGUAGES.map((l) => [l.id, readGrammar(assets, l.grammar)] as const));
    // The verified runtime bytes, so web-tree-sitter never locates or reads a .wasm itself.
    runtime ??= Parser.init({ wasmBinary }).catch((e: unknown) => {
      runtime = undefined; // a failed init is retried, not cached
      throw e;
    });
    await runtime;
    const langs = new Map<LangId, Loaded>();
    const sources = new Map<string, string>();
    for (const l of LANGUAGES) {
      const language = await Language.load(bytes.get(l.id) as Uint8Array);
      const parser = new Parser();
      parser.setLanguage(language);
      let src = sources.get(l.query);
      if (src === undefined) {
        src = readFileSync(join(assets.queriesDir, l.query), "utf8");
        sources.set(l.query, src);
      }
      langs.set(l.id, { parser, query: new Query(language, src), doc: l.doc });
    }
    return new Extractor(langs);
  }

  /**
   * Never throws for file content: running past `timeoutMs` (default 2 s, parse plus query) is
   * `{ ok: false, reason }`; a syntax error is a `partial` result of what did parse.
   */
  parse(lang: LangId, text: string, opts: { timeoutMs?: number } = {}): ParseOutcome {
    const l = this.langs.get(lang);
    if (!l) return { ok: false, reason: `no grammar for ${lang}` };
    this.parses++;
    const deadline = performance.now() + (opts.timeoutMs ?? PARSE_TIMEOUT_MS);
    const expired = () => performance.now() > deadline;
    l.parser.reset();
    let tree: ReturnType<Parser["parse"]>;
    try {
      tree = l.parser.parse(text, null, { progressCallback: expired });
    } catch (e) {
      return { ok: false, reason: `parse failed: ${e instanceof Error ? e.message : String(e)}` };
    } finally {
      l.parser.reset();
    }
    if (!tree) return { ok: false, reason: "parse timed out" };
    try {
      const matches = l.query.matches(tree.rootNode, { progressCallback: expired });
      if (expired()) return { ok: false, reason: "parse timed out" };
      return { ok: true, partial: tree.rootNode.hasError, ...extract(matches, text, l.doc) };
    } catch (e) {
      return { ok: false, reason: `query failed: ${e instanceof Error ? e.message : String(e)}` };
    } finally {
      tree.delete();
    }
  }
}

const cap = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

type RawDef = {
  node: Node;
  name: Node;
  kind: string;
  receiver?: string;
  rank: number;
  def?: Def;
};

function extract(matches: QueryMatch[], text: string, docStyle: DocStyle): Extracted {
  const lines = text.split("\n");
  const byName = new Map<number, RawDef>();
  const refNodes: Node[] = [];
  const stmts = new Map<number, { node: Node; source?: string }>();
  const parts: { node: Node; part: string }[] = [];

  for (const m of matches) {
    const get = (n: string) => m.captures.find((c) => c.name === n)?.node;
    const defC = m.captures.find((c) => c.name.startsWith("def."));
    if (defC) {
      const name = get("name");
      if (!name) continue;
      const kind = defC.name.slice(4);
      const cand: RawDef = {
        node: defC.node,
        name,
        kind,
        receiver: get("receiver")?.text,
        rank: kind === "const" ? 0 : kind === "type" ? 1 : 2,
      };
      // Several patterns can match one name (an exported arrow function is a function and a
      // const; a decorated Python def is matched with and without its decorators).
      const prev = byName.get(name.id);
      if (!prev || better(cand, prev)) byName.set(name.id, cand);
      continue;
    }
    const stmt = get("import");
    if (stmt) {
      const s = stmts.get(stmt.id) ?? { node: stmt };
      const src = get("import.source");
      if (src && s.source === undefined) s.source = sourceText(src);
      stmts.set(stmt.id, s);
    }
    for (const c of m.captures) {
      if (c.name === "ref") {
        if (refNodes.length < MAX_REFS) refNodes.push(c.node);
      } else if (
        c.name === "import.name" ||
        c.name === "import.default" ||
        c.name === "import.star"
      ) {
        if (parts.length < MAX_IMPORT_PARTS) parts.push({ node: c.node, part: c.name });
      }
    }
  }

  // Nesting: sort by start, outer first; a stack of open definitions gives each its parent.
  const raws = [...byName.values()]
    .sort((a, b) => a.node.startIndex - b.node.startIndex || b.node.endIndex - a.node.endIndex)
    .slice(0, MAX_DEFS);
  const defs: Def[] = [];
  const stack: RawDef[] = [];
  for (const r of raws) {
    while (stack.length > 0 && (stack.at(-1) as RawDef).node.endIndex <= r.node.startIndex) {
      stack.pop();
    }
    const outer = stack.at(-1);
    let kind = r.kind;
    if (kind === "function" && outer?.def && CONTAINERS.has(outer.def.kind)) kind = "method";
    if (kind === "method" && r.name.text === "constructor" && docStyle === "jsdoc") {
      kind = "constructor";
    }
    const def: Def = {
      kind,
      name: cap(r.name.text, MAX_NAME),
      signature: signature(r, lines),
      start: r.node.startPosition.row + 1,
      end: r.node.endPosition.row + 1,
    };
    const doc = docFor(r.node, docStyle);
    if (doc) def.doc = doc;
    const parent = r.receiver ?? outer?.def?.name;
    if (parent !== undefined) def.parent = cap(parent, MAX_NAME);
    r.def = def;
    defs.push(def);
    stack.push(r);
  }

  // Enclosing definition of each reference: one sweep over defs and refs in start order.
  const refs: Ref[] = [];
  const seen = new Set<string>();
  const open: RawDef[] = [];
  let i = 0;
  for (const n of [...refNodes].sort((a, b) => a.startIndex - b.startIndex)) {
    while (i < raws.length && (raws[i] as RawDef).node.startIndex <= n.startIndex) {
      const d = raws[i] as RawDef;
      while (open.length > 0 && (open.at(-1) as RawDef).node.endIndex <= d.node.startIndex) {
        open.pop();
      }
      open.push(d);
      i++;
    }
    while (open.length > 0 && (open.at(-1) as RawDef).node.endIndex <= n.startIndex) open.pop();
    const ref: Ref = { name: cap(n.text, MAX_NAME), line: n.startPosition.row + 1 };
    const enc = open.at(-1)?.def?.name;
    if (enc !== undefined) ref.enclosing = enc;
    const key = `${ref.name}\0${ref.line}\0${ref.enclosing ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(ref);
  }

  // Imports: statements with a source; names are assigned to the innermost statement around them.
  const list = [...stmts.values()]
    .filter((s): s is { node: Node; source: string } => s.source !== undefined)
    .sort((a, b) => a.node.startIndex - b.node.startIndex)
    .slice(0, MAX_IMPORTS);
  const names = new Map<number, { at: number; name: string }[]>();
  for (const p of parts) {
    let best: Node | undefined;
    for (const s of list) {
      if (s.node.startIndex <= p.node.startIndex && p.node.endIndex <= s.node.endIndex) {
        if (!best || s.node.endIndex - s.node.startIndex < best.endIndex - best.startIndex) {
          best = s.node;
        }
      }
    }
    if (!best) continue;
    const name =
      p.part === "import.star" ? "*" : p.part === "import.default" ? "default" : p.node.text;
    const arr = names.get(best.id) ?? [];
    arr.push({ at: p.node.startIndex, name: cap(name, MAX_NAME) });
    names.set(best.id, arr);
  }
  const imports: Import[] = list.map((s) => ({
    source: cap(s.source, MAX_SIGNATURE),
    names: [
      ...new Set((names.get(s.node.id) ?? []).sort((a, b) => a.at - b.at).map((x) => x.name)),
    ],
    line: s.node.startPosition.row + 1,
  }));

  return { defs, refs, imports };
}

function better(a: RawDef, b: RawDef): boolean {
  if (a.rank !== b.rank) return a.rank > b.rank;
  return a.node.endIndex - a.node.startIndex > b.node.endIndex - b.node.startIndex;
}

function sourceText(n: Node): string {
  return n.text.replace(/\s+/g, " ").trim();
}

/** The line holding the name; a long (minified) line is cut from the definition's start. */
function signature(r: RawDef, lines: string[]): string {
  const row = r.name.startPosition.row;
  const text = lines[row] ?? "";
  if (text.length <= MAX_SIGNATURE) return text.trim();
  const from = r.node.startPosition.row === row ? r.node.startPosition.column : 0;
  return cap(text.slice(from).trim(), MAX_SIGNATURE);
}

function docFor(node: Node, style: DocStyle): string | undefined {
  if (style === "docstring") return docstring(node);
  // The definition itself, then the wrappers it is the first named child of.
  let anchor: Node | null = node;
  while (anchor) {
    const doc = style === "jsdoc" ? jsdoc(anchor) : slashes(anchor, style);
    if (doc !== undefined) return doc;
    const parent: Node | null = anchor.parent;
    if (!parent || !WRAPPERS.has(parent.type) || parent.firstNamedChild?.id !== anchor.id) break;
    anchor = parent;
  }
  return undefined;
}

const adjacent = (comment: Node, next: Node) =>
  comment.endPosition.row >= next.startPosition.row - 1;

function jsdoc(anchor: Node): string | undefined {
  const prev = anchor.previousNamedSibling;
  if (!prev || (prev.type !== "comment" && prev.type !== "block_comment")) return undefined;
  const t = prev.text;
  if (!t.startsWith("/**") || t.startsWith("/**/") || !adjacent(prev, anchor)) return undefined;
  return clean(
    t
      .slice(3, t.endsWith("*/") ? -2 : undefined)
      .split("\n")
      .map((l) => l.replace(/^\s*\*? ?/, "")),
  );
}

/** Go `//` comments, or Rust `///` / `/** *\/` outer doc comments (attributes skipped). */
function slashes(anchor: Node, style: DocStyle): string | undefined {
  const out: string[] = [];
  let next = anchor;
  let prev = anchor.previousNamedSibling;
  while (prev && adjacent(prev, next)) {
    const t = prev.text.trimEnd();
    if (style === "rustdoc" && prev.type === "attribute_item") {
      // skip: #[derive(..)] sits between a doc comment and its item
    } else if (style === "rustdoc" && t.startsWith("///") && !t.startsWith("////")) {
      out.unshift(t.slice(3).replace(/^ /, ""));
    } else if (style === "rustdoc" && t.startsWith("/**") && !t.startsWith("/**/")) {
      out.unshift(
        ...t
          .slice(3, -2)
          .split("\n")
          .map((l) => l.replace(/^\s*\*? ?/, "")),
      );
    } else if (style === "line-slashes" && prev.type === "comment" && t.startsWith("//")) {
      out.unshift(t.slice(2).replace(/^ /, ""));
    } else break;
    next = prev;
    prev = prev.previousNamedSibling;
  }
  return out.length > 0 ? clean(out) : undefined;
}

function docstring(node: Node): string | undefined {
  const target = node.type === "decorated_definition" ? node.childForFieldName("definition") : node;
  let first = target?.childForFieldName("body")?.firstNamedChild ?? null;
  while (first && first.type === "comment") first = first.nextNamedSibling;
  if (first?.type !== "expression_statement") return undefined;
  const str = first.firstNamedChild;
  if (str?.type !== "string") return undefined;
  const body = str.namedChildren
    .filter((c): c is Node => c !== null && c.type === "string_content")
    .map((c) => c.text)
    .join("");
  // inspect.cleandoc: the first line as is, the rest dedented by their common indentation.
  const [head = "", ...rest] = body.split("\n");
  const indents = rest.filter((l) => l.trim() !== "").map((l) => /^\s*/.exec(l)?.[0].length ?? 0);
  let indent = indents.length > 0 ? Number.POSITIVE_INFINITY : 0;
  for (const n of indents) if (n < indent) indent = n;
  return clean([head.trim(), ...rest.map((l) => l.slice(indent))]);
}

function clean(lines: string[]): string | undefined {
  const ls = lines.map((l) => l.trimEnd());
  while (ls.length > 0 && ls[0]?.trim() === "") ls.shift();
  while (ls.length > 0 && ls.at(-1)?.trim() === "") ls.pop();
  const s = ls
    .map((l, i) => (i === 0 ? l.trim() : l))
    .join("\n")
    .trim();
  return s === "" ? undefined : cap(s, MAX_DOC);
}
