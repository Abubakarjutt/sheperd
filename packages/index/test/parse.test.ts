import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { langForPath } from "../src/languages.js";
import { Extractor, type ParseOutcome } from "../src/parse.js";

const FIX = join(import.meta.dirname, "fixtures", "langs");

let ex: Extractor;
beforeAll(async () => {
  ex = await Extractor.create();
});

function parseFixture(name: string): Extract<ParseOutcome, { ok: true }> {
  const lang = langForPath(name);
  if (!lang) throw new Error(`no language for ${name}`);
  const out = ex.parse(lang, readFileSync(join(FIX, name), "utf8"));
  if (!out.ok) throw new Error(`parse failed: ${out.reason}`);
  return out;
}

/** `kind name [parent]` per def, in source order. */
const shape = (o: Extract<ParseOutcome, { ok: true }>) =>
  o.defs.map((d) => [d.kind, d.name, d.parent].filter((x) => x !== undefined).join(" "));
const refNames = (o: Extract<ParseOutcome, { ok: true }>) => o.refs.map((r) => r.name);

describe("languages", () => {
  it("maps extensions", () => {
    expect(langForPath("a/b.ts")).toBe("typescript");
    expect(langForPath("a/b.mts")).toBe("typescript");
    expect(langForPath("a/b.tsx")).toBe("tsx");
    expect(langForPath("a/b.js")).toBe("javascript");
    expect(langForPath("a/b.jsx")).toBe("javascript");
    expect(langForPath("a/b.cjs")).toBe("javascript");
    expect(langForPath("a/b.py")).toBe("python");
    expect(langForPath("a/b.go")).toBe("go");
    expect(langForPath("a/b.rs")).toBe("rust");
    expect(langForPath("a/B.java")).toBe("java");
    expect(langForPath("a/b.d.ts")).toBe("typescript");
    expect(langForPath("README.md")).toBeUndefined();
    expect(langForPath("Makefile")).toBeUndefined();
  });
});

describe("TypeScript", () => {
  it("extracts defs with kinds, nesting, docs and spans", () => {
    const o = parseFixture("sample.ts");
    expect(shape(o)).toEqual([
      "function add",
      "function helper",
      "interface Shape",
      "method area Shape",
      "type Id",
      "enum Color",
      "const LIMIT",
      "function double",
      "class Circle",
      "constructor constructor Circle",
      "method area Circle",
      "method make Circle",
      "module Inner",
      "function nested Inner",
    ]);
    const add = o.defs.find((d) => d.name === "add");
    expect(add).toMatchObject({
      start: 10,
      end: 12,
      signature: "export function add(x: number, y: number): number {",
      doc: "Adds two numbers.\nSecond line.",
    });
    expect(o.defs.find((d) => d.name === "Shape")?.doc).toBe("A shape.");
    expect(o.defs.find((d) => d.name === "area" && d.parent === "Circle")?.doc).toBe("The area.");
    expect(o.defs.find((d) => d.name === "helper")?.doc).toBeUndefined();
    expect(o.partial).toBe(false);
  });

  it("extracts calls with enclosing symbols", () => {
    const o = parseFixture("sample.ts");
    expect(o.refs).toContainEqual({ name: "helper", line: 11, enclosing: "add" });
    expect(o.refs).toContainEqual({ name: "abs", line: 15, enclosing: "helper" });
    expect(o.refs).toContainEqual({ name: "compute", line: 39, enclosing: "area" });
    expect(o.refs).toContainEqual({ name: "Circle", line: 43, enclosing: "make" });
    expect(o.refs).toContainEqual({ name: "add", line: 32, enclosing: "double" });
    expect(o.refs).toContainEqual({ name: "readFile", line: 49, enclosing: "nested" });
  });

  it("extracts imports and re-exports", () => {
    const o = parseFixture("sample.ts");
    expect(o.imports).toEqual([
      { source: "node:fs/promises", names: ["readFile"], line: 1 },
      { source: "node:path", names: ["*"], line: 2 },
      { source: "./other.js", names: ["default", "a"], line: 3 },
      { source: "./re.js", names: ["reexported"], line: 4 },
    ]);
  });

  it("parses TSX", () => {
    const o = parseFixture("comp.tsx");
    expect(shape(o)).toEqual(["function Button", "function Card"]);
    expect(o.defs[0]?.doc).toBe("A button.");
    expect(refNames(o)).toEqual(expect.arrayContaining(["track", "render"]));
    expect(o.imports).toEqual([{ source: "react", names: ["default"], line: 1 }]);
  });
});

