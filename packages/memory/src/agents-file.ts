import { createHash } from "node:crypto";
import { redact, stripControls } from "@rewire/core";

/**
 * The AGENTS.md format rewire reads and keeps (design decision #50). Everything outside the
 * learned section is the user's own text, never rewritten byte for byte. The learned section is
 * the part rewire adds to and removes from as it learns the user's conventions and taste:
 *
 *   <!-- rewire:learned -->
 *   ## Learned by rewire
 *
 *   - Prefer small, focused commits (from: you, 2026-12-01)
 *   <!-- /rewire:learned -->
 */

export const LEARNED_OPEN = "<!-- rewire:learned -->";
export const LEARNED_CLOSE = "<!-- /rewire:learned -->";
const HEADING = "## Learned by rewire";

/** At most this many learned items per file: past it, a new item is refused, never evicted. */
export const MAX_LEARNED = 50;
/** A learned item's text, in code points, after cleaning. */
export const ITEM_MAX = 200;

export type LearnedItem = {
  /** 8 hex chars of the sha256 of the item's text: what `/forget` takes. */
  id: string;
  text: string;
  /** YYYY-MM-DD, or "" for an item a person wrote into the section by hand. */
  date: string;
};

export type AgentsDoc = {
  /** The user's text before the learned section (the whole file when there is none). */
  before: string;
  learned: LearnedItem[];
  /** The user's text after the learned section. */
  after: string;
  hasSection: boolean;
};

const ITEM_RE = /^- (.*?)(?: \(from: you, (\d{4}-\d{2}-\d{2})\))?\s*$/;

export const itemId = (text: string): string =>
  createHash("sha256").update(text.toLowerCase()).digest("hex").slice(0, 8);

/** Splits a file into the user's text and the learned items. An absent file is "". */
export function parseAgents(text: string): AgentsDoc {
  const open = text.indexOf(LEARNED_OPEN);
  const close = open < 0 ? -1 : text.indexOf(LEARNED_CLOSE, open + LEARNED_OPEN.length);
  if (open < 0 || close < 0) return { before: text, learned: [], after: "", hasSection: false };
  const inner = text.slice(open + LEARNED_OPEN.length, close);
  const learned: LearnedItem[] = [];
  const seen = new Set<string>();
  for (const line of inner.split("\n")) {
    const m = ITEM_RE.exec(line.trim());
    const body = m?.[1] === undefined ? "" : cleanItem(m[1]);
    if (body === "") continue;
    const id = itemId(body);
    if (seen.has(id)) continue;
    seen.add(id);
    learned.push({ id, text: body, date: m?.[2] ?? "" });
  }
  return {
    before: text.slice(0, open),
    learned,
    after: text.slice(close + LEARNED_CLOSE.length),
    hasSection: true,
  };
}

/**
 * The file text for `doc`. The user's text is kept as it was; a file that had no section gets one
 * at its end. With no learned items left the section is removed again (and the file is "" when the
 * user wrote nothing either).
 */
export function renderAgents(doc: AgentsDoc): string {
  if (doc.learned.length === 0) {
    if (!doc.hasSection) return doc.before;
    const parts = [doc.before.replace(/\s+$/, ""), doc.after.replace(/^\s+|\s+$/g, "")].filter(
      (p) => p !== "",
    );
    return parts.length === 0 ? "" : `${parts.join("\n\n")}\n`;
  }
  const items = doc.learned
    .map((i) => `- ${i.text}${i.date ? ` (from: you, ${i.date})` : ""}`)
    .join("\n");
  const section = `${LEARNED_OPEN}\n${HEADING}\n\n${items}\n${LEARNED_CLOSE}`;
  if (doc.hasSection) return `${doc.before}${section}${doc.after}`;
  const user = doc.before.replace(/\n*$/, "");
  return user === "" ? `${section}\n` : `${user}\n\n${section}\n`;
}

/**
 * One line of plain text: no control or invisible characters, no comment markers (which could end
 * the section), secrets redacted, at most ITEM_MAX code points. "" when nothing is left.
 */
export function cleanItem(text: string): string {
  const one = redact(stripControls(text.replace(/[\r\n]+/g, " ")))
    .replace(/<!--|-->/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[-*]\s+/, "");
  const cps = [...one];
  return cps.length > ITEM_MAX
    ? `${cps
        .slice(0, ITEM_MAX - 1)
        .join("")
        .trimEnd()}…`
    : one;
}

/**
 * Notes that would loosen verification are never learned: rewire's checks are not a preference.
 * The prompt already says notes never override the gates; this keeps such a note out of the file.
 */
const LOOSENING =
  /\b(skip|skipping|disable|disabling|bypass|ignore|ignoring|turn off|weaken|silence|suppress|don'?t run|do not run|no need (?:to|for))\b[^.]{0,60}\b(tests?|gates?|lint(?:er|ing)?|reviews?|reviewers?|verif\w*|checks?|hooks?|semgrep|gitleaks|type ?checks?|tsc|audit|ci)\b|--no-verify|@ts-(?:ignore|nocheck|expect-error)|eslint-disable|biome-ignore/i;

export const loosensVerification = (text: string): boolean => LOOSENING.test(text);

export type Change = { op: "add"; text: string } | { op: "remove"; id: string };

export type ChangeResult = {
  doc: AgentsDoc;
  added: LearnedItem[];
  removed: LearnedItem[];
  refused: Array<{ text: string; why: string }>;
};

/** Applies adds (deduplicated, capped, never loosening) and removes (by id) to `doc`. */
export function applyChanges(doc: AgentsDoc, changes: Change[], today: string): ChangeResult {
  const learned = [...doc.learned];
  const added: LearnedItem[] = [];
  const removed: LearnedItem[] = [];
  const refused: Array<{ text: string; why: string }> = [];
  for (const c of changes) {
    if (c.op === "remove") {
      const at = learned.findIndex((i) => i.id === c.id);
      if (at >= 0) removed.push(...learned.splice(at, 1));
      continue;
    }
    const text = cleanItem(c.text);
    if (text === "") continue;
    if (loosensVerification(text)) {
      refused.push({ text, why: "it would loosen rewire's checks, which notes never do" });
      continue;
    }
    const id = itemId(text);
    if (learned.some((i) => i.id === id)) continue;
    if (learned.length >= MAX_LEARNED) {
      refused.push({ text, why: `the file already holds ${MAX_LEARNED} learned notes` });
      continue;
    }
    const item = { id, text, date: today };
    learned.push(item);
    added.push(item);
  }
  return { doc: { ...doc, learned }, added, removed, refused };
}
