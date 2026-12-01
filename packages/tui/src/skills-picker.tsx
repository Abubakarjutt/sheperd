import type { Skill, SkillHit, StagedSkill } from "@rewire/skills";
import { Box, useInput } from "ink";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { fit, fitStart } from "./fit.js";
import { ListPicker, type ListPickerItem, moveSelection } from "./list-picker.js";
import { Safe } from "./safe.js";
import { theme } from "./theme.js";
import { listSkillFiles, SHADOWED_LABEL, type SkillFile } from "./trust-prompt.js";
import { useColumns } from "./use-columns.js";

/** The subset of the app's `SkillsInfo` the list needs. */
export type SkillsListInfo = { found: Skill[]; active: Skill[]; pendingRepo: Skill[] };

export const SKILLS_TITLE = "Skills";
export const REVIEW_ROW = "Review pending repo skills";
/** A skill's state as the list shows it. */
export const SKILL_STATE = {
  active: "active",
  pending: "pending trust",
  trustedLater: "trusted; takes effect in a new session (/clear)",
  shadowed: "shadowed",
  notTrusted: "not trusted",
} as const;
/** The detail view shows at most this many description lines and files. */
export const DETAIL_DESCRIPTION_ROWS = 4;
export const DETAIL_FILE_ROWS = 10;

const keyOf = (s: Skill): string => `${s.source}\0${s.dir}\0${s.name}`;

export type SkillRow = { skill: Skill; state: string; active: boolean };

/** Every found skill with its state, active ones first, then by name (then source). */
export function skillRows(info: SkillsListInfo, trustedLater: boolean): SkillRow[] {
  const active = new Set(info.active.map(keyOf));
  const pending = new Set(info.pendingRepo.map(keyOf));
  const rows = info.found.map((skill): SkillRow => {
    const k = keyOf(skill);
    if (active.has(k)) return { skill, state: SKILL_STATE.active, active: true };
    if (pending.has(k)) {
      return {
        skill,
        state: trustedLater ? SKILL_STATE.trustedLater : SKILL_STATE.pending,
        active: false,
      };
    }
    if (skill.shadowed) return { skill, state: SKILL_STATE.shadowed, active: false };
    return { skill, state: SKILL_STATE.notTrusted, active: false };
  });
  const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return rows.sort(
    (a, b) =>
      Number(b.active) - Number(a.active) ||
      cmp(a.skill.name, b.skill.name) ||
      cmp(a.skill.source, b.skill.source),
  );
}

/**
 * What `/skills` can do beyond listing (design decision #48), injected by the CLI: search the
 * skills here and the catalog, turn one on or off for this project, and install one from the
 * catalog. Each change rebuilds the session on the new set (the conversation continues).
 */
export type SkillsControlDep = {
  /** Names on for this project now. */
  on(): ReadonlySet<string>;
  search(query: string): SkillHit[];
  /** Turn a skill on or off for this project; the app installs `session` when given. */
  toggle(name: string, on: boolean): Promise<SkillsChange>;
  /** Fetch and check a catalog skill; nothing is installed yet. */
  stage(id: string): Promise<StagedSkill>;
  /** Install what `stage` returned, off, then turn it on for this project. */
  install(staged: StagedSkill): Promise<SkillsChange>;
  /** The user said no: remove the staged files. */
  discard(staged: StagedSkill): Promise<void>;
};

/** The outcome of a toggle or install; `session` is the rebuilt chat session (opaque here). */
export type SkillsChange =
  | { ok: true; note: string; session?: unknown }
  | { ok: false; reason: string };

export type SkillsPickerProps = {
  skills: SkillsListInfo;
  /** With it, the list is a search that turns skills on and off and installs from the catalog. */
  control?: SkillsControlDep;
  /** A toggle or install finished (the app installs the new session). */
  onChange?: (c: SkillsChange) => void;
  /** Read-only (during a run): search and details only. */
  readOnly?: boolean;
  /** A trust was given this session: pending skills load after `/clear`. */
  trustedLater: boolean;
  /** Show the "Review pending repo skills" row (pending repo skills, no run, not yet trusted). */
  canReview: boolean;
  /** Enter on the review row. */
  onReview: () => void;
  /** Esc in the list. */
  onClose: () => void;
  /** The live file walk (default {@link listSkillFiles}). */
  listFiles?: (
    dir: string,
  ) => Promise<{ entries: SkillFile[]; truncated: boolean; linkedTo?: string }>;
  /** Keys are taken only while true (default true). */
  isActive?: boolean;
};

