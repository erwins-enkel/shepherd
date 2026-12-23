<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import type { AgentReport } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import { keyedMessages } from "#lib/keyed-messages.js";
  import { statusTip } from "#lib/tooltips/statusTip.svelte.js";
  import type { TooltipExplanation } from "#lib/tooltips/content.js";
  import { anchorPopover } from "#lib/floating-anchor.js";
  import { agentReports } from "#lib/reviews.svelte.js";
  import { coachTarget } from "#lib/actions/coachTarget.svelte.js";
  import { ApiError, dismissAgentReports } from "#lib/api.js";

  // Harness/environment problems the agent filed with the `report_problem` MCP tool. Hover
  // explains them; when `interactive`, a click opens a small non-modal popover with the full
  // reports and Dismiss. Report text is agent-authored: it only ever renders as plain text.
  let { sessionId, interactive = true }: { sessionId: string; interactive?: boolean } = $props();

  const reports = $derived(agentReports.for(sessionId));
  const category = keyedMessages(m, ["agent_report_cat_"]);
  const label = (r: AgentReport) => category(`agent_report_cat_${r.category}`)?.() ?? r.category;

  let open = $state(false);
  let busy = $state(false);
  let error = $state<string | null>(null);
  let btnEl = $state<HTMLButtonElement | null>(null);
  let popEl = $state<HTMLDivElement | null>(null);
  const popId = $props.id();

  const when = (at: number) =>
    new Date(at).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });

  const tip = $derived<TooltipExplanation>({
    title: m.agent_report_tip_title({ count: reports.length }),
    summary: m.agent_report_tip_summary(),
    sections: [
      {
        label: m.agent_report_tip_reports(),
        text: "",
        full: true,
        rows: reports.map((r) => ({
          text: `${label(r)}: ${r.message}`,
          aside: when(r.ts),
          tone: "warn" as const,
        })),
      },
      { label: m.agent_report_tip_next(), text: m.agent_report_tip_next_body() },
    ],
    footer: interactive ? [m.agent_report_tip_click()] : [],
  });

  function close() {
    open = false;
    error = null;
    if (btnEl?.isConnected) btnEl.focus();
  }

  async function dismiss() {
    busy = true;
    error = null;
    try {
      await dismissAgentReports(sessionId);
      agentReports.drop(sessionId);
      open = false;
    } catch (e) {
      error =
        e instanceof ApiError && e.serverAuthored ? e.message : m.agent_report_dismiss_failed();
    } finally {
      busy = false;
    }
  }

  // Reports cleared elsewhere (dismissed in another client, archive) → drop a stale popover.
  $effect(() => {
    if (open && reports.length === 0) open = false;
  });

  $effect(() => {
    if (!open || !btnEl || !popEl) return;
    try {
      popEl.showPopover();
    } catch {
      return;
    }
    popEl.querySelector<HTMLButtonElement>(".arb-dismiss")?.focus();
    return anchorPopover(btnEl, popEl, 6, "bottom-start");
  });

  // Esc and outside pointerdown dismiss (deferred a tick so the opening click can't close it).
  $effect(() => {
    if (!open) return;
    function onKeydown(e: KeyboardEvent) {
      if (e.key === "Escape") close();
    }
    function onPointerdown(e: PointerEvent) {
      const t = e.target as Node;
      if (!popEl?.contains(t) && !btnEl?.contains(t)) close();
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

{#if reports.length}
  {#if interactive}
    <button
      bind:this={btnEl}
      class="arb-chip"
      type="button"
      aria-label={m.agent_report_badge_aria({ count: reports.length })}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls={open ? popId : undefined}
      onclick={() => {
        error = null;
        open = !open;
      }}
      {@attach fromAction(statusTip, () => ({ text: tip, navigates: true }))}
      {@attach fromAction(coachTarget, () => "agent-problem-reports")}
    >
      {m.agent_report_badge({ count: reports.length })}
    </button>
  {:else}
    <span class="arb-chip" {@attach fromAction(statusTip, () => ({ text: tip }))}>
      {m.agent_report_badge({ count: reports.length })}
    </span>
  {/if}
{/if}

{#if open && reports.length}
  <!-- Small anchored, non-blocking popover (no scrim per the design-system rule). -->
  <div
    bind:this={popEl}
    id={popId}
    class="arb-pop"
    role="dialog"
    aria-label={m.agent_report_menu_label()}
    popover="manual"
  >
    <ul class="arb-list">
      {#each reports as r (r.id)}
        <li>
          <div class="arb-meta">
            <span class="arb-cat">{label(r)}</span>
            <span class="arb-time">{when(r.ts)}</span>
          </div>
          <p class="arb-msg">{r.message}</p>
          {#if r.detail}
            <details>
              <summary>{m.agent_report_detail()}</summary>
              <pre class="arb-detail">{r.detail}</pre>
            </details>
          {/if}
        </li>
      {/each}
    </ul>
    <button class="arb-dismiss" type="button" disabled={busy} aria-busy={busy} onclick={dismiss}>
      {m.agent_report_dismiss()}
    </button>
    {#if error}
      <p class="arb-error" role="alert">{error}</p>
    {/if}
  </div>
{/if}

<style>
  /* Same chip geometry as the grant / plan-gate chips beside it. Amber: something in the harness
     needs a look, not a verdict. */
  .arb-chip {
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
  }
  button.arb-chip {
    cursor: pointer;
  }
  button.arb-chip:hover,
  button.arb-chip[aria-expanded="true"] {
    background: var(--color-hover);
  }
  button.arb-chip:focus-visible {
    outline: 2px solid var(--color-line-bright);
    outline-offset: 2px;
  }
  [popover].arb-pop {
    position: fixed;
    inset: auto;
    margin: 0;
    width: min(380px, calc(100vw - 16px));
    max-height: min(60vh, 480px);
    overflow-y: auto;
    padding: 8px;
    background: var(--color-panel);
    border: 1px solid var(--color-line-bright);
    border-radius: 3px;
    color: var(--color-ink);
    box-shadow: 0 8px 24px color-mix(in srgb, var(--color-bg) 70%, transparent);
  }
  .arb-list {
    list-style: none;
    margin: 0 0 8px;
    padding: 0;
    display: grid;
    gap: 10px;
  }
  .arb-meta {
    display: flex;
    justify-content: space-between;
    gap: 8px;
    font-size: var(--fs-micro);
    font-family: var(--font-mono);
    color: var(--color-muted);
  }
  .arb-cat {
    color: var(--color-amber);
  }
  .arb-msg {
    margin: 2px 0 0;
    font-size: var(--fs-base);
    overflow-wrap: anywhere;
  }
  details summary {
    cursor: pointer;
    font-size: var(--fs-micro);
    color: var(--color-muted);
  }
  .arb-detail {
    margin: 4px 0 0;
    padding: 6px;
    max-height: 160px;
    overflow: auto;
    font-size: var(--fs-micro);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    background: var(--color-inset);
    border-radius: 2px;
  }
  .arb-dismiss {
    display: block;
    width: 100%;
    padding: 9px 11px;
    border: 0;
    border-radius: 2px;
    background: transparent;
    color: var(--color-ink);
    font: inherit;
    font-size: var(--fs-base);
    text-align: left;
    cursor: pointer;
  }
  .arb-dismiss:hover:not(:disabled),
  .arb-dismiss:focus-visible {
    background: var(--color-hover);
    outline: none;
  }
  .arb-dismiss:disabled {
    cursor: progress;
    opacity: 0.7;
  }
  .arb-error {
    margin: 4px 11px 0;
    color: var(--color-red);
    font-size: var(--fs-micro);
  }
</style>
