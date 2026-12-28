/**
 * Manual-operator-step carrier parsing (#1059, epic #1056 P1).
 *
 * Manual operator steps = work a human must do around merge/deploy that the diff itself can't
 * perform (flip a feature flag, set an env var, run a one-off backfill, restart a worker, DNS
 * cutover, seed a record). Today they live only in PR prose and are silently lost when auto-merge
 * or an inattentive operator lands the PR and archives the session. This module is the PURE
 * detection half: given a PR body, it returns the structured steps so the band can surface them
 * on the backlog row + carry them into the Done recap. NO I/O — the forge supplies the body.
 *
 * Two carriers, both read from the single already-fetched PR body (no extra I/O, no new forge
 * method):
 *  1. PRIMARY — a fenced ```shepherd:manual-steps block: each `- [ ]` / `- [x]` line is a step.
 *  2. ADDITIVE — `Manual-Step:` trailer-form lines anchored at column 0 (outside the fence), so a
 *     `Manual-Step:` substring quoted inside prose or a blockquote can't match.
 * A leading `POST-MERGE:` (case-insensitive) on either form marks the step post-merge.
 *
 * Commit-message git trailers (which would need a new forge.prCommits() + squash-survival
 * analysis) are intentionally out of scope here — a follow-up.
 */

/** Stable parsed shape persisted on the session + carried into the recap checklist. */
export interface ManualStep {
  /** Deterministic id by final output order (`ms1`, `ms2`, …) — pure, test-stable. */
  id: string;
  /** Display text, with checkbox + `POST-MERGE:` prefix stripped. */
  text: string;
  /** True when the step must happen after the PR merges (leading `POST-MERGE:`). */
  postMerge: boolean;
}

/** The fence that opens/closes the primary carrier block. */
const FENCE_OPEN = /^```shepherd:manual-steps[ \t]*$/i;
const FENCE_CLOSE = /^```[ \t]*$/;
/** A markdown task-list line inside the fence: `- [ ] text` / `- [x] text` / `* [X] text`. */
const TASK_LINE = /^[ \t]*[-*][ \t]+\[([ xX])\][ \t]*(.*)$/;
/** A `Manual-Step:` trailer line, anchored at column 0 (no leading whitespace / blockquote). */
const TRAILER_LINE = /^Manual-Step:[ \t]*(.+)$/i;
/** A leading `POST-MERGE:` marker on a step's text (case-insensitive). */
const POST_MERGE_PREFIX = /^POST-MERGE:[ \t]*/i;

/** A raw step before dedupe: its text (POST-MERGE stripped), post-merge flag and checkbox state. */
interface RawStep {
  text: string;
  postMerge: boolean;
  done: boolean;
}

/** Split a step's raw text into its post-merge flag + cleaned text. */
function splitPostMerge(raw: string, done = false): RawStep {
  const postMerge = POST_MERGE_PREFIX.test(raw);
  const text = raw.replace(POST_MERGE_PREFIX, "").trim();
  return { text, postMerge, done };
}

/** Normalize for dedupe: collapse whitespace + lowercase. Run BOTH new and stored text through
 *  this same normalizer before keying the Set (house rule: dedupe in normalized space). */
