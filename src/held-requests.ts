/**
 * Agent requests held in memory until the operator answers: one open request per session, a bounded
 * long-poll for the agent (Claude Code's HTTP MCP transport aborts a call at 60s), and a delayed
 * steer for an answer no waiting call received. Gone on restart, which fails the agent's in-flight
 * tool call, so it re-asks. Shared by gh permission requests (src/gh-grant.ts, #4119) and shared-repo
 * requests (src/shared-repo-grant.ts).
 */
import type { EventHub } from "./events";

export type RequestOutcome = "granted" | "denied";
export type RequestWaitResult = RequestOutcome | "pending";

/** Deliver text into a session's live pane (SessionService.reply); false = didn't land. */
export type RequestSteer = (sessionId: string, text: string) => Promise<boolean>;

/** How long an undelivered answer waits for the agent's own next call before it is steered. */
const UNDELIVERED_STEER_DELAY_MS = 10_000;

/** Send a steer about a request or grant; a failure is logged under `tag`, never thrown. */
export function sendRequestSteer(
  tag: string,
  steer: RequestSteer,
  sessionId: string,
  text: string,
): Promise<void> {
  return steer(sessionId, text).then(
    (landed) => {
      if (!landed) console.warn(`[${tag}] ${sessionId}: steer did not land (pane not live)`);
    },
    (err: unknown) => console.warn(`[${tag}] ${sessionId}: steer failed:`, err),
  );
}

interface Entry<R> {
  request: R;
  key: string;
  waiters: Set<(outcome: RequestOutcome) => void>;
}

export type HeldRequestState<R> =
  | { status: "open"; request: R }
  /** Another request (`request`) is still open; nothing was opened. */
  | { status: "busy"; request: R }
  | { status: RequestOutcome };

export interface HeldRequestsDeps<R> {
  events: Pick<EventHub, "emit" | "subscribe">;
  /** Event carrying a session's current request (`null` once resolved or dropped). */
  event: string;
  /** Log tag. */
  tag: string;
  /** Text for an answer still undelivered after `steerDelayMs`. */
  steerText: (key: string, outcome: RequestOutcome, request: R) => string;
  /** Absent = no steers. */
  steer?: RequestSteer;
  steerDelayMs?: number;
}

export class HeldRequests<R extends { id: string }> {
  readonly #entries = new Map<string, Entry<R>>();
  /** An outcome no waiting call received (answered between two long-polls), held for the agent's
   *  next call with the same key. */
  readonly #undelivered = new Map<string, { key: string; outcome: RequestOutcome; request: R }>();
  readonly #deps: HeldRequestsDeps<R>;

  constructor(deps: HeldRequestsDeps<R>) {
    this.#deps = deps;
    deps.events.subscribe((event, data) => {
      if (event !== "session:archived") return;
      const id = (data as { id: string }).id;
      this.resolve(id, "denied");
      this.#undelivered.delete(id);
    });
  }

  get(sessionId: string): R | null {
    return this.#entries.get(sessionId)?.request ?? null;
  }

  /** Every open request, keyed by session id (bootstrap GET). */
  snapshot(): Record<string, R> {
    return Object.fromEntries([...this.#entries].map(([id, e]) => [id, e.request]));
  }

  /**
   * Open (or re-attach to) the session's request for `key`: one already open for it is returned
   * unchanged, and an answer given while no call waited is returned once. While a request for
   * another key is open nothing changes (`busy`).
   */
  open(sessionId: string, key: string, build: () => R): HeldRequestState<R> {
    const existing = this.#entries.get(sessionId);
    if (existing)
      return { status: existing.key === key ? "open" : "busy", request: existing.request };
    const undelivered = this.#undelivered.get(sessionId);
    if (undelivered?.key === key) {
      this.#undelivered.delete(sessionId);
      return { status: undelivered.outcome };
    }
    const request = build();
    this.#entries.set(sessionId, { request, key, waiters: new Set() });
    this.#deps.events.emit(this.#deps.event, { id: sessionId, request });
    return { status: "open", request };
  }

  /** Wait up to `ms` for request `requestId` to resolve; `pending` when the window runs out. A
   *  request no longer open reads `denied`. `signal` ends only the wait, never the request. */
  wait(
    sessionId: string,
    requestId: string,
    ms: number,
    signal?: AbortSignal,
  ): Promise<RequestWaitResult> {
    const entry = this.#entries.get(sessionId);
    if (!entry || entry.request.id !== requestId) return Promise.resolve("denied");
    return new Promise((resolve) => {
      const finish = (result: RequestWaitResult) => {
        clearTimeout(timer);
        entry.waiters.delete(onOutcome);
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onOutcome = (outcome: RequestOutcome) => finish(outcome);
      const onAbort = () => finish("pending");
      const timer = setTimeout(() => finish("pending"), ms);
      entry.waiters.add(onOutcome);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Drop `key`'s held outcome so no steer repeats it: the agent learned it another way, or a
   *  revoke superseded it. */
  acknowledge(sessionId: string, key: string): void {
    if (this.#undelivered.get(sessionId)?.key === key) this.#undelivered.delete(sessionId);
  }

  /** `key`'s held grant no longer holds: drop it, so neither the next call nor a steer reports it.
   *  A held denial stays. */
  dropGranted(sessionId: string, key: string): void {
    if (this.#undelivered.get(sessionId)?.outcome === "granted") this.acknowledge(sessionId, key);
  }

  /** Resolve the session's open request. False when it has none. */
  resolve(sessionId: string, outcome: RequestOutcome): boolean {
    const entry = this.#entries.get(sessionId);
    if (!entry) return false;
    this.#entries.delete(sessionId);
    if (entry.waiters.size === 0) {
      const held = { key: entry.key, outcome, request: entry.request };
      this.#undelivered.set(sessionId, held);
      this.#steerIfStillHeld(sessionId, held);
    }
    for (const w of [...entry.waiters]) w(outcome);
    this.#deps.events.emit(this.#deps.event, { id: sessionId, request: null });
    return true;
  }

  /** After the grace window, steer `held` if it is still the session's undelivered outcome (not
   *  consumed by a call, acknowledged, replaced, or dropped on archive). */
  #steerIfStillHeld(
    sessionId: string,
    held: { key: string; outcome: RequestOutcome; request: R },
  ): void {
    const { steer, steerText, tag } = this.#deps;
    if (!steer) return;
    setTimeout(() => {
      if (this.#undelivered.get(sessionId) !== held) return;
      void sendRequestSteer(tag, steer, sessionId, steerText(held.key, held.outcome, held.request));
    }, this.#deps.steerDelayMs ?? UNDELIVERED_STEER_DELAY_MS);
  }
}
