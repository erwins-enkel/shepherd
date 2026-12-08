/**
 * Per-token authorization policy for minted access tokens (issue #2083).
 *
 * #2082 shipped minted tokens at full parity with `SHEPHERD_TOKEN` — every gated surface, the
 * `/pty/:id` terminal upgrade included. This module is the other half: a few coarse levels, chosen
 * once at mint time, enforced at the ONE auth seam both entry points already share (`checkAuth` in
 * server.ts, called by `makeApp.fetch` for the HTTP chain and by `serve().fetch` for the `/events`
 * and `/pty/:id` upgrades). Four levels and not thirty: scopes fine enough to need a per-route UI
 * are scopes nobody sets correctly. `answer` (#4352) is `read` plus one bound question answer.
 *
 * DENY BY DEFAULT — the whole safety argument. `read`, `answer` and `submit` are ALLOWLISTS; a route not
 * named here requires `full`. A route added tomorrow is therefore `full`-only until someone
 * deliberately edits a table in this file, and a mistake fails CLOSED (a client gets a loud 403 it
 * reports) rather than open (a token quietly reaching more than the operator granted). Do NOT
 * invert this into a denylist of "dangerous" routes: the set of dangerous routes grows silently,
 * the set of safe ones does not.
 *
 * Pure on purpose — no Request, no store, no config — so the entire per-scope matrix is testable
 * without HTTP (test/token-scopes.test.ts).
 */

/** Ordered widest-last, but the order is documentation only — `scopeAllows` is not a rank compare,
 *  because `read` and `submit` are sets of routes rather than nested privilege levels. */
export const TOKEN_SCOPES = ["read", "answer", "submit", "full"] as const;

export type TokenScope = (typeof TOKEN_SCOPES)[number];

/**
 * What a token gets when the mint request names no scope. `full` deliberately: it mirrors the
 * `scope TEXT NOT NULL DEFAULT 'full'` column default that migrates every pre-#2083 row, so a
 * script that posts `{name}` keeps minting exactly what it minted before. The MINT FORM starts on
 * `read` instead (least privilege for the operator clicking through) — the form always sends an
 * explicit scope, so the two defaults never collide.
 */
export const DEFAULT_TOKEN_SCOPE: TokenScope = "full";

export function isTokenScope(raw: unknown): raw is TokenScope {
  return typeof raw === "string" && (TOKEN_SCOPES as readonly string[]).includes(raw);
}

/**
 * `read`: status surfaces a dashboard or launcher consumes. Nothing here mutates anything
 * (`POST /api/ping` is a no-op probe; `GET /events` is the status bus, not `/pty/:id`). The
 * `/inflight` routes (#2421) are the bootstrap snapshot of facts `GET /events` already pushes to
 * this scope; their verdict parents `GET /api/reviews` / `GET /api/plan-gates` stay `full`-only.
 * Matching is exact, so listing a child grants nothing at the parent. The bar a further entry must
 * clear: a status fact about a session the token can already enumerate through `GET
 * /api/sessions`, with no verdict, no finding, no diff and no new session identifier. Per-route rationale:
 * `docs/external-task-api.md#recommended-setup-for-a-remote-agent`.
 */
const READ_ROUTES: ReadonlySet<string> = new Set([
  "GET /api/sessions",
  "POST /api/attention",
  "POST /api/attention/question",
  "GET /api/repos",
  "GET /api/repo-config/project",
  "GET /api/repo-config/machine",
  "GET /api/branches",
  "GET /api/holds",
  "GET /api/git",
  "GET /api/me",
  "POST /api/ping",
  "GET /events",
  "GET /api/reviews/inflight",
  "GET /api/plan-gates/inflight",
]);

