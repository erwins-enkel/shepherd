import { addressStallStatus } from "./review-status";
import type { Session, ReviewVerdict, PlanGate } from "./types";
import type { PendingAsk } from "./ask-user-question";
import type { PendingPlan } from "./plan-approval";

export type BlockShape = "menu" | "yes-no" | "awaiting-input" | "stall" | "quota";

export interface BlockOption {
  label: string;
  /** Literal text typed into the PTY. The server appends the Enter (`\r`). */
  send: string;
}

export interface BlockReason {
  shape: BlockShape;
  options: BlockOption[];
  /** Last non-empty terminal lines for context; most recent last. */
  tail: string[];
  /** #3654: the terminal lines above option 1 when a tall dialog pushed it out of `tail`, i.e. its
   *  real question. Absent otherwise: the lines above the first option in `tail` are the question. */
  context?: string[];
  /** Discriminator for quota blocks: which sub-kind of quota exhaustion triggered this. */
  quotaKind?: "rework" | "review" | "error" | "plan";
  /** Full OAuth authorization URL an awaiting-input block is waiting on the operator to
   *  open (MCP auth flows, e.g. Notion/Vercel). Absent unless the transcript held a
   *  pending authorize URL. Sourced from the JSONL, not the word-wrapped PTY tail. */
  authUrl?: string;
  /** #3165: the AskUserQuestion dialog on screen, as data from the PreToolUse hook — the native
   *  answer panel renders it and answers via `POST /api/sessions/:id/answer-ask`. Absent without
   *  hooks (the terminal still works). Attached by the poller's `emitBlock`. */
  ask?: PendingAsk;
  /** Codex can queue multiple requests while its turn continues. `ask` mirrors the first. */
  asks?: PendingAsk[];
  /** Previously confirmed async assistant questions awaiting fresh terminal evidence. */
  recheckAsks?: PendingAsk[];
  /** #2779: the ExitPlanMode approval dialog on screen, as data from the PreToolUse hook — its plan
   *  text for display; the options above still come from the PTY. Attached by `emitBlock`. */
  plan?: PendingPlan;
  /** #4782: what a client names to answer this prompt through `answer-prompt`. Only on a `menu` or
   *  `yes-no` read from the pane; the poller's `emitBlock` gives it its id. */
  prompt?: BlockPrompt;
}

/** What a prompt asks, as far as the pane shows it. */
export interface PromptText {
  text: string[];
  /** The start of the prompt may be out of view. */
  partial: boolean;
}

export interface BlockPrompt extends PromptText {
  /** One occurrence: a changed prompt, or the same one asked again, gets a new id. */
  id: string;
  /** Whether `answer-prompt` types this prompt's options. */
  answerable: boolean;
}

/** A block before the poller gave its prompt an id. */
export type UnidentifiedBlock = Omit<BlockReason, "prompt"> & { prompt?: PromptText };

const TAIL_LINES = 15;
// Matches "1. Yes", "❯ 2. No", "│  3) Foo", AND the fullscreen renderer's zero-space packing
// of the long option ("2.Yes, allow all edits…"). Group 2 captures the delimiter spacing
// (undefined when packed with no space); group 3 is the label. The zero-space form is gated
// in captureOptionRun (see below) so a decimal ("2.5 GB") or a bare-token run ("1.tsx"/"2.x")
// can't forge a menu.
const OPTION_RE = /^[\s│|]*[❯>*]?\s*(\d+)[.)](\s+)?(\S.*?)\s*$/;
const YES_NO_RE = /\(\s*y\s*\/\s*n\s*\)|\[\s*y\s*\/\s*n\s*\]/i;
// ── Dialog chrome: the two marks a RENDERED menu carries and PRINTED prose does not (#2281) ──
// A numbered run alone is not evidence of a dialog — an agent writing a recap as "1. … 2. …"
// produces the same shape, so a menu must additionally carry one of these.
//
// Measured over the live corpus (4226 captured block tails, 2791 of them classified `menu` before
// this gate): 2708 carry the caret, 2554 the footer, 2776 at least one — so both halves are
// load-bearing (222 caret-only, 68 footer-only). Of the 15 chrome-less rows, 13 are prose
// forgeries and 2 are real dialogs caught mid-paint. NO row carries chrome AND a live spinner,
// which is why a genuine dialog still surfaces spinner or not.
//
// Selected-option caret. `*` is deliberately NOT in the caret set even though OPTION_RE accepts
// it as an option marker: it is also the markdown bullet leader (same reasoning that keeps `+`
// out of the spinner patterns below), and a bulleted numbered list is exactly the prose this
// guards against.
const CARET_OPTION_RE = /^[\s│|]*[❯>]\s*\d+[.)]/;
// Key-hint footer, as a substring of the (·-separated, often word-wrapped) hint line. Matched on
// the stable fragments rather than a whole wording: the live corpus carries at least a dozen
// variants, most of them truncated mid-line by the pane width ("Enter to select · ↑/↓ to
// navigate · n to add notes · Tab to").
const DIALOG_FOOTER_RE =
  /enter to (?:select|confirm)|esc to cancel|(?:↑\/↓|arrow keys) to navigate/i;