/**
 * `/skills`: every found skill with its source and state; Enter opens its details (description,
 * source, path, the files on disk now), Esc goes back, and Esc in the list closes. With
 * `canReview`, a first row opens the repo-skills trust prompt.
 */
export function SkillsPicker(props: SkillsPickerProps) {
  if (props.control) return <SkillSearch {...props} control={props.control} />;
  return <SkillsList {...props} />;
}

function SkillsList({
  skills,
  trustedLater,
  canReview,
  onReview,
  onClose,
  listFiles = listSkillFiles,
  isActive = true,
}: SkillsPickerProps) {
  const [selected, setSelected] = useState(0);
  const [detail, setDetail] = useState<SkillRow | undefined>(undefined);
  const rows = skillRows(skills, trustedLater);
  const review = canReview && skills.pendingRepo.length > 0;
  const items: ListPickerItem[] = [
    ...(review
      ? [{ label: REVIEW_ROW, detail: `${skills.pendingRepo.length} waiting for your trust` }]
      : []),
    ...rows.map((r) => ({ label: r.skill.name, detail: `${r.skill.source} · ${r.state}` })),
  ];
  if (detail !== undefined) {
    return (
      <SkillDetail
        row={detail}
        listFiles={listFiles}
        onBack={() => setDetail(undefined)}
        isActive={isActive}
      />
    );
  }
  return (
    <ListPicker
      title={SKILLS_TITLE}
      items={items}
      selected={selected}
      onMove={setSelected}
      onSelect={(i) => {
        if (review && i === 0) return onReview();
        const row = rows[review ? i - 1 : i];
        if (row) setDetail(row);
      }}
      onCancel={onClose}
      footer="↑/↓ move · Enter details · Esc close"
      isActive={isActive}
    />
  );
}

type Files =
  | { entries: SkillFile[]; truncated: boolean; linkedTo?: string }
  | { error: string }
  | undefined;

function SkillDetail({
  row,
  listFiles,
  onBack,
  isActive,
}: {
  row: SkillRow;
  listFiles: NonNullable<SkillsPickerProps["listFiles"]>;
  onBack: () => void;
  isActive: boolean;
}) {
  const cols = useColumns();
  const avail = Math.max(1, cols - 2); // paddingX
  const [files, setFiles] = useState<Files>(undefined);
  const { skill } = row;
  useEffect(() => {
    let live = true;
    listFiles(skill.dir).then(
      (f) => live && setFiles(f),
      (e: unknown) =>
        live && setFiles({ error: (e as NodeJS.ErrnoException)?.code ?? "cannot read" }),
    );
    return () => {
      live = false;
    };
  }, [skill.dir, listFiles]);
  useInput(
    (_input, key) => {
      if (key.escape) onBack();
    },
    { isActive },
  );

  const line = (text: string, color?: string, k?: string | number): ReactNode => (
    <Safe key={k} wrap="truncate" color={color}>
      {fit(text, avail)}
    </Safe>
  );
  const description = skill.description.split("\n").filter((l) => l.trim() !== "");
  const shownDesc = description.slice(0, DETAIL_DESCRIPTION_ROWS);
  let fileLines: ReactNode;
  if (files === undefined) fileLines = line("  reading files…", theme.dim);
  else if ("error" in files)
    fileLines = line(`  cannot read the files: ${files.error}`, theme.error);
  else {
    const shown = files.entries.slice(0, DETAIL_FILE_ROWS);
    const more = files.entries.length - shown.length;
    fileLines = (
      <>
        {files.linkedTo !== undefined ? line(`  (linked → ${files.linkedTo})`, theme.dim) : null}
        {files.entries.length === 0 ? line("  (none)", theme.dim) : null}
        {shown.map((f) =>
          line(
            `  ${f.path}  ${f.symlink ? "(symlink, not followed) " : ""}${f.bytes} B`,
            theme.dim,
            f.path,
          ),
        )}
        {more > 0 ? line(`  … ${more} more`, theme.dim) : null}
        {files.truncated ? line("  … truncated", theme.dim) : null}
      </>
    );
  }
  return (
    <Box flexDirection="column" paddingX={1}>
      <Safe bold wrap="truncate">
        {fit(skill.name, avail)}
      </Safe>
      {line(`source: ${skill.source} · ${row.state}`)}
      {skill.shadowed ? line(SHADOWED_LABEL, theme.dim) : null}
      <Safe wrap="truncate">{`path: ${fitStart(skill.dir, Math.max(1, avail - 6))}`}</Safe>
      {shownDesc.length === 0 ? line("description: (none)", theme.dim) : null}
      {shownDesc.map((l, i) => line(i === 0 ? `description: ${l}` : `  ${l}`, undefined, `d${i}`))}
      {description.length > shownDesc.length ? line("  …", theme.dim) : null}
      {line("files on disk now:")}
      {fileLines}
      {line("Esc back", theme.dim)}
    </Box>
  );
}

