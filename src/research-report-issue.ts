import type { EventHub } from "./events";
import { GithubForge, type ResearchIssueReceipt } from "./forge/github";
import type { ResolveForge } from "./forge/resolve";
import { execFileAsync } from "./instrument";
import { restrictedGhToken } from "./membrane-state";
import { instanceId } from "./remote-instances/identity";
import { projectResearchResult } from "./session-attention";
import type { SessionStore } from "./store";
import { sessionIssue } from "./target-repo";
import type { Session } from "./types";

type Report = { title: string; body: string };
type PublicationResponse = {
  status: number;
  body: { error: string } | ReturnType<typeof projectResearchResult>;
};

interface PublicationDeps {
  store: SessionStore;
  events?: Pick<EventHub, "emit">;
  resolveForge?: ResolveForge;
  researchIssueToken?: (session: Session) => Promise<string | null>;
}

function failure(status: number, error: string): PublicationResponse {
  return { status, body: { error } };
}

function confirmed(store: SessionStore, session: Session, url: string): PublicationResponse {
  return { status: 200, body: projectResearchResult(instanceId(store), session.id, url) };
}

/** Return a fallback status only when the session has neither a result nor a pending publication. */
function publicationUnavailable(
  store: SessionStore,
  session: Session,
  status: 422 | 503,
  error: string,
): PublicationResponse {
  const state = store.getResearchIssuePublication(session.id, session.repoPath);
  if (state?.url) return confirmed(store, session, state.url);
  return failure(state?.publication ? 409 : status, error);
}

function currentTracker(deps: PublicationDeps, repoPath: string) {
  const forge = deps.resolveForge?.(repoPath, { fresh: true });
  if (!(forge instanceof GithubForge)) return null;
  const slug = forge.researchIssueSlug;
  return slug ? { forge, slug } : null;
}

async function researchIssueToken(session: Session): Promise<string | null> {
  if (session.sandboxApplied !== "trusted") return restrictedGhToken(session.repoPath);
  const { stdout } = await execFileAsync("gh", ["auth", "token", "--hostname", "github.com"], {
    timeout: 5000,
  });
  return stdout.trim() || null;
}

async function createReportIssue(
  deps: PublicationDeps,
  session: Session,
  forge: GithubForge,
  token: string,
  report: Report,
): Promise<ResearchIssueReceipt | PublicationResponse> {
  const { store } = deps;
  const { id, repoPath } = session;
  if (!store.reserveResearchIssue(id, repoPath)) {
    const url = store.getResearchIssuePublication(id, repoPath)?.url;
    return url
      ? confirmed(store, session, url)
      : failure(409, "research issue publication pending");
  }
  const result = await forge.createResearchIssue(token, report);
  if (result.kind !== "created") {
    if (result.kind === "rejected") {
      store.releaseResearchIssue(id, repoPath);
      return failure(502, "GitHub refused research issue creation");
    }
    return failure(502, "research issue creation outcome unknown");
  }
  const { receipt } = result;
  const start = sessionIssue(session);
  if (
    start?.number === receipt.number &&
    (start.repoPath === repoPath || currentTracker(deps, start.repoPath)?.slug === receipt.slug)
  )
    return failure(502, "GitHub returned the session's start issue");
  if (!store.recordResearchIssueReceipt(id, repoPath, receipt))
    return failure(409, "research publication no longer belongs to this session");
  return receipt;
}

async function prepareResearchIssue(
  deps: PublicationDeps,
  session: Session,
  receipt: ResearchIssueReceipt | null,
): Promise<{ forge: GithubForge; token: string } | PublicationResponse> {
  const { id, repoPath } = session;
  const { store } = deps;
  const tracker = currentTracker(deps, repoPath);
  if (!tracker)
    return publicationUnavailable(
      store,
      session,
      422,
      "research issue publication requires a github.com tracker",
    );
  if (receipt && receipt.slug !== tracker.slug)
    return failure(409, "research issue tracker has changed");
  const token = await (deps.researchIssueToken ?? researchIssueToken)(session).catch(
    () => null, // best-effort: return a fixed failure without exposing credential errors
  );
  if (!token)
    return publicationUnavailable(
      store,
      session,
      503,
      "GitHub authentication unavailable for this session",
    );

  const current = store.get(id);
  if (current?.repoPath !== repoPath || current.sandboxApplied !== session.sandboxApplied)
    return failure(409, "research session changed during publication");
  const fresh = currentTracker(deps, repoPath);
  if (fresh?.slug !== tracker.slug) return failure(409, "research issue tracker has changed");
  return { forge: fresh.forge, token };
}

export async function publishResearchReportIssue(
  deps: PublicationDeps,
  id: string,
  report: Report,
): Promise<PublicationResponse> {
  const { store } = deps;
  const session = store.get(id);
  if (
    !session?.research ||
    session.operatorAssistant ||
    session.terminal ||
    session.status === "archived"
  )
    return failure(404, "research session not found");
  const { repoPath } = session;
  const state = store.getResearchIssuePublication(id, repoPath);
  if (state?.url) return confirmed(store, session, state.url);
  if (state?.publication === "creating")
    return failure(409, "research issue creation in progress or outcome unknown");

  const prepared = await prepareResearchIssue(deps, session, state?.publication ?? null);
  if ("status" in prepared) return prepared;
  const { forge, token } = prepared;
  const receipt =
    state?.publication ?? (await createReportIssue(deps, session, forge, token, report));
  if ("status" in receipt) return receipt;
  const url = await forge.verifyResearchIssue(token, receipt);
  if (!url)
    return failure(502, "research issue verification failed; retry this publication request");
  const recorded = store.confirmResearchIssue(id, repoPath, receipt, url);
  if (!recorded) return failure(409, "research publication no longer belongs to this session");
  if (recorded.changed) deps.events?.emit("session:attention-changed", { id });
  return confirmed(store, session, recorded.url);
}