// ── A dialog taller than the tail (#3654) ──
// It loses option 1, so no run can start in the tail, and only its footer is left to prove it. These
// are the footer's fragments that offer a choice. A bare "Esc to cancel" doesn't: the /login modal
// has it too, and that modal must stay `awaiting-input`, the only path that attaches its `authUrl`.
const SELECTING_FOOTER_RE = /enter to (?:select|confirm)|(?:↑\/↓|arrow keys) to navigate/i;
// A rendered dialog's footer is the pane's last line, or its last two when wrapped. Three would
// reach the at-rest input box, where typed text could forge it. Measured over the live corpus:
// widening to three catches no further rows.
const FOOTER_ANCHOR_LINES = 2;
// A dialog's last option sits just above its footer. Measured over the live corpus: within these
// lines in 2219 of 2344 footer-anchored tails; the rest sampled are preview layouts, whose digits
// don't answer anyway (#3651). A printed list straddling the tail's top edge ends far higher.
const LAST_OPTION_LINES = 5;
const CONTEXT_LINES = 6;
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

/** Strip ANSI + trailing whitespace, drop blank lines, keep the last `n` lines. */
export function tailLines(text: string, n = TAIL_LINES): string[] {
  return text
    .split("\n")
    .map((l) => l.replace(ANSI_RE, "").replace(/\s+$/, ""))
    .filter((l) => l.trim() !== "")
    .slice(-n);
}

// Active-turn spinner frames, in two anchored shapes. Both require a line that
// STARTS with a spinner/tool glyph, which is what rejects prose quoting a time
// mid-text ("the build finished… (3m 12s)"), queued-input lines
// ("❯ retry… (2m 30s)"), and a bare "esc to interrupt" on a non-spinner line.
// `+` is excluded from both: zero occurrences as a spinner frame across the
// production-captured tails, and a common markdown/diff line leader. `*` IS a
// genuine production spinner frame and stays — its residual markdown-bullet risk
// is covered by the poller's freshness gate (continued suppression requires the
// buffer to advance between classify reads).
//
// Both shapes were measured for #2282 against a live install's block corpus
// (snapshot: 3911 unique tails, 27087 unique lines): each one matches exactly one
// line the other misses, and nothing else in the corpus. Line-level by
// construction, so #2281's shape gate does not move these numbers — but it does
// feed them more panes, since a chrome-less numbered run it demotes to
// `awaiting-input` now reaches the suppression path this evidence supports.

// (1) Timed — glyph + ellipsis + a parenthetical carrying an elapsed-time counter
// or the legacy "esc to interrupt" hint: "✶ Bunning… (1m 13s · ↑ 1.3k tokens)" /
// "⎿  Running… (4s)" / "✻ Imagining… (esc to interrupt)". The counter need NOT be
// adjacent to "…(" — it may sit behind leading text in the SAME parenthetical
// ("· Julienning… (running stop hooks… 1/2 · 2m 31s · ↓ 8.7k tokens", #2282).
// `[^)]` keeps the counter from being borrowed out of a LATER parenthetical, and
// the length bound keeps it near this one's start even when the paren is truncated
// unclosed at pane width (that frame's exact shape). Requiring a counter at all is
// what rejects "… +5 lines (ctrl+o to expand)" and "(1M context)" — neither
// carries an elapsed time — so relaxing the adjacency does not re-open them.
const SPINNER_TIMED_RE =
  /^\s*[·✢✳✶✻✽*⎿].*?…\s*\([^)\n]{0,40}?(?:(?:\d+h\s*)?(?:\d+m\s*)?\d+s\b|esc to interrupt)/i;

