<script lang="ts">
  import { onMount } from "svelte";
  import { m } from "#lib/paraglide/messages.js";
  import { pwaRowState, type PwaRowState } from "#lib/pwa.js";
  import { pwaDocLink } from "#lib/diagnostics-docs.js";

  // Client-only: install/standalone state isn't knowable on the server, so this row
  // is rendered independently of the /api/diagnostics snapshot (issue #662). It
  // deliberately mirrors the DiagnoseRows row recipe (glyph + label + state word +
  // optional hint) with the same semantic tokens, kept self-contained so it never
  // couples to the server-fed checks list or its all-ok footer.

  // null until mounted — avoids reading window/navigator during SSR.
  let state = $state<PwaRowState | null>(null);
  onMount(() => {
    state = pwaRowState();
  });

  // glyph: ✓ slate (installed) / ⚠ amber (warning) / – muted (optional).
  // Design rule: never --color-green for healthy; ✓ uses --status-done (slate).
  // Slate stays on the glyph; the "installed" word is muted (slate text is 3.0:1).
  const glyph: Record<PwaRowState, string> = {
    installed: "✓",
    ios: "⚠",
    android: "⚠",
    optional: "–",
  };
  const color: Record<PwaRowState, string> = {
    installed: "var(--status-done)",
    ios: "var(--color-amber)",
    android: "var(--color-amber)",
    optional: "var(--color-muted)",
  };
  function stateWord(s: PwaRowState): string {
    if (s === "installed") return m.diagnostics_state_installed();
    if (s === "optional") return m.diagnostics_state_optional();
    return m.diagnostics_state_not_installed();
  }
  function hint(s: PwaRowState): string {
    if (s === "ios") return m.diagnostics_hint_pwa_ios();
    if (s === "android") return m.diagnostics_hint_pwa_android();
    if (s === "optional") return m.diagnostics_hint_pwa_optional();
    return "";
  }
</script>

{#if state !== null}
  <div class="rc">
    <div class="row-head">
      <span class="glyph" style="color:{color[state]}" aria-hidden="true">{glyph[state]}</span>
      <span class="micro label">{m.diagnostics_label_pwa_install()}</span>
      <span
        class="state-word micro"
        style="color:{state === 'installed' ? 'var(--color-muted)' : color[state]}"
      >
        {stateWord(state)}
      </span>
    </div>
    {#if state !== "installed"}
      <p class="hint">{hint(state)}</p>
    {/if}
    {#if pwaDocLink(state)}
      <div class="fix-wrap">
        <!-- eslint-disable svelte/no-navigation-without-resolve -- external PWA-install help URL -->
        <a
          class="fix doc-link micro"
          href={pwaDocLink(state)}
          target="_blank"
          rel="noopener noreferrer"
        >
          {m.diagnostics_learn_more()}<span aria-hidden="true"> ↗</span>
        </a>
        <!-- eslint-enable svelte/no-navigation-without-resolve -->
      </div>
    {/if}
  </div>
{/if}

<style>
  /* Mirrors the DiagnoseRows.svelte row recipe — same structure + tokens. */
  .rc {
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: 6px 0;
    border-top: 1px solid var(--color-line);
  }
  .row-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .glyph {
    font-size: var(--fs-base);
    width: 14px;
    text-align: center;
    flex-shrink: 0;
  }
  .label {
    flex: 1;
    color: var(--color-ink);
  }
  .state-word {
    flex-shrink: 0;
  }
  .hint {
    font-size: var(--fs-meta);
    color: var(--color-muted);
    margin: 0 0 0 22px;
    line-height: 1.5;
  }
  /* Mirrors DiagnoseRows' fix-wrap + doc-link recipe (link styled as fix button). */
  .fix-wrap {
    margin: 2px 0 0 22px;
  }
  .doc-link {
    display: inline-block;
    background: none;
    border: 1px solid var(--color-line-bright);
    border-radius: 6px;
    color: var(--color-muted);
    font: inherit;
    font-size: var(--fs-meta);
    padding: 4px 10px;
    text-decoration: none;
  }
  .doc-link:hover {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }
</style>
