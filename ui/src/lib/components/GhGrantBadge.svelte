<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import type { RepoAccess, Session } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import { statusTip } from "#lib/tooltips/statusTip.svelte.js";
  import type { TooltipExplanation } from "#lib/tooltips/content.js";
  import { anchorPopover } from "#lib/floating-anchor.js";
  import { coachTarget } from "#lib/actions/coachTarget.svelte.js";
  import { revokeGhGrant, revokeSharedRepo, type GhGrantResult } from "#lib/gh-grant.js";

  // Extra GitHub access the operator granted this sandboxed session, one chip each beside the
  // plan-gate chip: an opt-in gh permission (#4119) or another repo it may read or create issues in. Hover/focus explains it (statusTip); a click opens a small non-modal
  // popover with Revoke, so revoking is one deliberate step and never a hover accident.
  let {
    session,
    coach = false,
  }: {
    session: Pick<Session, "id" | "ghGrants" | "sharedRepoGrants">;
    coach?: boolean;
  } = $props();

  interface Grant {
    key: string;
    label: string;
    /** Names the kind of access for assistive tech. */
    aria: string;
    menuLabel: string;
    revokeLabel: string;
    tip: TooltipExplanation;
    revoke: () => Promise<GhGrantResult>;
  }

  let openFor = $state<string | null>(null);
  let busy = $state(false);
  let error = $state<string | null>(null);
  let btnEls = $state<Record<string, HTMLButtonElement | undefined>>({});
  let popEl = $state<HTMLDivElement | null>(null);
  const popId = $props.id();

  const grantedByLabel = (by: string) =>
    by.startsWith("token:")
      ? m.gh_grant_by_token({ name: by.slice("token:".length) })
      : m.gh_grant_by_operator();

  const when = (at: number) =>
    new Date(at).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });

  const permissionGrants = $derived(
    (session.ghGrants ?? []).map(({ permission, grantedAt, grantedBy }): Grant => ({
      key: permission,
      label: permission,
      aria: m.gh_grant_badge_aria({ permission }),
      menuLabel: m.gh_grant_menu_label({ permission }),
      revokeLabel: m.gh_grant_revoke_action({ permission }),
      tip: {
        title: m.gh_grant_tip_title({ permission }),
        summary: m.gh_grant_tip_summary({ time: when(grantedAt), who: grantedByLabel(grantedBy) }),
        sections: [
          { label: m.gh_grant_tip_allows(), text: m.gh_grant_tip_allows_body() },
          { label: m.gh_grant_tip_revoke(), text: m.gh_grant_tip_revoke_body() },
        ],
        footer: [m.gh_grant_tip_click()],
      },
      revoke: () => revokeGhGrant(session.id, permission),
    })),
  );
  /** Everything a repo chip says, per kind of access. */
  const repoGrantText = (repo: string, access: RepoAccess) =>
    access === "create_issues"
      ? {
          label: m.shared_repo_issues_badge_label({ repo }),
          aria: m.shared_repo_issues_badge_aria({ repo }),
          menuLabel: m.shared_repo_issues_menu_label({ repo }),
          revokeLabel: m.shared_repo_issues_revoke_action({ repo }),
          title: m.shared_repo_issues_tip_title({ repo }),
          allows: m.shared_repo_issues_tip_allows_body(),
          revokeBody: m.shared_repo_issues_tip_revoke_body(),
        }
      : {
          label: repo,
          aria: m.shared_repo_badge_aria({ repo }),
          menuLabel: m.shared_repo_menu_label({ repo }),
          revokeLabel: m.shared_repo_revoke_action({ repo }),
          title: m.shared_repo_tip_title({ repo }),
          allows: m.shared_repo_tip_allows_body(),
          revokeBody: m.shared_repo_tip_revoke_body(),
        };

  const repoGrants = $derived(
    (session.sharedRepoGrants ?? []).map(
      ({ repo, access = "read", grantedAt, grantedBy }): Grant => {
        const { title, allows, revokeBody, ...text } = repoGrantText(repo, access);
        return {
          key: `${access}:${repo}`,
          ...text,
          tip: {
            title,
            summary: m.shared_repo_tip_summary({
              time: when(grantedAt),
              who: grantedByLabel(grantedBy),
            }),
            sections: [
              { label: m.gh_grant_tip_allows(), text: allows },
              { label: m.gh_grant_tip_revoke(), text: revokeBody },
            ],
            footer: [m.gh_grant_tip_click()],
          },
          revoke: () => revokeSharedRepo(session.id, repo, access),
        };
      },
    ),
  );
  const grants = $derived([...permissionGrants, ...repoGrants]);
  const open = $derived(grants.find((g) => g.key === openFor));

  function toggle(key: string) {
    error = null;
    openFor = openFor === key ? null : key;
  }

  function close() {
    const opener = openFor ? btnEls[openFor] : undefined;
    openFor = null;
    error = null;
    if (opener?.isConnected) opener.focus();
  }

  async function revoke(grant: Grant) {
    busy = true;
    error = null;
    const r = await grant.revoke();
    busy = false;
    if (r.ok) close();
    else error = r.error;
  }

  // The grant went away (revoked elsewhere, archive) → drop a stale popover.
  $effect(() => {
    if (openFor && !open) openFor = null;
  });

  $effect(() => {
    const ref = openFor ? btnEls[openFor] : undefined;
    if (!ref || !popEl) return;
    try {
      popEl.showPopover();
    } catch {
      return;
    }
    popEl.querySelector<HTMLButtonElement>(".ggb-revoke")?.focus();
    return anchorPopover(ref, popEl, 6, "bottom-start");
  });

  // Esc and outside pointerdown dismiss (deferred a tick so the opening click can't close it).
  $effect(() => {
    if (!openFor) return;
    function onKeydown(e: KeyboardEvent) {
      if (e.key === "Escape") close();
    }
    function onPointerdown(e: PointerEvent) {
      const t = e.target as Node;
      const opener = openFor ? btnEls[openFor] : undefined;
      if (!popEl?.contains(t) && !opener?.contains(t)) close();
    }
    const tid = setTimeout(() => {
      window.addEventListener("keydown", onKeydown);
      window.addEventListener("pointerdown", onPointerdown);
    }, 0);
    return () => {
      clearTimeout(tid);
      window.removeEventListener("keydown", onKeydown);
      window.removeEventListener("pointerdown", onPointerdown);
    };
  });
