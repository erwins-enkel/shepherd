import {
  parseActivityObjects,
  latestRecordTs,
  readTranscriptTail,
  type ActivityEntry,
} from "./activity";
import type { CodexSpeedObservation } from "./codex-speed";
import { claudeCiPolling, type CiPolling } from "./ci-polling";
import { eachJsonlObject } from "./jsonl";
import { snapshotFrom, DEFAULT_STALL, type ActivitySnapshot } from "./stall";

/** Per-agent liveness + current-activity signal pushed to UI clients. */
export interface SessionActivity {
  /** ms epoch of the newest transcript record — the heartbeat. 0 if none yet. */
  lastActivityTs: number;
  /** Latest *meaningful* tool-use summary, verbatim (e.g. "edited poller.ts",
   *  "$ bun test"); null when the agent has produced no tool-use yet. */
  summary: string | null;
  /** ms-epoch timestamps of in-window tool-use events (oldest→newest); the UI's
   *  activity fuse brightens with the recent ones. Empty when no recent activity. */
  recentTs: number[];
  /** Subset of `recentTs` whose tool-use errored; the client's fuse turns red when the newest did. */
  recentErrTs: number[];
  /** Concrete model reported by the provider transcript, when available. */
  runtimeModel?: string;
  /** Concrete reasoning-effort tier reported by the provider transcript, when available. */
  runtimeEffort?: string;
  codexSpeedObserved?: CodexSpeedObservation;
  /** The agent is polling CI itself (#2863): its trailing tool calls only sleep and read CI.
   *  Absent when it is not. */
  ciPolling?: CiPolling;
}

export type RuntimeIdentity = Pick<
  SessionActivity,
  "runtimeModel" | "runtimeEffort" | "codexSpeedObserved"
>;

/**
 * Tools that represent internal bookkeeping rather than observable agent work.
 * When filtering for the most-meaningful recent action, these are skipped in
 * favour of the last substantive tool-use. If every entry is noise, we fall
 * back to the newest entry so we always show *something*.
 */
// Keep in sync with the bookkeeping-tool summarizers in src/activity.ts.
const NOISE_TOOLS = new Set(["TodoWrite", "TaskList", "TaskGet", "TaskUpdate", "TaskCreate"]);

/**
 * Return the summary of the newest non-noise entry in `entries` (oldest→newest).
 * Falls back to the newest entry's summary when all entries are noise.
 * Returns null for an empty list.
 */
export function latestMeaningfulSummary(entries: ActivityEntry[]): string | null {
  if (entries.length === 0) return null;
  // scan newest→oldest for the first non-noise tool
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (!NOISE_TOOLS.has(e.tool)) return e.summary;
  }
  // every entry is noise — show the newest rather than nothing
  return entries[entries.length - 1]!.summary;
}

/** Rolling span `recentTs` covers. Equals the stall threshold — the span the UI's
 *  activity fuse burns down over, so an empty fuse coincides with the stall alarm. */
export const STRIP_WINDOW_MS = DEFAULT_STALL.stallMs;

/**
 * Pure: derive an activity signal from already-parsed tool-use entries plus the
 * newest record ts. Returns null when there's no parseable activity at all
 * (e.g. a brand-new session).
 */
export function signalFrom(
  entries: ActivityEntry[],
  lastActivityTs: number,
  identity: RuntimeIdentity = {},
): SessionActivity | null {
  const summary = latestMeaningfulSummary(entries);
  // no signal yet — transcript exists but contains no parseable activity
  if (lastActivityTs === 0 && summary === null) return null;
  const cutoff = lastActivityTs - STRIP_WINDOW_MS;
  const recentTs: number[] = [];
  const recentErrTs: number[] = [];
  for (const e of entries) {
    if (e.ts <= 0 || e.ts < cutoff || e.ts > lastActivityTs) continue;
    recentTs.push(e.ts);
    if (e.status === "error") recentErrTs.push(e.ts);
  }
  return { lastActivityTs, summary, recentTs, recentErrTs, ...identity };
}

/** Newest real model named by a Claude assistant record. Synthetic control records do not
 * represent an inference model and must not replace the last concrete value. */
export function claudeRuntimeIdentity(text: string): RuntimeIdentity {
  let runtimeModel: string | undefined;
  for (const value of eachJsonlObject(text)) {
    const record = value as { type?: unknown; message?: unknown };
    if (record.type !== "assistant") continue;
    const model = (record.message as { model?: unknown } | undefined)?.model;
    if (typeof model === "string" && model !== "<synthetic>") runtimeModel = model;
  }
  return runtimeModel ? { runtimeModel } : {};
}

/** Attach a CI-polling reading to a signal (#2863); a null reading leaves it untouched. */
export function withCiPolling(
  activity: SessionActivity | null,
  ciPolling: CiPolling | null,
): SessionActivity | null {
  return activity && ciPolling ? { ...activity, ciPolling } : activity;
}

/** Pure: derive an activity signal from already-read transcript text. One JSONL parse feeds both
 *  the tool-use entries and the CI-polling walk. */
export function signalFromText(text: string): SessionActivity | null {
  const objs = [...eachJsonlObject(text)];
  return withCiPolling(
    signalFrom(parseActivityObjects(objs), latestRecordTs(text), claudeRuntimeIdentity(text)),
    claudeCiPolling(objs),
  );
}

/**
 * Synchronously derive an activity signal from a session JSONL transcript.
 * Missing/unreadable file → null ("no signal yet"). Also returns null when the
 * transcript has no parseable records at all (e.g. a brand-new session).
 * Reads only the tail of the file (bounded by MAX_TAIL_BYTES) to avoid blocking
 * the event loop on large transcripts.
 */
export function readActivitySignal(path: string): SessionActivity | null {
  let text: string;
  try {
    text = readTranscriptTail(path);
  } catch {
    return null;
  }
  return signalFromText(text);
}

/**
 * Read a session JSONL transcript ONCE and derive BOTH the stall snapshot and
 * the activity signal from a SINGLE parse — the per-tick probe for a running
 * agent. Missing/unreadable file → both null. One tail-bounded read, one
 * `parseActivityObjects`, one `latestRecordTs`, both builders fed from the result —
 * no duplicate disk read or in-memory parse per tick.
 */
export function readTranscriptSignals(path: string): {
  snapshot: ActivitySnapshot | null;
  activity: SessionActivity | null;
} {
  let text: string;
  try {
    text = readTranscriptTail(path);
  } catch {
    return { snapshot: null, activity: null };
  }
  const objs = [...eachJsonlObject(text)];
  const entries = parseActivityObjects(objs);
  const lastTs = latestRecordTs(text);
  return {
    snapshot: snapshotFrom(entries, lastTs),
    activity: withCiPolling(
      signalFrom(entries, lastTs, claudeRuntimeIdentity(text)),
      claudeCiPolling(objs),
    ),
  };
}