// (2) Untimed — the frame BEFORE the counter appears: glyph + one capitalized word
// + ellipsis at end of line ("✽ Mulling…", #2282). Deliberately the tightest shape
// that covers it, because an ellipsis with no parenthetical is otherwise close to
// unconstrained prose: the single capitalized alpha word is what stops a `·` bullet
// truncated to an ellipsis at pane width from forging a spinner, and `⎿` is
// excluded here because "⎿  Running…" is a tool-result leader RETAINED in
// scrollback beside the tool's own output — it outlives the turn it belongs to.
// Not gerund-gated: requiring "-ing" would assume Claude Code's spinner vocabulary
// stays all-gerund forever, for no measured gain. Multi-word status lines
// ("✽ Adding i18n + final review…") stay unmatched until their counter lands and
// shape (1) takes over — an accepted miss, roughly a second wide.
const SPINNER_UNTIMED_RE = /^\s*[·✢✳✶✻✽*]\s+[A-Z][a-z]+…\s*$/;

/**
 * True when the terminal tail shows an actively-working Claude Code turn — a
 * glyph-anchored spinner line, either carrying an elapsed-time counter / the
 * legacy "esc to interrupt" hint or in the untimed frame that precedes the
 * counter. Scans the same last-15-non-empty-lines window as
 * `classifyBlocked` (the spinner always sits just above the input box; this
 * avoids matching stale scrollback).
 *
 * Why this exists: herdr can latch `agent_status=blocked` after the user
 * answers a permission/elicitation dialog, reporting "blocked" for the rest
 * of the working turn. A "blocked" agent whose TUI shows a live turn spinner
 * is actually working, not waiting on the user — this is a defensive guard
 * against that upstream herdr bug.
 */
export function hasActiveSpinner(text: string): boolean {
  return tailLines(text).some((l) => SPINNER_TIMED_RE.test(l) || SPINNER_UNTIMED_RE.test(l));
}

// The at-rest input box's queued-input hint. Claude Code 2.1.266 ships three
// wordings — "Press up to edit queued messages", "Press up to select a queued
// message" and "…select a queued message to edit" — so the match is anchored on
// the stable "press up to <verb> … queued message" spine rather than one string.
const QUEUED_INPUT_RE = /press up to \w+\s+(?:a\s+)?queued message/i;

/**
 * True when the terminal tail shows the agent's at-rest input box carrying
 * QUEUED operator input. A session holding input it has not consumed yet cannot
 * be waiting for more, so an `awaiting-input` fallback over such a buffer is a
 * false "needs you" (issue #2272). Scans the same last-15-non-empty-lines window
 * as `classifyBlocked` (the hint sits just above the footer), so the phrase
 * appearing in older scrollback cannot forge it.
 *
 * Why this exists: herdr latches `agent_status=blocked` after an answered dialog
 * — the same upstream bug `hasActiveSpinner` guards against — but the spinner is
 * not on screen yet, so the latch falls through to the no-evidence
 * `awaiting-input` fallback. Measured on a live install: of 1432 captured
 * `awaiting-input` block rows NONE carried a spinner, while every full-screen
 * capture of the false positive carried this hint.
 */
export function hasQueuedInput(text: string): boolean {
  return tailLines(text).some((l) => QUEUED_INPUT_RE.test(l));
}

/** The last contiguous 1..n run of numbered options in `tail` (empty when there is none). */
function captureOptionRun(tail: string[]): BlockOption[] {
  let run: BlockOption[] = [];
  for (const line of tail) {
    const m = OPTION_RE.exec(line);
    if (!m) continue;
    const [, num, spaced, label] = m;
    // Fullscreen drops the delimiter space ONLY on the long, wrapping option
    // ("2.Yes, allow all edits…"); short options keep theirs. Accept a zero-space option
    // ONLY when its label is a non-digit-leading multi-token phrase, so a decimal
    // ("2.5 GB" → "5 GB") or a bare-token run ("1.tsx"/"2.x"/"1.txt") can't forge a menu.
    if (!spaced && (/^\d/.test(label!) || !/\s/.test(label!))) continue;
    const n = Number(num);
    if (n === run.length + 1) run.push({ label: label!, send: num! });
    else if (n === 1) run = [{ label: label!, send: num! }];
  }
  return run;
}

