import type { EventHub } from "./events";
import type { SessionStore } from "./store";
import type { BlockReason } from "./blocked";
import type { SignalKind } from "./types";
import { ACTION_REQUEST_EVENT } from "./action-request";
import { blockCategory } from "./stuck-report-core";

/** Sentinel repoPath for host-global (non-repo) signals. */
export const HOST_SIGNAL_REPO = "__host__";

/**
 * How long after an observed block event the same session+kind stays inside one EPISODE (#2242).
 *
 * The poller re-emits `session:block` on every terminal repaint of a waiting dialog: its dedup key
 * is `JSON.stringify(reason)` and `reason.tail` is the last 15 visible lines, so a scrolled
 * context, an advancing checkbox row or a live counter yields a different signature and a fresh
 * emit every `reclassifyMs` (default 3s). Measured on a live install: 181 `block` rows across 32
 * sessions in 7 days, of which 103 landed within 30s of the previous row in the same session and
 * 40 within 5s. Deduping on the payload is near-useless (181 → 169) precisely because the repaints
 * DIFFER; time adjacency is the signature that separates repaints from distinct episodes.
 */
const EPISODE_DEBOUNCE_MS = 60_000;

/**
 * Capture `block` and `stall` signals off the `session:block` event, and `action_request` signals
 * off the Action Request event (#4600). A block row carries its category as `detail`; a cleared
 * block or settled request stamps `resolvedAt` (see {@link OperatorWaits}).
 * Reply signals are captured in SessionService.reply; critic signals in ReviewService.
 * A `stall`-shaped block becomes a "stall" signal; every other shape a "block" signal.
 * A cleared block (block: null) writes no row; blocks of unknown sessions are ignored.
 *
 * DEDUPED PER EPISODE (#2242): repeated block events for the same session+kind collapse into one
 * signal row. The dedup lives HERE and not in the poller on purpose — `session:block` also drives
 * the UI block card's tail, the herdr state push and the working-while-blocked flag, all of which
 * want per-repaint accuracy; the `signals` table is the only consumer that over-counts. Keyed by
 * kind as well as session so a `stall` and a `block` in the same session never share a window
 * (`stall` is already once-per-episode via the poller's fixed `STALL_SIG`, so the window is inert
 * there — it is applied uniformly rather than special-cased).
 *
 * The window SLIDES: every observed event re-stamps the key, so an episode that keeps repainting
 * stays one episode however long it runs, and a new row needs a real `debounceMs` lull in the
 * event stream. A `block: null` clear deliberately does NOT reset it — the poller drops `lastSig`
 * in both `trySuppressSpinner` and `clearBlock`, so an episode keyed on clear events would still
 * write a fresh row on every spinner-suppression or leave-blocked flap.
 */
export function attachSignalCapture(
  events: Pick<EventHub, "subscribe">,
  store: Pick<SessionStore, "get" | "addSignal" | "resolveSignal">,
  opts?: { now?: () => number; debounceMs?: number },
): () => void {
  const now = opts?.now ?? (() => Date.now());
  const debounceMs = opts?.debounceMs ?? EPISODE_DEBOUNCE_MS;
  /** session+kind → when that key was last OBSERVED (not last written). */
  const lastSeenAt = new Map<string, number>();
  const waits = new OperatorWaits(store, debounceMs);
  return events.subscribe((event, data) => {
    if (event === ACTION_REQUEST_EVENT) {
      return waits.actionRequest(data as ActionRequestFrame, now());
    }
    if (event === "session:archived") return waits.forget((data as { id: string }).id);
    if (event !== "session:block") return;
    const { id, block } = data as { id: string; block: BlockReason | null };
    if (!block) return waits.clear(id, now());
    const s = store.get(id);
    if (!s) return;
    const kind: SignalKind = block.shape === "stall" ? "stall" : "block";
    const t = now();
    // Bound the map by the sessions currently blocking: anything past the window can no longer
    // suppress a write, so it is dead weight. Cheap — the map only ever holds blocked sessions.
    for (const [k, at] of lastSeenAt) if (t - at >= debounceMs) lastSeenAt.delete(k);
    // NUL-joined so no session id / kind pair can collide into another key.
    const key = `${s.id}\u0000${kind}`;
    const seen = lastSeenAt.has(key);
    lastSeenAt.set(key, t); // slide the window on every event, written or not
    waits.touch(key, t);
    if (seen) return; // still inside the episode → a repaint, not a new incident
    const payload = block.tail.join("\n");
    const sig = store.addSignal({
      repoPath: s.repoPath,
      sessionId: s.id,
      kind,
      payload,
      detail: kind === "block" ? blockCategory(block, payload) : null,
    });
    waits.open(key, s.id, sig.id, t);
  });
}

interface ActionRequestFrame {
  id: string;
  request: { id: string; tool: string } | null;
}

/**
 * How long each episode kept the operator waiting (#4600): the open block/stall episodes and Action
 * Requests, so their end can be stamped as the signal's `resolvedAt`.
 *
 * A block episode ends at a `block: null` clear. A clear that flaps back inside the episode is
 * simply overwritten by the next one, so the stamp is the LAST clear. An episode stays here until
 * it has been resolved and then quiet for the debounce window, or its session is archived; one
 * whose clear is never seen (a restart) keeps `resolvedAt` NULL — not measurable, never guessed.
 */
class OperatorWaits {
  /** session+kind → the open episode's signal row. */
  private readonly episodes = new Map<
    string,
    { sessionId: string; signalId: string; resolved: boolean; lastAt: number }
  >();
  /** session → its open Action Request's request id and signal row. */
  private readonly requests = new Map<string, { requestId: string; signalId: string }>();

  constructor(
    private readonly store: Pick<SessionStore, "get" | "addSignal" | "resolveSignal">,
    private readonly debounceMs: number,
  ) {}

  open(key: string, sessionId: string, signalId: string, t: number): void {
    this.episodes.set(key, { sessionId, signalId, resolved: false, lastAt: t });
  }

  /** A block event inside the episode: it is waiting (again), so the next clear ends it. */
  touch(key: string, t: number): void {
    const e = this.episodes.get(key);
    if (!e) return;
    e.lastAt = t;
    e.resolved = false;
  }

  /** A clear with no block event since the last one (a spinner flap) changes nothing. */
  clear(sessionId: string, t: number): void {
    for (const [key, e] of this.episodes) {
      if (e.resolved && t - e.lastAt >= this.debounceMs) {
        this.episodes.delete(key); // past the window: no flap can extend it any more
      } else if (e.sessionId === sessionId && !e.resolved) {
        this.store.resolveSignal(e.signalId, t);
        e.resolved = true;
        e.lastAt = t;
      }
    }
  }

  forget(sessionId: string): void {
    for (const [key, e] of this.episodes) if (e.sessionId === sessionId) this.episodes.delete(key);
    this.requests.delete(sessionId);
  }

  actionRequest({ id, request }: ActionRequestFrame, t: number): void {
    const open = this.requests.get(id);
    if (open && open.requestId === request?.id) return; // re-announced, same request
    if (open) {
      this.store.resolveSignal(open.signalId, t);
      this.requests.delete(id);
    }
    if (!request) return;
    const s = this.store.get(id);
    const sig = this.store.addSignal({
      repoPath: s?.repoPath ?? HOST_SIGNAL_REPO,
      sessionId: s ? s.id : null,
      kind: "action_request",
      payload: request.tool,
    });
    this.requests.set(id, { requestId: request.id, signalId: sig.id });
  }
}
