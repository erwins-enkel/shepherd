// Answering a sandboxed agent's GitHub requests (an opt-in gh permission #4119, access to another
// repo) and revoking what was granted: shared by the Terminal strips, the Chat cards and the
// header grant badge.
import { m } from "#lib/paraglide/messages.js";
import {
  ApiError,
  resolveGhPermissionRequest,
  resolveSharedRepoRequest,
  revokeGhGrant as revokeGrantApi,
  revokeSharedRepo as revokeSharedRepoApi,
} from "#lib/api.js";
import type { GhOptInPermission, RepoAccess, SharedRepoRequest } from "#lib/types.js";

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

/** The operator's answer to a shared-repo request: the access for this session, for every session of
 *  the project (`read` only), or none. */
export type SharedRepoAnswer = "session" | "always" | "deny";

/** A failed answer, and the request it is shown with. */
export interface SharedRepoAnswerError {
  requestId: string;
  text: string;
}

/** What a request's prompt says; `always`: can the project's list take it? */
export function sharedRepoRequestText(request: SharedRepoRequest): {
  title: string;
  scope: string;
  always: boolean;
} {
  return request.access === "create_issues"
    ? {
        title: m.shared_repo_request_issues_title(),
        scope: m.shared_repo_request_issues_scope(),
        always: false,
      }
    : { title: m.shared_repo_request_title(), scope: m.shared_repo_request_scope(), always: true };
}

/** POST the answer to exactly `request`, naming the access its prompt showed; null when it landed. `openRequestId` reads the
 *  session's open request once the server replied: a "no longer open" refusal belongs next to the
 *  request that took its place, any other failure to the one answered. Never throws. */
export async function answerSharedRepoRequest(
  sessionId: string,
  request: SharedRepoRequest,
  answer: SharedRepoAnswer,
  openRequestId: () => string | undefined,
): Promise<SharedRepoAnswerError | null> {
  const { id: requestId, access = "read" } = request;
  try {
    await resolveSharedRepoRequest(
      sessionId,
      answer === "deny"
        ? { requestId, outcome: "denied" }
        : { requestId, outcome: "granted", access, remember: answer === "always" },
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

/** DELETE the session's access to a repo. Never throws. */
export async function revokeSharedRepo(
  sessionId: string,
  repo: string,
  access: RepoAccess,
): Promise<GhGrantResult> {
  try {
    await revokeSharedRepoApi(sessionId, repo, access);
    return { ok: true };
  } catch (e) {
    return failure(e, m.shared_repo_revoke_failed());
  }
}
