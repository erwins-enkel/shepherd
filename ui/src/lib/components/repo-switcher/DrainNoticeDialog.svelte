<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { dialog } from "#lib/a11yDialog.js";
  import { onDestroy } from "svelte";
  import { repoSettingsWindow } from "#lib/repo-settings-window.svelte.js";
  import { getBacklog, getIssue, listPullRequests } from "#lib/api.js";
  import { basename } from "#lib/basename.js";
  import { m } from "#lib/paraglide/messages.js";
  import { repos } from "#lib/repos.svelte.js";
  import type { HerdStore } from "#lib/store.svelte.js";
  import type { BacklogPayload, DrainStatus } from "#lib/types.js";
  import { firstSafeHttpUrl } from "#lib/url.js";
  import { pausedText } from "../queue-strip";
  import { drainDestination, noticeAction, noticeHelp, type ClaimTarget } from "./drain-notice";

  let {
    drain,
    store,
    onclose,
    onclaims,
    onbacklog,
    onsettings,
    onsession,
  }: {
    drain: DrainStatus;
    store: HerdStore;
    onclose: () => void;
    onclaims: (target: ClaimTarget) => void;
    onbacklog: (payload: BacklogPayload, path: string, epic?: number) => void;
    onsettings: (tab: "diagnose" | "session" | "machines") => void;
    onsession: (id: string) => void;
  } = $props();

  const target = $derived(
    drainDestination(drain, store.sessions, store.remoteSessions, repos.entries),
  );
  const repo = $derived(repos.nameFor(drain.repoPath) ?? basename(drain.repoPath));
  const claims = $derived(target.kind === "claims");
  const title = $derived(
    drain.reason === "orphaned_claims" ? m.drain_claims_title() : pausedText(drain),
  );
  let link = $state<{ url: string; label: string } | null>(null);
  let resolving = $state(false);
  let opening = $state(false);
  let failed = $state(false);

  $effect(() => {
    const dest = target;
    link = null;
    resolving = dest.kind === "review";
    if (dest.kind !== "review") return;
    const path = drain.repoPath;
    const child = store.epics[`${path}#${drain.epicParent}`]?.children.find(
      (c) => c.number === dest.child,
    );
    let current = true;
    async function resolveReview(number: number, pr?: number) {
      if (pr) {
        const result = await listPullRequests(path).catch(() => null);
        const url = firstSafeHttpUrl(
          result?.prs.find((p) => p.number === pr)?.url,
          child?.archivedReview?.number === pr ? child.archivedReview.url : null,
        );
        if (url) return { url, label: m.notice_open_pr({ number: pr }) };
      }
      const url =
        firstSafeHttpUrl(child?.url) ??
        firstSafeHttpUrl((await getIssue(path, number).catch(() => null))?.url);
      return url ? { url, label: m.notice_open_child({ number }) } : null;
    }
    void resolveReview(
      dest.child,
      dest.pr ?? child?.prNumber ?? child?.elsewhere?.prNumber ?? undefined,
    ).then((result) => {
      if (current) {
        link = result;
        resolving = false;
      }
    });
    return () => {
      current = false;
    };
  });

  let closed = false;
  onDestroy(() => {
    closed = true;
  });

  async function navigate() {
    if (opening || resolving) return;
    opening = true;
    failed = false;
    try {
      const dest = target;
      const path = drain.repoPath;
      switch (dest.kind) {
        case "review":
        case "backlog": {
          const payload = await getBacklog();
          if (closed) return;
          const entry = repos.entries.find((r) => r.realPath === path || r.path === path);
          const project = payload.projects.find((p) => p.path === path || p.path === entry?.path);
          if (!project) {
            failed = true;
            return;
          }
          onclose();
          onbacklog(payload, project.path, dest.kind === "backlog" ? dest.epic : undefined);
          return;
        }
        case "claims":
          onclose();
          onclaims({ repoPath: path, issue: dest.issue });
          return;
        case "session":
          onclose();
          onsession(dest.id);
          return;
        case "repo":
          onclose();
          repoSettingsWindow.open(dest.repoPath, { section: dest.section, field: dest.field });
          return;
        case "settings":
          onclose();
          onsettings(dest.tab);
          return;
      }
    } catch {
      failed = true;
    } finally {
      opening = false;
    }
  }
</script>

<div
  class="overlay scrim notice"
  role="presentation"
  onclick={(e) => {
    if (e.target === e.currentTarget) onclose();
  }}
>
  <div
    class="card"
    role="dialog"
    aria-modal="true"
    aria-labelledby="drain-notice-title"
    {@attach fromAction(dialog, () => ({ onclose }))}
  >
    <h2 id="drain-notice-title">{title}</h2>
    <dl>
      <dt>{m.notice_repo()}</dt>
      <dd><strong>{repo}</strong><br /><code>{drain.repoPath}</code></dd>
      {#if drain.epicParent}<dt>{m.notice_epic_label()}</dt>
        <dd>#{drain.epicParent}</dd>{/if}
      {#if drain.detail && !claims}<dt>{m.notice_detail()}</dt>
        <dd><code>{drain.detail}</code></dd>{/if}
    </dl>
    {#if claims && drain.reason !== "claim_check_failed" && drain.claimDiagnostics?.length}
      <ul>
        {#each drain.claimDiagnostics as claim (claim.number)}<li>
            #{claim.number}
            {claim.title}
          </li>{/each}
      </ul>
    {/if}
    <p>{noticeHelp(drain, target)}</p>
    {#if failed}<p role="alert">{m.notice_backlog_failed({ repo })}</p>{/if}
    <div class="actions">
      {#if link}
        <!-- eslint-disable svelte/no-navigation-without-resolve -- verified external forge link -->
        <a
          class="gbtn primary"
          href={firstSafeHttpUrl(link.url) ?? undefined}
          target="_blank"
          rel="noopener noreferrer"
          onclick={onclose}
        >
          {link.label}
        </a>
        <!-- eslint-enable svelte/no-navigation-without-resolve -->
      {:else}
        <button
          class="gbtn primary"
          disabled={resolving}
          aria-disabled={opening || resolving}
          onclick={navigate}
        >
          {resolving || opening ? m.common_loading() : noticeAction(target)}
        </button>
      {/if}
      <button class="gbtn" onclick={onclose}>{m.common_close()}</button>
    </div>
  </div>
</div>

<style>
  .notice {
    z-index: 100;
    display: grid;
    place-items: center;
    padding: 16px;
  }
  .card {
    width: min(100%, 32rem);
    max-height: 85dvh;
    overflow: auto;
    overflow-wrap: anywhere;
    background: var(--color-panel);
    border: 1px solid var(--color-line);
    padding: 20px;
    color: var(--color-ink);
  }
  h2 {
    font-size: var(--fs-lg);
    margin: 0 0 1rem;
  }
  dt {
    color: var(--color-muted);
    font-size: var(--fs-meta);
    margin-top: 0.75rem;
  }
  dd {
    margin: 0.25rem 0 0;
  }
  code {
    font-family: var(--font-mono);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .gbtn {
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--color-line);
    background: var(--color-inset);
    color: var(--color-ink);
    cursor: pointer;
  }
  .primary {
    color: var(--color-amber);
  }
</style>