</script>

{#each grants as g (g.key)}
  <button
    bind:this={btnEls[g.key]}
    class="gh-grant-chip"
    type="button"
    aria-label={g.aria}
    aria-haspopup="dialog"
    aria-expanded={openFor === g.key}
    aria-controls={openFor === g.key ? popId : undefined}
    onclick={() => toggle(g.key)}
    {@attach fromAction(statusTip, () => ({ text: g.tip, navigates: true }))}
    {@attach fromAction(coachTarget, () =>
      coach && g.key === "workflows" ? "gh-workflows-grant" : "",
    )}
  >
    {g.label}
  </button>
{/each}

{#if open}
  {const grant = $derived(open)}
  <!-- Small anchored, non-blocking popover (no scrim per the design-system rule). -->
  <div
    bind:this={popEl}
    id={popId}
    class="ggb-pop"
    role="dialog"
    aria-label={grant.menuLabel}
    popover="manual"
  >
    <button
      class="ggb-revoke"
      type="button"
      disabled={busy}
      aria-busy={busy}
      onclick={() => revoke(grant)}
    >
      {grant.revokeLabel}
    </button>
    {#if error}
      <p class="ggb-error" role="alert">{error}</p>
    {/if}
  </div>
{/if}

<style>
  /* Same chip geometry as the plan-gate / goal chips beside it. Amber: a widened credential is
     a live "watch this" state, not a verdict — never green. */
  .gh-grant-chip {
    display: inline-block;
    font: inherit;
    font-family: var(--font-mono);
    font-size: var(--fs-micro);
    letter-spacing: 0.08em;
    padding: 1px 6px;
    border: 1px solid color-mix(in srgb, var(--color-amber) 70%, var(--color-line));
    border-radius: 2px;
    background: transparent;
    color: var(--color-amber);
    white-space: nowrap;
    max-width: 28ch;
    overflow: hidden;
    text-overflow: ellipsis;
    cursor: pointer;
  }
  .gh-grant-chip:hover,
  .gh-grant-chip[aria-expanded="true"] {
    background: var(--color-hover);
  }
  .gh-grant-chip:focus-visible {
    outline: 2px solid var(--color-line-bright);
    outline-offset: 2px;
  }
  [popover].ggb-pop {
    position: fixed;
    inset: auto;
    margin: 0;
    max-width: min(320px, calc(100vw - 16px));
    padding: 4px;
    background: var(--color-panel);
    border: 1px solid var(--color-line-bright);
    border-radius: 3px;
    color: var(--color-ink);
    box-shadow: 0 8px 24px color-mix(in srgb, var(--color-bg) 70%, transparent);
  }
  .ggb-revoke {
    display: block;
    width: 100%;
    padding: 9px 11px;
    border: 0;
    border-radius: 2px;
    background: transparent;
    color: var(--color-red);
    font: inherit;
    font-size: var(--fs-base);
    text-align: left;
    cursor: pointer;
  }
  .ggb-revoke:hover:not(:disabled),
  .ggb-revoke:focus-visible {
    background: var(--color-hover);
    outline: none;
  }
  .ggb-revoke:disabled {
    cursor: progress;
    opacity: 0.7;
  }
  .ggb-error {
    margin: 4px 11px 6px;
    color: var(--color-red);
    font-size: var(--fs-meta);
    overflow-wrap: anywhere;
  }
  @media (pointer: coarse) {
    .ggb-revoke {
      min-height: 44px;
    }
  }
</style>
