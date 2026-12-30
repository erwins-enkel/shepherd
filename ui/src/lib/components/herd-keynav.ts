import type { Session, GitState, Epic } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import {
  partitionSessions,
  shownSessions,
  shownMirrored,
  joinMirrored,
  flattenByStage,
  GROUP_KEY_BY_STAGE,
  type HerdFilter,
} from "./herd-partition";
import { groupSessionsByEpic } from "./epic-grouping";
import { groupSessionsByExperiment, type ExperimentGroup } from "./experiment-grouping";
import { groupByRepo, repoKeyFn } from "./herd-repo-groups";

/** Pure ordering/cycling logic for the herd's keyboard navigation (j/k, g, 1-9).
 *  Sibling of herd-partition.ts: the page-level shortcut handler computes the
 *  rail's visible order here instead of duplicating Herd.svelte's template walk. */

/** An experiment group's members in the exact order HerdExperimentGroups renders them
 *  (variants first, then the comparison run). Shared by railOrder and railLocationsOf. */
function experimentMembers(g: ExperimentGroup): Session[] {
  return g.comparison ? [...g.variants, g.comparison] : g.variants;
}

/** The rest's lifecycle rows in the Repo layout (#4228): repo sections alphabetically, each in
 *  stage order, a collapsed repo contributing nothing — exactly as Herd.svelte renders them.
 *  `local` is the listed local set the section keys come from (repoKeyFn), as in the render. */
function repoOrderedRest(
  partition: ReturnType<typeof partitionSessions>,
  local: Session[],
  collapsedRepoKeys: ReadonlySet<string>,
): Session[] {
  return groupByRepo(flattenByStage(partition), repoKeyFn(local)).flatMap((g) =>
    collapsedRepoKeys.has(g.key) ? [] : g.sessions,
  );
}

/** Session ids in the exact order the herd rail renders them. Mirrors Herd.svelte's
 *  grouping pipeline: comparison experiments are pulled out FIRST, then epic groups form
 *  over the experiment `rest`, then the lifecycle sections render over the true rest in
 *  `STAGE_ORDER`. The template order is epic groups → experiment groups → lifecycle, with
 *  a collapsed epic group contributing nothing and a collapsed lifecycle stage
 *  (`collapsedStageKeys`, desktop group collapse) dropping ONLY its rest rows — epic and
 *  experiment members stay reachable because their groups render regardless of stage.
 *  Reuses the SAME grouping helpers + `flattenByStage` the template does, so the rail can
 *  never drift from the render.
 *
 *  Sessions mirrored from connected machines (`mirrored`, #3055) take the same lens first; one the
 *  drain sent for an active epic's child joins that epic group, the others the lifecycle sections
 *  where their stage puts them, exactly as the template places them.
 *
 *  The trailing epic/collapse/mirrored args default empty: with no epics and no experiments,
 *  `grouped.groups` is empty and `grouped.rest === shown`, so the output equals the
 *  pre-epic behavior (`flattenByStage(partitionSessions(shownSessions(...)))`) — existing
 *  callers and tests that pass no grouping args see identical order. */
export function railOrder(
  sessions: Session[],
  git: Record<string, GitState>,
  isReviewing: (id: string) => boolean,
  isReworkRunning: (session: Session) => boolean,
  now: number = Date.now(),
  filter: HerdFilter = "all",
  workingBlocked: Record<string, boolean> = {},
  epics: Record<string, Epic> = {},
  activeEpicKeys: Set<string> = new Set(),
  collapsedKeys: Set<string> = new Set(),
  collapsedStageKeys: ReadonlySet<string> = new Set(),
  backgroundBusy: Record<string, boolean> = {},
  mirrored: Session[] = [],
  /** Repo layout (#4228): the collapsed repo section keys; null = the Stage layout. In the Repo
   *  layout `collapsedStageKeys` is ignored — no stage heading renders there. */
  collapsedRepoKeys: ReadonlySet<string> | null = null,
  /** Sessions waiting for a check slot (`slotWaitingIds`): the Ready lens drops them. */
  slotWaiting: ReadonlySet<string> = new Set(),
  /** Sessions with an open operator request: the Ready lens keeps them. */
  operatorRequests: ReadonlySet<string> = new Set(),
): string[] {
  const shown = shownSessions(
    sessions,
    filter,
    isReviewing,
    workingBlocked,
    git,
    now,
    backgroundBusy,
    slotWaiting,
    operatorRequests,
  );
  const experimentGrouped = groupSessionsByExperiment(shown);
  const grouped = groupSessionsByEpic(
    experimentGrouped.rest,
    epics,
    activeEpicKeys,
    git,
    isReviewing,
    isReworkRunning,
    now,
    shownMirrored(mirrored, filter, isReviewing, now, slotWaiting),
  );
  const groupIds = grouped.groups.flatMap((g) =>
    collapsedKeys.has(g.key) ? [] : g.sessions.map((s) => s.id),
  );
  const experimentIds = experimentGrouped.groups.flatMap((g) =>
    experimentMembers(g).map((s) => s.id),
  );
  const rest = joinMirrored(grouped.rest, git, grouped.mirroredRest);
  const partition = partitionSessions(rest.sessions, rest.git, isReviewing, isReworkRunning, now);
  const restRows = collapsedRepoKeys
    ? repoOrderedRest(partition, shown, collapsedRepoKeys)
    : flattenByStage(partition, collapsedStageKeys);
  return [...groupIds, ...experimentIds, ...restRows.map((s) => s.id)];
}

