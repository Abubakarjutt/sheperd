import { type CatalogEntry, SKILL_CATALOG } from "./catalog-data.js";
import type { Skill } from "./discover.js";

/**
 * One result of a skill search (design decision #48): a skill already here (installed by the
 * user, from `~/.claude/skills`, or in the repo), or one the catalog can install.
 */
export type SkillHit =
  | { kind: "here"; skill: Skill; on: boolean }
  | { kind: "catalog"; entry: CatalogEntry };

const tier = (q: string, name: string, description: string): number => {
  if (q === "") return 4;
  const n = name.toLowerCase();
  if (n === q) return 0;
  if (n.startsWith(q)) return 1;
  if (n.includes(q)) return 2;
  if (description.toLowerCase().includes(q)) return 3;
  return -1;
};

/**
 * Skills matching `query` (case-insensitive: the name, then the description; empty matches all):
 * the ones here first (on before off), then the catalog's, best match first, then by name. A
 * catalog skill with the name of one here is left out: installing it would collide.
 */
export function searchSkills(
  query: string,
  here: readonly Skill[],
  on: ReadonlySet<string>,
  catalog: readonly CatalogEntry[] = SKILL_CATALOG,
): SkillHit[] {
  const q = query.trim().toLowerCase();
  const names = new Set(here.map((s) => s.name));
  const scored: Array<{ hit: SkillHit; t: number; group: number; name: string }> = [];
  for (const skill of here) {
    if (skill.shadowed) continue;
    const t = tier(q, skill.name, skill.description);
    if (t < 0) continue;
    const isOn = on.has(skill.name);
    scored.push({
      hit: { kind: "here", skill, on: isOn },
      t,
      group: isOn ? 0 : 1,
      name: skill.name,
    });
  }
  for (const entry of catalog) {
    if (names.has(entry.name)) continue;
    const t = tier(q, entry.name, entry.description);
    if (t < 0) continue;
    scored.push({ hit: { kind: "catalog", entry }, t, group: 2, name: entry.id });
  }
  return scored
    .sort(
      (a, b) => a.group - b.group || a.t - b.t || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    )
    .map((s) => s.hit);
}
