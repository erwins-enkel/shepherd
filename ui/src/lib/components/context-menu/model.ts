// The typed model behind every row context menu (epic #3888): a context line, then blocks in a
// fixed order — understand, steer (headed groups), open — and a separated danger block. Each row
// kind builds one of these; ContextMenu.svelte renders it and owns the behaviour (keyboard,
// dismissal, the two-click confirm), so the menus share one look and one feel.

import type { EpicTone } from "#lib/epic-tone.js";

/** A state's tone — picks the context line's dot colour from the status tokens. The
 *  epic child tones are `epicTone`'s. */
export type CtxTone =
  "idle" | "running" | "review" | "done" | "warn" | "blocked" | "ready" | EpicTone;

/** The non-clickable context line: identifier, kind chip, state with its dot, title. */
export type CtxHead = {
  /** The row's identifier, set in mono (`#3829`, `TASK-0412`). */
  id: string;
  /** The kind chip (`Issue`, `Epic`, …) — rendered uppercase. */
  kind: string;
  /** Set the kind chip in amber — an epic. */
  accent?: boolean;
  state: { label: string; tone: CtxTone };
  /** The row's title, one line, truncated. */
  title: string;
};

export type CtxItem = {
  /** Stable within the menu: keys the rendered button and the armed two-click. */
  key: string;
  icon: string;
  label: string;
  /** Right-aligned note, e.g. a session's task ID. */
  note?: string;
  /** Set the note in mono (it is an identifier). */
  noteMono?: boolean;
  /** Native tooltip — only for verbatim data such as a steer's text, or a consequence the label
   *  can't carry (ending an epic names the queued epic that starts next). */
  title?: string;
  /** Accessible name when the visible label alone doesn't say what the item does. */
  ariaLabel?: string;
  /** Present → `menuitemcheckbox` with this `aria-checked`; absent → plain `menuitem`. */
  checked?: boolean;
  /** Present → two-click: the first click arms the item and shows this question. */
  confirm?: string;
  /** Non-clickable lines right beneath the item that describe it (a repo's short status and its
   *  hints under "Repo settings …"). */
  lines?: CtxLine[];
  onselect: () => void;
};

/** A non-clickable line under an item; `warn` sets it in the warning colour with a ⚠. */
export type CtxLine = { key: string; text: string; warn?: boolean };

export type CtxGroup = {
  key: string;
  /** Optional heading (rendered uppercase, not focusable). */
  heading?: string;
  items: CtxItem[];
};

export type CtxModel = {
  head: CtxHead;
  /** Understand, steer and open blocks, in order. */
  groups: CtxGroup[];
  /** The separated, red block at the end. */
  danger?: CtxItem[];
  /** A non-clickable closing line below everything (what the menu can't offer here, and why). */
  foot?: string;
};

/** Where an open menu stands and what opened it — the placement props of `ContextMenu`. */
export type CtxAt = {
  /** Viewport coordinates of the right-click / long-press (or the anchor) that opened the menu. */
  x: number;
  y: number;
  /** The element that opened the menu: framed while it is open; the menu closes when it leaves
   *  the document. */
  opener: HTMLElement;
  /** The opener is a trigger button (⋯): the popover hangs below it, and its own click toggles. */
  anchored?: boolean;
  /** Focused on close instead of the opener (a listbox that keeps focus via
   *  aria-activedescendant). */
  returnFocus?: HTMLElement;
};

/** How long an armed two-click item waits for its second click. */
export const ARM_MS = 3000;

/** A rendered group; `danger` marks the trailing danger block. */
export type VisibleGroup = CtxGroup & { danger?: true };

/** The groups to render: an empty group is dropped whole (no heading, no separator). */
export function visibleGroups(model: CtxModel): VisibleGroup[] {
  const groups: VisibleGroup[] = model.groups.filter((g) => g.items.length > 0);
  const danger = model.danger ?? [];
  return danger.length > 0 ? [...groups, { key: "danger", items: danger, danger: true }] : groups;
}

/** Roving focus: the index a key moves to from `current` (-1 when nothing is focused), or null
 *  for a key the menu doesn't navigate with. Arrows and Tab wrap; Tab is trapped in the menu. */
export function menuNavIndex(
  key: string,
  shift: boolean,
  current: number,
  length: number,
): number | null {
  if (length === 0) return null;
  const fwd = (current + 1) % length;
  const back = current <= 0 ? length - 1 : current - 1;
  switch (key) {
    case "ArrowDown":
      return fwd;
    case "ArrowUp":
      return back;
    case "Home":
      return 0;
    case "End":
      return length - 1;
    case "Tab":
      return shift ? back : fwd;
    default:
      return null;
  }
}