/** Where a session renders in the herd rail: inside an experiment group (never
 *  collapsible), inside an epic group (collapsed via the epic set), or in a lifecycle
 *  section of the rest (collapsed via the desktop stage set, keyed by
 *  GROUP_KEY_BY_STAGE). Sessions not in the input list have no location. */
export type RailLocation =
  | { kind: "experiment" }
  | { kind: "epic"; key: string }
  | { kind: "stage"; key: string }
  | { kind: "repo"; key: string };

/** Classify every session by where it renders, in ONE pass of the exact grouping
 *  pipeline the template (and railOrder) uses: experiments first, epics over the
 *  experiment rest, lifecycle partition over the true rest. Single authority for
 *  "which collapsed group hides this row" — jump handlers expand based on this, so an
 *  experiment member (even one carrying epic metadata) can never open an epic or
 *  lifecycle group it doesn't render in. A mirrored session (#3055) sits in its epic group when
 *  the drain sent it for an active epic's child, otherwise in a lifecycle section. */
export function railLocationsOf(
  sessions: Session[],
  git: Record<string, GitState>,
  isReviewing: (id: string) => boolean,
  isReworkRunning: (session: Session) => boolean,
  now: number,
  epics: Record<string, Epic> = {},
  activeEpicKeys: Set<string> = new Set(),
  mirrored: Session[] = [],
  /** Repo layout (#4228): the rest's sessions sit in repo sections, not lifecycle stages. Keys
   *  come from `sessions`, the render's from the listed (lens-filtered) set — they differ only
   *  for a mirrored session whose same-name local sessions the lens hides. */
  repoLayout = false,
): Map<string, RailLocation> {
  const experimentGrouped = groupSessionsByExperiment(sessions);
  const grouped = groupSessionsByEpic(
    experimentGrouped.rest,
    epics,
    activeEpicKeys,
    git,
    isReviewing,
    isReworkRunning,
    now,
    mirrored,
  );
  const rest = joinMirrored(grouped.rest, git, grouped.mirroredRest);
  const partition = partitionSessions(rest.sessions, rest.git, isReviewing, isReworkRunning, now);
  const repoKeyOf = repoKeyFn(sessions);
  const restLocation = (stage: keyof typeof GROUP_KEY_BY_STAGE, s: Session): RailLocation =>
    repoLayout
      ? { kind: "repo", key: repoKeyOf(s) }
      : { kind: "stage", key: GROUP_KEY_BY_STAGE[stage] };
  // Entries array (not .set in a loop) so callers get a plain non-reactive lookup,
  // matching the page's previous epicGroupOf pattern.
  const entries: [string, RailLocation][] = [
    ...experimentGrouped.groups.flatMap((g) =>
      experimentMembers(g).map((s): [string, RailLocation] => [s.id, { kind: "experiment" }]),
    ),
    ...grouped.groups.flatMap((g) =>
      g.sessions.map((s): [string, RailLocation] => [s.id, { kind: "epic", key: g.key }]),
    ),
    ...(Object.keys(GROUP_KEY_BY_STAGE) as (keyof typeof GROUP_KEY_BY_STAGE)[]).flatMap((stage) =>
      partition[stage].map((s): [string, RailLocation] => [s.id, restLocation(stage, s)]),
    ),
  ];
  return new Map(entries);
}