/** True when `tail` carries a mark only a RENDERED dialog has: a caret on one of its numbered
 *  options, or the key-hint footer. Scans the same window as the option run it qualifies. */
function hasDialogChrome(tail: string[]): boolean {
  return tail.some((l) => CARET_OPTION_RE.test(l) || DIALOG_FOOTER_RE.test(l));
}

function rendersOption({ send, label }: BlockOption): (line: string) => boolean {
  return (line) => {
    const m = OPTION_RE.exec(line);
    return m?.[1] === send && m[3] === label;
  };
}

/** A tall dialog's options and question, recovered from the whole pane: `tail` lost option 1. Null
 *  unless the run ends just above the footer, since a run ending higher is a list that scrolled
 *  past, not this dialog's options. */
function recoverTallDialog(
  text: string,
  tail: string[],
): { options: BlockOption[]; context?: string[] } | null {
  const lines = tailLines(text, Infinity);
  const options = captureOptionRun(lines);
  if (options.length < 2) return null;
  if (!tail.slice(-LAST_OPTION_LINES).some(rendersOption(options.at(-1)!))) return null;
  const first = lines.findLastIndex(rendersOption(options[0]!));
  const context = lines.slice(Math.max(0, first - CONTEXT_LINES), first);
  return context.length > 0 ? { options, context } : { options };
}

/**
 * True when `tail` is the shape `classifyBlocked` DEMOTED: a numbered option run with no dialog
 * chrome, classified `awaiting-input` rather than `menu` (#2281).
 *
 * Consumed by `AutopilotService.onBlock` (src/autopilot.ts), whose `STEERABLE_SHAPES` includes
 * `awaiting-input`: steering types text + Enter into the pane, and if the buffer is a real dialog
 * caught mid-paint that Enter answers its highlighted option. Autopilot therefore stands these
 * down and lets them surface, exactly as it does a `menu`.
 *
 * Re-derived over the same `tail` array the block carries (`BlockReason.tail`, i.e. what
 * `classifyBlocked` classified), so it agrees with the demotion by construction.
 */
export function looksLikeDemotedMenu(tail: string[]): boolean {
  return captureOptionRun(tail).length >= 2 && !hasDialogChrome(tail);
}

/**
 * #2779: undo the #2281 demotion when a PreToolUse hook says an AskUserQuestion / ExitPlanMode dialog
 * is open — the hook is the evidence the missing chrome would have been, so a chrome-less numbered
 * run is that dialog caught mid-paint, not prose. Likewise chrome without a run: a dialog taller
 * than the tail (or the pane) has lost option 1, so no run can start; it promotes with no options
 * and the hook's data or the terminal answers it. Anything else is returned unchanged. The caller
 * decides whether a hooked dialog is pending; this only reshapes.
 */
export function promoteDemotedMenu(reason: BlockReason): BlockReason {
  if (reason.shape !== "awaiting-input") return reason;
  const run = captureOptionRun(reason.tail);
  if (run.length >= 2) return { ...reason, shape: "menu", options: run };
  return hasDialogChrome(reason.tail) ? { ...reason, shape: "menu", options: [] } : reason;
}