/**
 * `submit` adds handing work IN — queue it, attach to it, file it. Nothing here drives a session
 * that is already running (no reply, no interrupt, no relaunch, no archive) and nothing reaches a
 * terminal; that is what `full` is for.
 *
 * `/api/uploads` and `/api/issues` are here because Shepherd's own Capture extension needs them
 * alongside `POST /api/sessions` (see extension/src/lib/transport.ts). Without them the shipped
 * client would be forced to `full`, which is the over-privilege this issue exists to remove.
 *
 * Route-level only: what a create BODY may ask for is policed in server.ts. Below `full`, a
 * spawn's sandbox profile may only be tightened, never loosened (`tokenProfileError`).
 */
const SUBMIT_ROUTES: ReadonlySet<string> = new Set([
  "POST /api/sessions",
  "GET /api/held",
  "POST /api/uploads",
  "POST /api/issues",
  // Where a task would run (#3527): `shepherd new --on` resolves a machine name with it. Stores and
  // sends nothing; it lists the machines a create from this token may already name.
  "POST /api/placement",
]);

/**
 * `answer` (#4352) adds exactly one write to `read`: answering ONE open single-select native
 * question under a client key, and reading that answer's receipt. The handler binds the answer to
 * the presented question (reference + revision) and refuses every other shape, so this is not a
 * steer, a start, a plan Go or terminal access — `answer-ask` (free text, multi-select, the
 * operator's panel) stays `full`. Repository grants apply as to every session route.
 */
const ANSWER_PATTERNS: readonly (readonly [string, RegExp])[] = [
  ["POST", /^\/api\/sessions\/[^/]+\/question-answers$/],
  ["GET", /^\/api\/sessions\/[^/]+\/question-answers\/[^/]+$/],
];

/** The `submit` routes carrying an id segment. Anchored, exactly one non-`/` segment — so
 *  `/api/held/x/y` matches nothing and falls through to the `full` requirement. */
const SUBMIT_PATTERNS: readonly (readonly [string, RegExp])[] = [
  ["POST", /^\/api\/held\/[^/]+\/spawn$/],
  ["PATCH", /^\/api\/held\/[^/]+$/],
  ["DELETE", /^\/api\/held\/[^/]+$/],
  // The outcome of a keyed `POST /api/sessions` (#2761): a submitter learns what became of work it
  // handed in, or withdraws a submission that has not arrived. Neither touches a running session.
  ["GET", /^\/api\/dispatches\/[^/]+$/],
  ["DELETE", /^\/api\/dispatches\/[^/]+$/],
];

/**
 * The one route EVERY scope reaches: `DELETE /api/access-tokens/{id}`, revoking a single token —
 * and, since the id itself is now checked here (see `scopeAllows`'s `selfTokenId` parameter), only
 * when `{id}` names the very token making the request.
 *
 * This is not a hole in the deny-by-default rule: a `read`/`submit` credential gets nothing out of
 * this line beyond the ability to destroy itself. Listing, minting and revoking any OTHER id stay
 * operator-session-only at the same route (`handleAccessTokens`, src/server.ts, belt-and-suspenders
 * with the id check here). It lives here rather than in `READ_ROUTES` so that nothing about it
 * reads as a read surface.
 */
const SELF_REVOKE_PATTERN = /^\/api\/access-tokens\/([^/]+)$/;

/** Strip ONE trailing slash. The dispatcher routes on `pathname.split("/").filter(Boolean)`, so
 *  `/api/sessions/` and `/api/sessions` reach the same handler and must score the same here — an
 *  exact-match table would otherwise 403 the slashed form. `/` itself is left alone. */
function normalizePath(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
}

/**
 * The gate. True when a token carrying `scope` may reach `method pathname`.
 *
 * `scope` is typed `string`, not `TokenScope`, because it arrives from a SQLite TEXT column: a
 * hand-edited or future-version row can hold anything. Such a value grants NOTHING — not `read`,
 * not `full` — which is the deny-by-default rule applied to the scope itself and not just to the
 * route table.
 *
 * Matching is exact on method + path. No prefix matching: `GET /api/sessions/abc` does not inherit
 * `GET /api/sessions`, so a per-session read stays behind `full` until it is listed here.
 *
 * `selfTokenId` is the id of the token the CALLER authenticated as (`verified.id` in `checkAuth`,
 * src/server.ts) — never taken from the request in any other way, and never trusted from anywhere
 * a caller could put an arbitrary value. The self-revoke carve-out fires only when it is given AND
 * equals the id captured out of `pathname` by `SELF_REVOKE_PATTERN`: a `read`/`submit` token may
 * therefore reach `DELETE /api/access-tokens/{id}` for its OWN id and no other — omitting the
 * argument (as every call site but `checkAuth` does) never opens the carve-out, matching the
 * deny-by-default rule the rest of this module follows.
 */
