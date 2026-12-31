<script lang="ts">
  import type { SharedRepoRequest } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import {
    answerSharedRepoRequest,
    sharedRepoRequestText,
    type SharedRepoAnswer,
    type SharedRepoAnswerError,
  } from "#lib/gh-grant.js";

  // The sandboxed agent asks to read another GitHub repo, or to create issues there. `reason` is agent text — plain text only.
  // Every click answers the request it was rendered from, so a replaced one is never granted
  // unseen. Strip chrome (`auth-*`) is styled by ViewportTermBanners' `.top-strips`.
  let { request, sessionId }: { request: SharedRepoRequest; sessionId: string } = $props();

  const text = $derived(sharedRepoRequestText(request));
  let answering = $state(false);
  let error = $state<SharedRepoAnswerError | null>(null);

  async function answer(choice: SharedRepoAnswer) {
    const answered = sessionId;
    answering = true;
    error = null;
    // This instance is reused across sessions: another session's request is no replacement.
    error = await answerSharedRepoRequest(answered, request, choice, () =>
      sessionId === answered ? request.id : undefined,
    );
    answering = false;
  }
</script>

<div class="auth-banner shared-repo-banner" role="status">
  <span class="auth-icon" aria-hidden="true">⚿</span>
  <div class="auth-text">
    <span class="auth-title">{text.title}</span>
    <span class="repo">{request.repo}</span>
    <span class="line" title={request.reason}>{request.reason}</span>
    <span class="line">{text.scope}</span>
    {#if error && error.requestId === request.id}
      <span class="line error" role="alert">{error.text}</span>
    {/if}
  </div>
  <div class="auth-actions">
    <button
      class="auth-btn primary"
      type="button"
      disabled={answering}
      onclick={() => answer("session")}
    >
      {m.shared_repo_request_session()}
    </button>
    {#if text.always}
      <button class="auth-btn" type="button" disabled={answering} onclick={() => answer("always")}>
        {m.shared_repo_request_always()}
      </button>
    {/if}
    <button class="auth-btn" type="button" disabled={answering} onclick={() => answer("deny")}>
      {m.gh_request_deny()}
    </button>
  </div>
</div>

<style>
  /* Same wrap rules as the gh permission strip: the text keeps a usable floor and the actions drop
     to their own row when the strip is narrow. */
  .shared-repo-banner,
  .shared-repo-banner .auth-actions {
    flex-wrap: wrap;
  }
  .shared-repo-banner .auth-text {
    flex: 1 1 14rem;
  }
  /* The full owner/name decides the answer: wrap it, never cut it. */
  .repo {
    color: var(--color-ink-bright);
    font-family: var(--font-mono);
    font-size: var(--fs-base);
    overflow-wrap: anywhere;
  }
  .line {
    color: var(--color-ink);
    font-size: var(--fs-base);
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    overflow: hidden;
  }
  .error {
    color: var(--color-red);
  }
</style>