/**
 * Classify a blocked agent's terminal tail into an actionable shape. Never throws.
 *
 * A `menu` needs BOTH a contiguous 1..n option run AND dialog chrome (#2281). The run alone is
 * prose an agent printed as often as a dialog the CLI rendered, and a forged menu is worse than a
 * stale card: its options are clickable and type `1`/`2` into a PTY that may be mid-turn. A
 * chrome-less run degrades to `awaiting-input`, where the poller's spinner / queued-input
 * suppression (src/poller.ts → `suppressAwaitingInput`) applies.
 *
 * The cost is bounded and self-correcting: a real dialog read MID-PAINT, before its caret or
 * footer has landed, shows as `awaiting-input` for one `reclassifyMs` cadence and upgrades to a
 * `menu` with its options on the next read.
 *
 * A footer ANCHORED to the pane's bottom is a dialog even without a run in the tail (#3654): one
 * taller than the tail has lost option 1. Prose can't sit there, because the input box renders
 * below it. With a run recovered from the whole pane, any footer qualifies. Without one, only a
 * selecting footer does, and the `menu` has no options: a dialog with unnumbered choices, or one
 * whose option 1 is off the pane, is answered in the terminal.
 */
export function classifyBlocked(text: string): BlockReason {
  const tail = tailLines(text);

  const run = captureOptionRun(tail);
  if (run.length >= 2 && hasDialogChrome(tail)) return { shape: "menu", options: run, tail };

  const anchored = tail.slice(-FOOTER_ANCHOR_LINES);
  if (anchored.some((l) => DIALOG_FOOTER_RE.test(l))) {
    const tall = recoverTallDialog(text, tail);
    if (tall) return { shape: "menu", ...tall, tail };
    if (anchored.some((l) => SELECTING_FOOTER_RE.test(l))) {
      return { shape: "menu", options: [], tail };
    }
  }

  if (tail.some((l) => YES_NO_RE.test(l))) {
    return {
      shape: "yes-no",
      options: [
        { label: "Yes", send: "y" },
        { label: "No", send: "n" },
      ],
      tail,
    };
  }

  return { shape: "awaiting-input", options: [], tail };
}

// The rule a dialog draws above itself. Its content is indented, so a rule inside a command or a file
// it shows never starts at column 0.
const DIALOG_RULE_RE = /^─{3,}$/;
// A (y/n) line nothing was typed after: at most a bracketed default and punctuation follow.
const WAITING_YES_NO_RE =
  /(?:\(\s*y\s*\/\s*n\s*\)|\[\s*y\s*\/\s*n\s*\])\s*(?:\([^()]*\)|\[[^[\]]*\])?\s*[:?>]?$/i;

/** What the prompt `reason` was classified from asks. Null for a block that is no such prompt. */
export function promptText(visible: string, reason: UnidentifiedBlock): PromptText | null {
  const lines = tailLines(visible, Infinity);
  if (reason.shape === "yes-no") {
    const asked = lines.findLastIndex((l) => YES_NO_RE.test(l));
    return { text: lines.slice(0, asked + 1), partial: false };
  }
  if (reason.shape !== "menu") return null;
  const option = reason.options[0];
  const first = option ? lines.findLastIndex(rendersOption(option)) : -1;
  if (first < 0) {
    const footer = lines.findLastIndex((l) => DIALOG_FOOTER_RE.test(l));
    return { text: footer < 0 ? lines : lines.slice(0, footer), partial: true };
  }
  const rule = lines.slice(0, first).findLastIndex((l) => DIALOG_RULE_RE.test(l));
  return { text: lines.slice(rule + 1, first), partial: rule < 0 };
}

/** Whether typing one of the options answers this block. A question has its own route, a menu selects
 *  on the first digit, and a (y/n) line must still wait for its answer. */
export function promptAnswerable(block: UnidentifiedBlock): boolean {
  if (!block.prompt || block.ask || block.asks?.length || block.recheckAsks?.length) return false;
  if (block.shape === "yes-no") return WAITING_YES_NO_RE.test(block.tail.at(-1) ?? "");
  return block.options.length > 0 && block.options.every(({ send }) => /^[1-9]$/.test(send));
}

/** Equal for two reads of the same prompt, wherever its caret is. */
export function promptFingerprint(block: UnidentifiedBlock): string {
  return JSON.stringify([
    block.shape,
    block.options,
    block.prompt?.text,
    block.plan?.toolUseId ?? null,
  ]);
}

const CLAUDE_MENU_RULE = /^[\s│|─]+$/;
const CLAUDE_SELECT_MARK = /^(?:\[[ xX✓]\]|[☐☑☒])\s+/;

function claudePaneRows(visible: string) {
  return visible.split("\n").flatMap((raw, row) => {
    const text = raw.replace(ANSI_RE, "").trim();
    return text && !CLAUDE_MENU_RULE.test(text) ? [{ text, row }] : [];
  });
}