export function scopeAllows(
  scope: string,
  method: string,
  pathname: string,
  selfTokenId?: string,
): boolean {
  if (scope === "full") return true;
  // Adding a fourth level to TOKEN_SCOPES is not enough — it lands here as "unrecognized" and
  // grants NOTHING until it gets its own branch. Deliberately: a level that silently inherited
  // another's routes would be a scope nobody could reason about.
  if (scope !== "read" && scope !== "answer" && scope !== "submit") return false;
  const path = normalizePath(pathname);
  // Below the unrecognized-scope guard on purpose: a scope nobody recognizes still reaches nothing.
  if (method === "DELETE" && selfTokenId !== undefined) {
    const match = SELF_REVOKE_PATTERN.exec(path);
    if (match !== null && match[1] === selfTokenId) return true;
  }
  const key = `${method} ${path}`;
  if (READ_ROUTES.has(key)) return true;
  if (scope === "read") return false;
  if (scope === "answer") return ANSWER_PATTERNS.some(([m, re]) => m === method && re.test(path));
  return SUBMIT_ROUTES.has(key) || SUBMIT_PATTERNS.some(([m, re]) => m === method && re.test(path));
}

/**
 * `read`/`answer`/`submit` on `GET /events`: the events forwarded unchanged. Same rule as `READ_ROUTES`, for
 * the push side: an entry's payload must be something a `read`-scope route already serves (the
 * session row of `GET /api/sessions`, `GET /api/holds`, `GET /api/git`, the `/inflight` probes)
 * or invalidate an authorized snapshot by UUID. They carry no verdict, finding, plan, draft,
 * amendment, recap, terminal text or update log. New events are `full`-only until added here.
 * `sendTerminalOwners` (src/server.ts) delivers `terminal:owners` separately.
 */
const STATUS_EVENTS: ReadonlySet<string> = new Set([
  "session:new",
  "session:status",
  "session:attention-changed",
  "session:archived",
  "session:renamed",
  "session:ready",
  "session:shelved",
  "session:usage-pause",
  "session:halt",
  "session:hold",
  "session:git",
  "session:reviewing",
  "session:plangate-reviewing",
  "session:merging",
  "session:autopilot",
  "session:automerge",
  "session:goal",
  "session:manual-steps",
  "session:claude-alive",
  "session:working-blocked",
  "session:background-busy",
  "held:changed",
  "remote:sessions",
]);

/** `session:plangate` below `full`: the phase flip and whether the gate is approved. */
function planGateStatus(data: unknown): unknown {
  if (!data || typeof data !== "object") return undefined;
  const { id, planPhase, gate } = data as Record<string, unknown>;
  const out: Record<string, unknown> = { id };
  if (planPhase !== undefined) out.planPhase = planPhase;
  if (gate !== undefined)
    out.gate =
      gate && typeof gate === "object"
        ? { approved: (gate as { approved?: unknown }).approved === true }
        : null;
  return out;
}

/**
 * What a socket authenticated with `scope` receives for one `/events` frame: the payload to send,
 * or `undefined` to send nothing. `full` gets every payload untouched; an unrecognized scope gets
 * nothing, as in `scopeAllows`.
 */
export function scopeEventData(scope: string, event: string, data: unknown): unknown {
  if (scope === "full") return data;
  if (scope !== "read" && scope !== "answer" && scope !== "submit") return undefined;
  if (event === "session:plangate") return planGateStatus(data);
  return STATUS_EVENTS.has(event) ? data : undefined;
}