export function normalizeStepText(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Pull every `- [ ]` / `- [x]` line out of all ```shepherd:manual-steps fences. Order-preserving;
 * tolerant of an unclosed final fence (reads to end of body). Non-list lines inside the fence are
 * ignored. Returns the raw lines AND the body with those fences removed (so trailer parsing can't
 * re-match lines that lived inside a fence).
 */
function extractBlockSteps(body: string): { steps: RawStep[]; bodyWithoutFences: string } {
  const lines = body.split(/\r?\n/);
  const steps: RawStep[] = [];
  const kept: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (!inFence) {
      if (FENCE_OPEN.test(line)) {
        inFence = true;
        continue; // drop the opening fence from the trailer-scan body
      }
      kept.push(line);
      continue;
    }
    // inside a fence
    if (FENCE_CLOSE.test(line)) {
      inFence = false;
      continue; // drop the closing fence too
    }
    const m = TASK_LINE.exec(line);
    if (m) steps.push(splitPostMerge(m[2]!.trim(), m[1] !== " "));
    // non-list lines inside the fence are dropped (not kept for trailer scan)
  }
  return { steps, bodyWithoutFences: kept.join("\n") };
}

/** Pull `Manual-Step:` trailer lines from the fence-stripped body (column-0 anchored). */
function extractTrailerSteps(bodyWithoutFences: string): RawStep[] {
  const steps: RawStep[] = [];
  for (const line of bodyWithoutFences.split(/\r?\n/)) {
    const m = TRAILER_LINE.exec(line);
    if (m) steps.push(splitPostMerge(m[1]!.trim()));
  }
  return steps;
}

/** A parsed step plus its checkbox state (`- [x]` → done; trailer steps are never done). */
export interface ManualStepWithState extends ManualStep {
  done: boolean;
}

/**
 * Parse the manual operator steps a PR body still leaves open: a ticked `- [x]` step is done, so it
 * neither gates auto-merge nor is owed after the merge. Pure; no I/O. Empty / malformed body → [].
 */
export function parseManualSteps(prBody: string): ManualStep[] {
  return parseManualStepChecklist(prBody)
    .filter((s) => !s.done)
    .map(({ text, postMerge }, i) => ({ id: `ms${i + 1}`, text, postMerge }));
}

/**
 * Every declared step with its checkbox state. Block steps first (primary), then trailer steps
 * (additive). Merge + dedupe in normalized space: first occurrence wins for display text;
 * `postMerge` / `done` are true if ANY source marks them. Used by the epic landing PR (#3103) so
 * already-done child steps stay done.
 */
export function parseManualStepChecklist(prBody: string): ManualStepWithState[] {
  if (!prBody) return [];
  const { steps: blockSteps, bodyWithoutFences } = extractBlockSteps(prBody);
  const trailerSteps = extractTrailerSteps(bodyWithoutFences);

  const byKey = new Map<string, RawStep>();
  for (const s of [...blockSteps, ...trailerSteps]) {
    if (!s.text) continue; // skip empty steps (e.g. `- [ ]` with no text)
    const key = normalizeStepText(s.text);
    if (!key) continue;
    const existing = byKey.get(key);
    if (existing) {
      // keep first text, OR the post-merge + done flags across duplicates
      if (s.postMerge) existing.postMerge = true;
      if (s.done) existing.done = true;
    } else {
      byKey.set(key, { ...s });
    }
  }

  return [...byKey.values()].map((s, i) => ({
    id: `ms${i + 1}`,
    text: s.text,
    postMerge: s.postMerge,
    done: s.done,
  }));
}

/** True when `next` has a blocking (non-`POST-MERGE`) step that `prev` did not — one an earlier
 *  acknowledgement cannot have covered. Compared in normalized space, so a reworded step is new. */
export function addsBlockingStep(prev: ManualStep[], next: ManualStep[]): boolean {
  const known = new Set(prev.filter((s) => !s.postMerge).map((s) => normalizeStepText(s.text)));
  return next.some((s) => !s.postMerge && !known.has(normalizeStepText(s.text)));
}

/**
 * Set the checkbox of each fenced step named in `ticks` (keyed by {@link normalizeStepText}),
 * changing nothing but the character inside `[ ]`. Every duplicate of a step is set, because the
 * parser reads a step as done when any of them is ticked. Returns null when nothing changes:
 * already in that state, or no checkbox (a `Manual-Step:` trailer).
 */
export function tickStepsInBody(body: string, ticks: ReadonlyMap<string, boolean>): string | null {
  let inFence = false;
  const next = body
    .split("\n")
    .map((raw) => {
      const line = raw.replace(/\r$/, "");
      if (!inFence) {
        inFence = FENCE_OPEN.test(line);
        return raw;
      }
      if (FENCE_CLOSE.test(line)) {
        inFence = false;
        return raw;
      }
      const m = TASK_LINE.exec(line);
      const done = m && ticks.get(normalizeStepText(splitPostMerge(m[2]!.trim()).text));
      if (!m || done == null || done === (m[1] !== " ")) return raw;
      return raw.replace(/\[[ xX]\]/, done ? "[x]" : "[ ]");
    })
    .join("\n");
  return next === body ? null : next;
}