function claudeDialogText(value: string): string {
  return value
    .replace(/^[\s│|]+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Absolute addresses use the physical viewport row, including empty and border rows. */
export function matchesClaudeAskMenu(
  visible: string,
  reason: BlockReason,
  ask: PendingAsk,
): number | undefined {
  if (reason.shape !== "menu") return undefined;
  const rows = claudePaneRows(visible);
  const footer = rows
    .slice(-FOOTER_ANCHOR_LINES)
    .findIndex(({ text }) => SELECTING_FOOTER_RE.test(text));
  const body =
    footer < 0 ? rows : rows.slice(0, Math.max(0, rows.length - FOOTER_ANCHOR_LINES) + footer);
  const first = body.findLastIndex(({ text }) => OPTION_RE.exec(text)?.[1] === "1");
  if (first < 1) return undefined;
  const choices = body.slice(first).map(({ text }) => text);
  for (const question of ask.questions) {
    if (!matchesClaudeChoices(choices, question.options, footer >= 0)) continue;
    const row = claudePromptRow(body.slice(0, first), claudeDialogText(question.question));
    if (row !== undefined) return row;
  }
  return undefined;
}

/** Physical row of the native plan menu, used to anchor its occurrence in pane history. */
export function matchesClaudePlanMenu(visible: string, reason: BlockReason): number | undefined {
  if (reason.shape !== "menu") return undefined;
  const rows = claudePaneRows(visible);
  const footer = rows
    .slice(-FOOTER_ANCHOR_LINES)
    .findIndex(({ text }) => DIALOG_FOOTER_RE.test(text));
  const end = footer < 0 ? rows.length : rows.length - FOOTER_ANCHOR_LINES + footer;
  const choices = rows.slice(0, end);
  const first = choices.findLastIndex(({ text }) => OPTION_RE.exec(text)?.[1] === "1");
  if (first < 0) return undefined;
  const menu = choices.slice(first);
  const options = captureOptionRun(menu.map(({ text }) => text));
  if (
    (footer >= 0 || menu.some(({ text }) => CARET_OPTION_RE.test(text))) &&
    /^Yes\b/i.test(options[0]?.label ?? "") &&
    /^Tell Claude what to change\b/i.test(options.at(-1)?.label ?? "") &&
    /^Tell Claude what to change\b/i.test(OPTION_RE.exec(menu.at(-1)!.text)?.[3] ?? "")
  )
    return menu[0]?.row;
  return undefined;
}

export function hasClaudePlanDeparture(visible: string, succeeded = false): boolean {
  const rows = claudePaneRows(visible);
  return rows.some(
    ({ text }, i) =>
      /^Interrupted · What should Claude do instead\?$/.test(text) ||
      (succeeded && text === "Exited plan mode") ||
      (text === "❯" && /\? for shortcuts/.test(rows[i + 1]?.text ?? "")),
  );
}

function claudePromptRow(
  rows: ReturnType<typeof claudePaneRows>,
  prompt: string,
): number | undefined {
  let observed = "";
  for (const { text, row } of rows.toReversed()) {
    observed = `${claudeDialogText(text)} ${observed}`.trim();
    if (observed === prompt) return row;
    if (observed.length >= prompt.length) break;
  }
  return undefined;
}

function matchesClaudeChoices(
  rows: string[],
  options: PendingAsk["questions"][number]["options"],
  hasFooter: boolean,
): boolean {
  if (!hasFooter && !rows.some((line) => CARET_OPTION_RE.test(line))) return false;
  let count = 0;
  let description = "";
  for (const line of rows) {
    const option = OPTION_RE.exec(line);
    if (!option) {
      const part = claudeDialogText(line);
      if (description !== part && !description.startsWith(`${part} `)) return false;
      description = description.slice(part.length).trim();
      continue;
    }
    if (Number(option[1]) !== ++count) return false;
    const label = claudeDialogText(option[3]!.replace(CLAUDE_SELECT_MARK, ""));
    const native = options[count - 1];
    if (!matchesClaudeOption(label, native)) return false;
    description = claudeDialogText(native?.description ?? "");
  }
  return count >= options.length;
}

function matchesClaudeOption(
  label: string,
  option: PendingAsk["questions"][number]["options"][number] | undefined,
): boolean {
  return option
    ? claudeDialogText(option.label) === label
    : /^(?:Type something\.?|Chat about this)$/.test(label);
}

export function matchesClaudeAskReview(visible: string, ask: PendingAsk): boolean {
  if (ask.questions.length === 1 && !ask.questions[0]?.multiSelect) return false;
  const rows = claudePaneRows(visible).map(({ text }) => claudeDialogText(text));
  const [submit, cancel] = rows.slice(-2);
  if (
    !/^(?:[❯>]\s*)?1\. Submit answers$/.test(submit ?? "") ||
    !/^(?:[❯>]\s*)?2\. Cancel$/.test(cancel ?? "") ||
    ![submit, cancel].some((line) => CARET_OPTION_RE.test(line ?? "")) ||
    rows.at(-3) !== "Ready to submit your answers?"
  )
    return false;
  const heading = rows.lastIndexOf("Review your answers");
  if (heading < 0) return false;
  const summary = rows.slice(heading + 1, -3).join("\n");
  const questions = [...summary.matchAll(/^●\s+([^\n]*(?:\n(?![●→])[^\n]+)*)\n→ /gm)];
  return (
    questions.length === ask.questions.length &&
    questions.every(
      (match, index) =>
        claudeDialogText(match[1]!) === claudeDialogText(ask.questions[index]!.question),
    )
  );
}

/** Completion receipts are allowed only in the positioned output after the predecessor's menu. */
export function matchesClaudeAskReceipt(visible: string, answers: Record<string, string>): boolean {
  const rows = claudePaneRows(visible).map(({ text }) => text);
  const expected = Object.entries(answers).map(([question, answer]) =>
    claudeDialogText(`${question} → ${answer}`),
  );
  if (!expected.length) return false;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i] !== "● User answered Claude's questions:") continue;
    const receipt: string[] = [];
    for (const row of rows.slice(i + 1)) {
      const answer = /^(?:⎿\s*)?·\s+(.+)$/.exec(row);
      if (!answer) break;
      receipt.push(claudeDialogText(answer[1]!));
    }
    if (receipt.length === expected.length && expected.every((answer) => receipt.includes(answer)))
      return true;
  }
  return false;
}