/** The id one step (+1 down / -1 up) from `currentId` in `order`, wrapping at
 *  both ends. With nothing selected (or a selection not in the list) a downward
 *  step lands on the first row, an upward step on the last. Null when empty. */
export function cycleId(order: string[], currentId: string | null, step: 1 | -1): string | null {
  if (order.length === 0) return null;
  const idx = currentId ? order.indexOf(currentId) : -1;
  if (idx === -1) return step > 0 ? order[0] : order[order.length - 1];
  return order[(idx + step + order.length) % order.length];
}

/** The session below `currentId` in the `live` list, wrapping at the bottom. A row that left
 *  the list since it was opened (reply in the Ready lens → it runs and drops out) continues
 *  from where it was: the first row after it in `opened`, the list as of opening, that is still
 *  live. Null when there is nowhere else to go. */
export function nextBelow(
  live: string[],
  currentId: string | null,
  opened: readonly string[],
): string | null {
  const from = currentId && !live.includes(currentId) ? opened.indexOf(currentId) : -1;
  const below = from === -1 ? undefined : opened.slice(from + 1).find((id) => live.includes(id));
  const target = below ?? cycleId(live, currentId, 1);
  return target === currentId ? null : target;
}

/** The Nth (1-based) id in rail order, or null when out of range. */
export function nthId(order: string[], n: number): string | null {
  return Number.isInteger(n) && n >= 1 && n <= order.length ? order[n - 1] : null;
}

/** Maps a physical `KeyboardEvent.code` to the keynav key vocabulary string used
 *  by the page-level shortcut handler (lowercase `e.key`-style), or null if the
 *  code is not part of the Alt+key session-switch combo set.
 *
 *  The combo set: `j`/`k` (+ `arrowdown`/`arrowup` outside the terminal) cycle prev/next, `1`–`9` select
 *  the Nth row, and the session-switch aliases `tab` (Alt+Tab / Alt+Shift+Tab) +
 *  `]`/`[` (Alt+] / Alt+[). This map is
 *  direction-AGNOSTIC: it returns `"tab"` for both Alt+Tab and Alt+Shift+Tab
 *  (Shift is not encoded here). The window handler resolves Tab's direction from
 *  `e.shiftKey` (Tab = next, Shift+Tab = prev); Viewport only needs non-null to
 *  suppress, so returning `"tab"` for both keeps BOTH out of the PTY.
 *
 *  Single source of truth for Alt+key combos — consumed by BOTH the window
 *  shortcut handler in +page.svelte (to act on the combo) and xterm's
 *  `attachCustomKeyEventHandler` in Viewport.svelte (to suppress the key from
 *  reaching the PTY). Matching on physical `e.code`, not `e.key`, because macOS
 *  Option+J produces "∆", Option+] a "'", Option+[ a "”", and other layouts vary.
 *
 *  Numpad1–9 are deliberately NOT mapped (asymmetric with the plain-key tier,
 *  which keys off `e.key` and so accepts numpad digits): Alt+numpad-digit is
 *  the Windows OS alt-code input method for typing special characters into the
 *  terminal, and `e.code` reports Numpad1–9 regardless of NumLock — mapping
 *  them would both shadow alt-code entry and ghost-match when the key isn't a
 *  digit at all. Alt+arrows belong to the focused terminal: Codex uses Alt+Up
 *  to answer queued questions. Both callers pass the event's terminal origin. */
export function altComboKey(code: string, fromTerminal = false): string | null {
  if (fromTerminal && (code === "ArrowDown" || code === "ArrowUp")) return null;
  if (code === "KeyJ") return "j";
  if (code === "KeyK") return "k";
  if (code === "ArrowDown") return "arrowdown";
  if (code === "ArrowUp") return "arrowup";
  if (code === "Tab") return "tab";
  if (code === "BracketRight") return "]";
  if (code === "BracketLeft") return "[";
  const digitMatch = /^Digit([1-9])$/.exec(code);
  if (digitMatch) return digitMatch[1];
  return null;
}