describe("JavaScript", () => {
  it("extracts defs, calls, imports and require()", () => {
    const o = parseFixture("sample.js");
    expect(shape(o)).toEqual([
      "function greet",
      "class Greeter",
      "method hello Greeter",
      "function arrow",
    ]);
    expect(o.defs[0]?.doc).toBe("Greets.");
    expect(o.refs).toContainEqual({ name: "format", line: 6, enclosing: "greet" });
    expect(o.refs).toContainEqual({ name: "greet", line: 11, enclosing: "hello" });
    expect(o.imports).toEqual([
      { source: "fs", names: ["*"], line: 1 },
      { source: "./x.mjs", names: ["x"], line: 2 },
    ]);
  });

  it("parses JSX in .jsx files", () => {
    const o = parseFixture("view.jsx");
    expect(shape(o)).toEqual(["function View"]);
    expect(refNames(o)).toContain("label");
    expect(o.partial).toBe(false);
  });
});

describe("Python", () => {
  it("extracts defs, docstrings, calls and imports", () => {
    const o = parseFixture("sample.py");
    expect(shape(o)).toEqual([
      "function top",
      "class Base",
      "method method Base",
      "class Nested Base",
      "method deep Nested",
      "function decorated",
    ]);
    expect(o.defs[0]?.doc).toBe("Top-level function.\n\nMore text.");
    expect(o.defs[1]?.doc).toBe("A base class.");
    expect(o.defs.find((d) => d.name === "decorated")?.start).toBe(26);
    expect(o.refs).toContainEqual({ name: "helper", line: 11, enclosing: "top" });
    expect(o.refs).toContainEqual({ name: "other", line: 18, enclosing: "method" });
    expect(o.refs).toContainEqual({ name: "join", line: 19, enclosing: "method" });
    expect(o.imports).toEqual([
      { source: "os", names: ["*"], line: 1 },
      { source: "collections", names: ["OrderedDict", "defaultdict"], line: 2 },
      { source: ".", names: ["sibling"], line: 3 },
    ]);
  });
});

describe("Go", () => {
  it("extracts funcs, receiver methods, types, consts, docs and imports", () => {
    const o = parseFixture("sample.go");
    expect(shape(o)).toEqual([
      "function Add",
      "struct Point",
      "interface Shape",
      "method Area Point",
      "const Max",
    ]);
    expect(o.defs[0]?.doc).toBe("Add adds two ints.\nIt is simple.");
    expect(o.defs.find((d) => d.name === "Area")?.doc).toBe("Area of a point.");
    expect(o.refs).toContainEqual({ name: "helper", line: 11, enclosing: "Add" });
    expect(o.refs).toContainEqual({ name: "Println", line: 25, enclosing: "Area" });
    expect(o.refs).toContainEqual({ name: "ToUpper", line: 25, enclosing: "Area" });
    expect(o.imports).toEqual([
      { source: "fmt", names: ["*"], line: 4 },
      { source: "strings", names: ["*"], line: 5 },
    ]);
  });
});

describe("Rust", () => {
  it("extracts fns, structs, enums, traits, impl methods, docs and uses", () => {
    const o = parseFixture("sample.rs");
    expect(shape(o)).toEqual([
      "function add",
      "struct Point",
      "enum Kind",
      "trait Shape",
      "method area Shape",
      "impl Point",
      "method area Point",
      "impl Point",
      "method new Point",
      "const MAX",
      "type Alias",
      "module inner",
      "function hidden inner",
    ]);
    expect(o.defs[0]?.doc).toBe("Adds numbers.\nSecond line.");
    expect(o.defs[1]?.doc).toBe("A point.");
    expect(o.defs.find((d) => d.name === "area" && d.parent === "Point")?.doc).toBe("Area.");
    expect(o.refs).toContainEqual({ name: "helper", line: 7, enclosing: "add" });
    expect(o.refs).toContainEqual({ name: "compute", line: 27, enclosing: "area" });
    expect(o.refs).toContainEqual({ name: "new", line: 33, enclosing: "new" });
    expect(o.refs).toContainEqual({ name: "println", line: 34, enclosing: "new" });
    expect(o.imports).toEqual([
      { source: "std::collections::HashMap", names: ["HashMap"], line: 1 },
      { source: "crate::util::{self, helper as h}", names: ["helper"], line: 2 },
    ]);
  });
});

