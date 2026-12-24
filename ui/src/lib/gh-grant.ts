// Answering a sandboxed agent's GitHub requests (an opt-in gh permission #4119, another repo to
// read) and revoking what was granted: shared by the Terminal strips, the Chat cards and the
// header grant badge.
import { m } from "#lib/paraglide/messages.js";
import {
  ApiError,
  resolveGhPermissionRequest,
  resolveSharedRepoRequest,
  revokeGhGrant as revokeGrantApi,
  revokeSharedRepo as revokeSharedRepoApi,
} from "#lib/api.js";
import type { GhOptInPermission } from "#lib/types.js";

export type GhGrantResult = { ok: true } | { ok: false; error: string };

/** The server's own `{error}` text when it sent one, else a generic localized line. */
function failureText(e: unknown, fallback: string): string {
  return e instanceof ApiError && e.serverAuthored ? e.message : fallback;
}

function failure(e: unknown, fallback: string): GhGrantResult {
  return { ok: false, error: failureText(e, fallback) };
}

/** POST the operator's answer. A 404 means it was already answered (another client, or the
 *  session ended) — the store drops the request, so it counts as done. Never throws. */
export async function answerGhPermissionRequest(
  sessionId: string,
  outcome: "granted" | "denied",
): Promise<GhGrantResult> {
  try {
    await resolveGhPermissionRequest(sessionId, outcome);
    return { ok: true };
  } catch (e) {
    if (e instanceof ApiError && e.status === 404 && e.code === undefined) return { ok: true };
    return failure(e, m.gh_grant_answer_failed());
  }
}

/** DELETE the grant. Never throws. */
export async function revokeGhGrant(
  sessionId: string,
  permission: GhOptInPermission,
): Promise<GhGrantResult> {
  try {
    await revokeGrantApi(sessionId, permission);
    return { ok: true };
  } catch (e) {
    return failure(e, m.gh_grant_revoke_failed());
  }
}

/** The operator's answer to a shared-repo request: read access for this session, for every session
 *  of the project, or none. */
export type SharedRepoAnswer = "session" | "always" | "deny";

/** A failed answer, and the request it is shown with. */
export interface SharedRepoAnswerError {
  requestId: string;
  text: string;
}

/** POST the answer to exactly request `requestId`; null when it landed. `openRequestId` reads the
 *  session's open request once the server replied: a "no longer open" refusal belongs next to the
 *  request that took its place, any other failure to the one answered. Never throws. */
export async function answerSharedRepoRequest(
  sessionId: string,
  requestId: string,
  answer: SharedRepoAnswer,
  openRequestId: () => string | undefined,
): Promise<SharedRepoAnswerError | null> {
  try {
    await resolveSharedRepoRequest(
      sessionId,
      answer === "deny"
        ? { requestId, outcome: "denied" }
        : { requestId, outcome: "granted", remember: answer === "always" },
    );
    return null;
  } catch (e) {
    const code = e instanceof ApiError ? e.code : undefined;
    if (code === "stale-request")
      return { requestId: openRequestId() ?? requestId, text: m.shared_repo_request_stale() };
    if (code === "resume-needed") return { requestId, text: m.shared_repo_request_resume() };
    return { requestId, text: failureText(e, m.gh_grant_answer_failed()) };
  }
}

/** DELETE a repo shared with the session. Never throws. */
export async function revokeSharedRepo(sessionId: string, repo: string): Promise<GhGrantResult> {
  try {
    await revokeSharedRepoApi(sessionId, repo);
    return { ok: true };
  } catch (e) {
    return failure(e, m.shared_repo_revoke_failed());
  }
}