/** Command-bar quick-jump: maps an `Alt`+digit KeyboardEvent to the 0-based index of the
 *  result row to activate, or null when the event is not a bare `Alt`+`Digit` combo.
 *
 *  `Digit1`–`Digit9` → 0–8 and `Digit0` → 9 (the tenth row), so the on-screen hints read
 *  1…9,0. Strict single-Alt — Ctrl/Meta/Shift must all be absent — so it never collides with
 *  the Cmd/Ctrl+K open chord or any Shift-modified combo. Matches on physical `e.code`, not
 *  `e.key`, because macOS Option+1 emits "¡" (and other layouts vary).
 *
 *  `Numpad0`–`Numpad9` are deliberately NOT accepted — the same reason altComboKey drops them:
 *  `Alt`+Numpad is the Windows alt-code text-input method, and `e.code` reports Numpad*
 *  regardless of NumLock, so accepting them would shadow OS alt-code entry. Cmd/Ctrl+digit was
 *  the originally-requested chord but is impossible in a browser (1–9 switch tabs, 0 resets
 *  zoom, all non-cancellable), so `Alt` is the single-modifier substitute. */
export function jumpDigitIndex(e: KeyboardEvent): number | null {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return null;
  const m = /^Digit([0-9])$/.exec(e.code);
  if (!m) return null;
  const d = Number(m[1]);
  return d === 0 ? 9 : d - 1;
}

/** Command-bar Alt+P / Option+P: pin or unpin the highlighted row (#3052). Physical
 *  `e.code`, like jumpDigitIndex — macOS Option+P emits "π", never "p". */
export function isPinChord(e: KeyboardEvent): boolean {
  return e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "KeyP";
}

/** Next blocked session after `currentId` in `blockedIds` (oldest-first, the
 *  NEEDS-YOU set), wrapping around; cycles among several, skips the current one.
 *  Null when none are blocked or the only blocked session is already selected. */
export function nextNeedsYou(blockedIds: string[], currentId: string | null): string | null {
  if (blockedIds.length === 0) return null;
  const idx = currentId ? blockedIds.indexOf(currentId) : -1;
  const start = idx === -1 ? 0 : idx + 1;
  for (let i = 0; i < blockedIds.length; i++) {
    const id = blockedIds[(start + i) % blockedIds.length];
    if (id !== currentId) return id;
  }
  return null;
}

/** The command-bar chord: Cmd/Ctrl+K with no other modifier held. Shared by
 *  +page's onShortcut (which opens the bar) and Viewport's PTY key handler (which
 *  suppresses the byte) so the trigger and its suppression can't drift — and so the
 *  boolean test lives in ONE tested place instead of inflating both hot handlers'
 *  complexity. */
export function isCommandBarChord(e: KeyboardEvent): boolean {
  return (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k";
}

/** The open-Settings chord: Cmd/Ctrl+, with no other modifier held. Same shared-predicate
 *  split as `isCommandBarChord` above: TopBar's window listener opens Settings while
 *  Viewport's PTY key handler suppresses the byte, so trigger and suppression can't drift. */
export function isSettingsChord(e: KeyboardEvent): boolean {
  return (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key === ",";
}

/** Display hint for the settings chord — ⌘, on Mac platforms, Ctrl+, elsewhere.
 *  Pure formatter: callers pass `isMacPlatform()` from #lib/platform. */
export function settingsChordHint(mac: boolean): string {
  return mac ? "⌘," : "Ctrl+,";
}

/** The Operator Assistant chord: Cmd/Ctrl+J with no other modifier held. Toggles the panel
 *  from +page's onShortcut; Viewport's PTY handler swallows it (Ctrl+J would otherwise send LF —
 *  Shift+Enter still does). */
export function isAssistantChord(e: KeyboardEvent): boolean {
  return (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "j";
}

/** Display hint for the assistant chord — ⌘J on Mac platforms, Ctrl+J (localized modifier,
 *  e.g. Strg+J) elsewhere. */
export function assistantChordHint(mac: boolean): string {
  return mac ? "⌘J" : `${m.keymap_mod_ctrl()}+J`;
}

/** Union of every chord Viewport's PTY key handler must swallow (the window-level
 *  openers act on the same keydown as it bubbles). One predicate so the handler
 *  stays a single branch — its complexity budget is tight — and the suppression
 *  list can't drift from the chords defined above. */
export function isPtySuppressedChord(e: KeyboardEvent): boolean {
  return isCommandBarChord(e) || isSettingsChord(e) || isAssistantChord(e);
}

/** True when focus sits in something that consumes typing — a form field or the
 *  PTY terminal (xterm holds focus in a hidden <textarea>, so the TEXTAREA check
 *  covers it). The page's single-key shortcuts must stay silent there so they never
 *  eat a keystroke the user meant for the terminal or an input. */
export function isTypingTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}