describe("Java", () => {
  it("extracts classes, methods, constructors, enums, interfaces, records and imports", () => {
    const o = parseFixture("Sample.java");
    expect(shape(o)).toEqual([
      "class Sample",
      "method compute Sample",
      "constructor Sample Sample",
      "enum Mode Sample",
      "class Inner Sample",
      "method run Inner",
      "interface Shape",
      "method area Shape",
      "record Pair",
    ]);
    expect(o.defs[0]?.doc).toBe("A sample class.");
    expect(o.defs[1]?.doc).toBe("Computes.");
    expect(o.refs).toContainEqual({ name: "helper", line: 11, enclosing: "compute" });
    expect(o.refs).toContainEqual({ name: "other", line: 11, enclosing: "compute" });
    expect(o.refs).toContainEqual({ name: "Thing", line: 15, enclosing: "Sample" });
    expect(o.imports).toEqual([
      { source: "java.util.List", names: ["List"], line: 3 },
      { source: "java.lang.Math.abs", names: ["abs"], line: 4 },
      { source: "java.io", names: ["*"], line: 5 },
    ]);
  });
});

describe("robustness", () => {
  it("a parse error yields a partial record, never a throw", () => {
    const out = ex.parse("typescript", "export function ok() {}\nfunction broken( {\nclass C {");
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.partial).toBe(true);
    expect(out.defs.map((d) => d.name)).toContain("ok");
  });

  it("deeply nested input finishes in bounded time", () => {
    const depth = 20_000;
    const src = `const x = ${"[".repeat(depth)}${"]".repeat(depth)};\nfunction after() {}\n`;
    const t0 = performance.now();
    const out = ex.parse("javascript", src);
    expect(performance.now() - t0).toBeLessThan(5_000);
    if (out.ok) expect(out.defs.length).toBeLessThan(10);
    else expect(out.reason).toMatch(/time|nest|size/);
  });

  it("a parse over its time budget is cancelled with a reason", () => {
    const src = Array.from({ length: 20_000 }, (_, i) => `function f${i}(a){return g(a)}`).join(
      ";",
    );
    const t0 = performance.now();
    const out = ex.parse("javascript", src, { timeoutMs: 1 });
    expect(performance.now() - t0).toBeLessThan(2_000);
    expect(out).toEqual({ ok: false, reason: expect.stringMatching(/timed out/) });
  });

  it("a long minified line is parsed or skipped quickly", () => {
    const src = Array.from({ length: 30_000 }, (_, i) => `var a${i}=b(${i})`).join(";");
    expect(src.length).toBeGreaterThan(400_000);
    const t0 = performance.now();
    const out = ex.parse("javascript", src);
    expect(performance.now() - t0).toBeLessThan(5_000);
    if (out.ok) {
      // signatures are capped, so a one-line file cannot blow up a record
      for (const d of out.defs) expect(d.signature.length).toBeLessThanOrEqual(200);
      expect(out.refs.length).toBeLessThanOrEqual(5_000);
    }
  });

  it("keeps hostile names and comments as data (sanitizing is the tools' job) but caps them", () => {
    const out = ex.parse("typescript", `/** \u001b[31mred ${"x".repeat(5000)} */\nfunction f() {}`);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.defs[0]?.doc?.length).toBeLessThanOrEqual(1000);
  });

  it("a docstring of 200k lines still yields a record", () => {
    const src = `def f():\n    """${"\n    x".repeat(200_000)}\n    """\n    pass\n`;
    const out = ex.parse("python", src, { timeoutMs: 10_000 });
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.defs.map((d) => d.name)).toEqual(["f"]);
  });

  it("require() is an import, not a reference", () => {
    const out = ex.parse("javascript", 'const a = require("a");\nfoo();\n');
    expect(out.ok && out.refs.map((r) => r.name)).toEqual(["foo"]);
  });

  it("counts parses", () => {
    const before = ex.parses;
    ex.parse("python", "def a(): pass");
    expect(ex.parses).toBe(before + 1);
  });
});