export function hasClaudeNormalPrompt(visible: string): boolean {
  const [prompt, hints] = claudePaneRows(visible).slice(-2);
  return prompt?.text === "❯" && /\? for shortcuts/.test(hints?.text ?? "");
}

/**
 * Pure detector: decides whether an idle session is quota-exhausted and which kind.
 * Returns a `BlockReason` of `shape: "quota"` with the matching `quotaKind` and
 * `tail` set to the relevant findings array, or `null` when not exhausted.
 */
export function quotaBlockReason(
  session: Session,
  review: ReviewVerdict | null,
  gate: PlanGate | null,
  now: number,
): BlockReason | null {
  // Guard: running session is still working — never fire prematurely.
  if (session.status === "running") return null;

  // Plan gate (pre-execution domain): check first. The plan-gate quota is a pre-execution
  // concern; outside the plan phase the retained gate is inert.
  if (
    gate !== null &&
    session.planPhase === "planning" &&
    gate.decision === "changes_requested" &&
    gate.round >= gate.cap
  ) {
    return { shape: "quota", quotaKind: "plan", options: [], tail: gate.findings };
  }

  // Critic cases (only when no plan match), in precedence order.
  if (review !== null) {
    // Error ceiling: critic can't produce a real verdict.
    if (review.errorRound >= review.addressCap) {
      return { shape: "quota", quotaKind: "error", options: [], tail: review.findings };
    }
    // Review ceiling: reviewed 2*cap times without ever going clean.
    if (review.streakReviews >= 2 * review.addressCap) {
      return { shape: "quota", quotaKind: "review", options: [], tail: review.findings };
    }
    // Rework stall: auto-address held at cap.
    if (addressStallStatus(review, now) === "stalled") {
      return { shape: "quota", quotaKind: "rework", options: [], tail: review.findings };
    }
  }

  return null;
}