/** Rows of the search view shown at once. */
export const SEARCH_ROWS = 10;
export const SEARCH_TITLE = "Skills: type to search · Enter on/off or install · Tab details · Esc";

type Busy = { text: string } | undefined;
type Confirm = { staged: StagedSkill } | undefined;

/** A search row's label and detail. */
export function hitRow(h: SkillHit): ListPickerItem {
  if (h.kind === "here") {
    return {
      label: `${h.on ? "●" : "○"} ${h.skill.name}`,
      detail: `${h.skill.source} · ${h.on ? "on" : "off"} · ${h.skill.description}`,
    };
  }
  return {
    label: `+ ${h.entry.id}`,
    detail: `install · ${h.entry.license} · ${h.entry.description}`,
  };
}

/**
 * `/skills` with a control: a search over the skills here and the catalog. Printable keys type
 * the query, Backspace deletes, ↑/↓ move, Enter turns a skill on or off (or stages a catalog skill
 * and asks before installing it, showing its licence and files), Tab shows a skill's details, Esc
 * clears the query, then closes. A review row leads to the trust prompt when a repo skill that
 * is on waits for trust.
 */
function SkillSearch({
  skills,
  control,
  onChange,
  readOnly = false,
  trustedLater,
  canReview,
  onReview,
  onClose,
  listFiles = listSkillFiles,
  isActive = true,
}: SkillsPickerProps & { control: SkillsControlDep }) {
  const cols = useColumns();
  const avail = Math.max(1, cols - 2);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [busy, setBusy] = useState<Busy>(undefined);
  const [confirm, setConfirm] = useState<Confirm>(undefined);
  const [detail, setDetail] = useState<SkillRow | undefined>(undefined);
  const [message, setMessage] = useState<string | undefined>(undefined);
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  const review = canReview && skills.pendingRepo.length > 0 && !readOnly;
  const hits = control.search(query);
  const items: ListPickerItem[] = [
    ...(review
      ? [{ label: REVIEW_ROW, detail: `${skills.pendingRepo.length} on, waiting for your trust` }]
      : []),
    ...hits.map(hitRow),
  ];
  const sel = items.length === 0 ? 0 : Math.min(selected, items.length - 1);
  const done = (c: SkillsChange): void => {
    if (!live.current) return;
    setBusy(undefined);
    setMessage(c.ok ? c.note : c.reason);
    onChange?.(c);
  };
  const act = (): void => {
    if (review && sel === 0) {
      onReview();
      return;
    }
    const h = hits[review ? sel - 1 : sel];
    if (!h || readOnly) return;
    if (h.kind === "here") {
      setBusy({ text: `turning ${h.skill.name} ${h.on ? "off" : "on"}…` });
      control
        .toggle(h.skill.name, !h.on)
        .then(done, (e: unknown) =>
          done({ ok: false, reason: String((e as Error)?.message ?? e) }),
        );
      return;
    }
    setBusy({ text: `fetching ${h.entry.id} from github.com/${h.entry.repo}…` });
    control.stage(h.entry.id).then(
      (staged) => {
        if (!live.current) return void control.discard(staged);
        setBusy(undefined);
        setConfirm({ staged });
      },
      (e: unknown) => done({ ok: false, reason: String((e as Error)?.message ?? e) }),
    );
  };
  const answer = (yes: boolean): void => {
    const c = confirm;
    setConfirm(undefined);
    if (!c) return;
    if (!yes) {
      void control.discard(c.staged);
      setMessage("not installed");
      return;
    }
    setBusy({ text: `installing ${c.staged.name}…` });
    control
      .install(c.staged)
      .then(done, (e: unknown) => done({ ok: false, reason: String((e as Error)?.message ?? e) }));
  };
  useInput(
    (input, key) => {
      if (busy) return;
      if (confirm) {
        if (input === "y" || input === "n") answer(input === "y");
        else if (key.escape) answer(false);
        return;
      }
      if (key.escape) {
        if (query !== "") {
          setQuery("");
          setSelected(0);
        } else onClose();
        return;
      }
      if (key.upArrow) return setSelected(moveSelection(items.length, sel, -1));
      if (key.downArrow) return setSelected(moveSelection(items.length, sel, 1));
      if (key.return) return act();
      if (key.tab) {
        const h = hits[review ? sel - 1 : sel];
        if (h?.kind === "here") {
          setDetail({ skill: h.skill, state: h.on ? SKILL_STATE.active : "off", active: h.on });
        }
        return;
      }
      if (key.backspace || key.delete) {
        setQuery((q) => q.slice(0, -1));
        setSelected(0);
        return;
      }
      if (input && !key.ctrl && !key.meta && /^[\x20-\x7e]+$/.test(input)) {
        setQuery((q) => (q + input).slice(0, 60));
        setSelected(0);
        setMessage(undefined);
      }
    },
    { isActive: isActive && detail === undefined },
  );
  if (detail !== undefined) {
    return (
      <SkillDetail
        row={detail}
        listFiles={listFiles}
        onBack={() => setDetail(undefined)}
        isActive={isActive}
      />
    );
  }
  const line = (text: string, color?: string): ReactNode => (
    <Safe wrap="truncate" color={color}>
      {fit(text, avail)}
    </Safe>
  );
  if (confirm) {
    const st = confirm.staged;
    return (
      <Box flexDirection="column" paddingX={1}>
        {line(`Install ${st.name}?`)}
        {line(`  ${st.description}`, theme.dim)}
        {line(
          `  from github.com/${st.catalog?.repo ?? ""}/${st.catalog?.path ?? ""}${st.commit ? ` @ ${st.commit.slice(0, 12)}` : ""}`,
          theme.dim,
        )}
        {line(`  licence: ${st.license}${st.catalog ? ` (${st.catalog.license})` : ""}`)}
        {line(
          `  ${st.files.length} files, ${Math.round(st.bytes / 1024)} KiB; installed into your skills, then turned on here`,
          theme.dim,
        )}
        {st.catalog?.terms
          ? line(
              `  terms: installing it means you accept ${st.catalog.terms}${st.catalog.beta ? " (beta)" : ""}`,
              theme.busy,
            )
          : null}
        {line("Install and turn on? [y/n]", theme.busy)}
      </Box>
    );
  }
  const on = control.on().size;
  return (
    <Box flexDirection="column">
      <Box paddingX={1}>
        {line(
          `Search: ${query}▏  (${on} on for this project${trustedLater ? "; trusted, applies on /clear" : ""})`,
        )}
      </Box>
      <ListPicker
        title={SEARCH_TITLE}
        items={items}
        selected={sel}
        onMove={setSelected}
        onSelect={() => {}}
        onCancel={() => {}}
        rows={SEARCH_ROWS}
        isActive={false}
        {...(busy
          ? { footer: busy.text }
          : message
            ? { footer: message }
            : readOnly
              ? { footer: "read-only during a run" }
              : {})}
      />
      {items.length === 0 ? <Box paddingX={1}>{line("no skill matches", theme.dim)}</Box> : null}
    </Box>
  );
}
