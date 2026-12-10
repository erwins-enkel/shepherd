/** Activity fuse: one bar that every agent activity refills and that burns down over the stall
 *  window, for the running row's bottom edge and the chat's working line. Pure + unit-tested. */

/** Burn-down span. Equals the server's 8-min stall threshold (src/stall.ts
 *  DEFAULT_STALL.stallMs), so an empty fuse coincides with the stall alarm. Kept as a
 *  literal because the UI does not import server code. */
export const FUSE_MS = 8 * 60_000;

/** Window for "recent" tool-uses: they brighten the fill, and a failure in it turns it red. */
export const RECENT_MS = 60_000;

/** Below this level (≈6 of 8 min quiet) the fill goes neutral instead of amber. */
export const QUIET_BELOW = 0.25;

/** One pass of the scanner light at the reference tempo; the component scales its playback
 *  rate by SWEEP_BASE_MS / sweepMs so a tempo change never makes the light jump. */
export const SWEEP_BASE_MS = 2_800;

type FuseTone = "starting" | "empty" | "error" | "quiet" | "active";

export interface FuseState {
  tone: FuseTone;
  /** Fill, 1 (just refilled) … 0 (empty: stalled). */
  level: number;
  /** Fill opacity from tool-uses in the last minute, 0.55 … 1. */
  intensity: number;
  /** Tool-uses in the last minute. */
  recent: number;
  /** One pass of the scanner light: faster with more recent tool-uses, a slow drift once quiet
   *  or before the first activity, 0 (no light) once empty. */
  sweepMs: number;
}

/** The slice of `SessionActivity` the fuse reads. Structural on purpose: importing ./types
 *  would drag the UI's api module into the root typecheck, which loads this file through
 *  test/strip-window-invariant.test.ts. */
interface FuseInput {
  lastActivityTs: number;
  recentTs: readonly number[];
  recentErrTs: readonly number[];
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/**
 * The fuse for a session's activity at `nowMs`. `level` measures `lastActivityTs` (the newest
 * transcript record of any kind) — the same gap src/stall.ts isStalled checks — so the fuse is
 * empty exactly when the stall check trips. No activity yet reads `starting`, never stalled.
 */
export function fuseState(activity: FuseInput | undefined, nowMs: number): FuseState {
  if (!activity || activity.lastActivityTs === 0)
    return { tone: "starting", level: 0, intensity: 0, recent: 0, sweepMs: 3_200 };

  const level = clamp01(1 - (nowMs - activity.lastActivityTs) / FUSE_MS);
  let recent = 0;
  let newest = 0;
  for (const ts of activity.recentTs) {
    if (ts <= 0) continue;
    const age = nowMs - ts;
    if (age >= 0 && age < RECENT_MS) recent++;
    if (ts > newest) newest = ts;
  }
  const intensity = Math.min(1, 0.55 + 0.15 * recent);

  let tone: FuseTone;
  if (level === 0) tone = "empty";
  else if (newest > 0 && nowMs - newest < RECENT_MS && activity.recentErrTs.includes(newest))
    tone = "error";
  else if (level < QUIET_BELOW) tone = "quiet";
  else tone = "active";
  return { tone, level, intensity, recent, sweepMs: sweepMs(tone, recent) };
}

function sweepMs(tone: FuseTone, recent: number): number {
  if (tone === "empty") return 0;
  if (tone === "quiet") return 4_200;
  if (recent >= 4) return 900;
  if (recent >= 2) return 1_400;
  if (recent === 1) return 2_000;
  return SWEEP_BASE_MS;
}
