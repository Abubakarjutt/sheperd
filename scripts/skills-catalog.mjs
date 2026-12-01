#!/usr/bin/env node
// Regenerates packages/skills/src/catalog-data.ts from the official skill repos (design decision
// #48), with the GitHub CLI's API access: `node scripts/skills-catalog.mjs`. Review the diff,
// licence changes above all, before committing; rewire never fetches the catalog at runtime.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SOURCES = [
  { publisher: "anthropic", repo: "anthropics/skills", dirs: ["skills"] },
  { publisher: "openai", repo: "openai/skills", dirs: ["skills/.system", "skills/.curated"] },
];
const DESCRIPTION_MAX = 300;
/**
 * Skills not under an open licence get rewire's own one-line summary instead of an excerpt of their
 * text, and the terms a user accepts by installing them. Skills with no licence are left out.
 */
const FIGMA_TERMS = "https://www.figma.com/legal/developer-terms/";
const OWN_DESCRIPTIONS = {
  figma:
    "Work with Figma files and the Figma MCP server from an agent (rewire's summary; the skill's own text is under the Figma Developer Terms).",
  "figma-use": "Read and change Figma files through the Figma plugin API (rewire's summary).",
  "figma-implement-design": "Turn a Figma design into code that matches it (rewire's summary).",
  "figma-generate-design":
    "Create a design in Figma from a description or from code (rewire's summary).",
  "figma-generate-library": "Build a component library in Figma (rewire's summary).",
  "figma-create-new-file": "Create a new Figma file (rewire's summary).",
  "figma-create-design-system-rules":
    "Write design-system rules for agents from a Figma file (rewire's summary).",
  "figma-code-connect-components":
    "Connect Figma components to code components with Code Connect (rewire's summary).",
};

const gh = (path, jq) =>
  execFileSync("gh", ["api", path, ...(jq ? ["--jq", jq] : [])], { encoding: "utf8" }).trim();
const b64 = (path) => Buffer.from(gh(path, ".content"), "base64").toString("utf8");

function frontmatter(md, key) {
  const fm = /^---\n([\s\S]*?)\n---/.exec(md)?.[1] ?? "";
  const lines = fm.split("\n");
  const i = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (i < 0) return "";
  let v = lines[i].slice(key.length + 1).trim();
  if ([">", "|", ">-", "|-"].includes(v)) {
    const rest = [];
    for (let j = i + 1; j < lines.length && /^\s/.test(lines[j]); j++) rest.push(lines[j].trim());
    v = rest.join(" ");
  }
  return v.replace(/^["']|["']$/g, "");
}

function licence(text) {
  if (/Apache License/.test(text)) return "Apache-2.0";
  // The MIT text, with or without its title line (Notion's has only the copyright line).
  if (/MIT License|Permission is hereby granted, free of charge/.test(text)) return "MIT";
  if (/Figma Developer Terms/.test(text)) return "Figma Developer Terms";
  return "see LICENSE";
}

const entries = [];
const seen = new Set();
for (const { publisher, repo, dirs } of SOURCES) {
  for (const dir of dirs) {
    for (const name of gh(
      `repos/${repo}/contents/${dir}`,
      '.[] | select(.type=="dir") | .name',
    ).split("\n")) {
      if (!name) continue;
      const path = `${dir}/${name}`;
      let md = "";
      try {
        md = b64(`repos/${repo}/contents/${path}/SKILL.md`);
      } catch {
        continue; // not a skill
      }
      const skill = frontmatter(md, "name") || name;
      const id = `${publisher}/${skill}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const file = gh(
        `repos/${repo}/contents/${path}`,
        '[.[].name] | map(select(test("^LICEN";"i"))) | .[0] // ""',
      );
      let description = frontmatter(md, "description")
        // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (description.length > DESCRIPTION_MAX)
        description = `${description.slice(0, DESCRIPTION_MAX - 3).trimEnd()}…`;
      // No licence, no permission to copy or use it: not offered.
      if (!file) continue;
      const license = licence(b64(`repos/${repo}/contents/${path}/${file}`));
      const open = license === "Apache-2.0" || license === "MIT";
      if (!open && !OWN_DESCRIPTIONS[skill]) {
        throw new Error(
          `${id} is under ${license}: add a summary to OWN_DESCRIPTIONS, or leave it out`,
        );
      }
      entries.push({
        id,
        name: skill,
        publisher,
        repo,
        path,
        license,
        description: open ? description : OWN_DESCRIPTIONS[skill],
        ...(license === "Figma Developer Terms" ? { terms: FIGMA_TERMS, beta: true } : {}),
      });
      process.stderr.write(".");
    }
  }
}

const today = new Date().toISOString().slice(0, 10);
const out = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "packages",
  "skills",
  "src",
  "catalog-data.ts",
);
writeFileSync(
  out,
  `// Generated from github.com/anthropics/skills and github.com/openai/skills (${today}).
// Regenerate with scripts/skills-catalog.mjs; review licence changes before committing.

/** One skill rewire can install on request from its official repo (design decision #48). */
export type CatalogEntry = {
  /** \`<publisher>/<name>\`: two publishers ship a \`pdf\` and a \`skill-creator\`. */
  id: string;
  name: string;
  publisher: "anthropic" | "openai";
  /** GitHub \`owner/repo\`. */
  repo: string;
  /** The skill directory in that repo. */
  path: string;
  /** As its LICENSE file reads (SPDX id, or the vendor whose terms apply). */
  license: string;
  /**
   * The skill's own description (an excerpt, under its licence; see NOTICE), or rewire's own
   * summary when the skill is not under an open licence.
   */
  description: string;
  /** Terms a user accepts by installing it, shown before the install (a URL). */
  terms?: string;
  /** Its publisher calls it a beta that may change or be withdrawn. */
  beta?: true;
};

export const SKILL_CATALOG: readonly CatalogEntry[] = [
${entries.map((e) => `  ${JSON.stringify(e)},`).join("\n")}
];
`,
);
process.stderr.write(`\n${entries.length} skills written to ${out}\n`);
