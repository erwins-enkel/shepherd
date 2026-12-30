<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { getDiagnostics, fixDiagnostic, setDiagnosticAccepted } from "#lib/api.js";
  import { type DiagnosticCheck } from "#lib/types.js";
  import DiagnoseRows from "#lib/components/DiagnoseRows.svelte";
  import DrainClaimDiagnostics from "./DrainClaimDiagnostics.svelte";
  import PwaInstallRow from "#lib/components/PwaInstallRow.svelte";
  import { toasts } from "#lib/toasts.svelte.js";
  import { m } from "#lib/paraglide/messages.js";
  import HighlightText from "./HighlightText.svelte";
  import { unresolvedFixKey, type UnresolvedFixKey } from "#lib/diagnostics-copy.js";

  // Exhaustive key→message map. Typing it as a Record over the closed `UnresolvedFixKey` union is
  // what keeps `unresolvedFixKey` honest: adding a branch there without a message here fails the
  // build, which a dynamic `m[key]()` lookup would only have failed at runtime.
  const UNRESOLVED_FIX_MSG: Record<UnresolvedFixKey, () => string> = {
    diagnostics_fix_unresolved: m.diagnostics_fix_unresolved,
    diagnostics_fix_unresolved_code: m.diagnostics_fix_unresolved_code,
    diagnostics_fix_unresolved_host_capacity: m.diagnostics_fix_unresolved_host_capacity,
    diagnostics_fix_unresolved_tmp_inodes: m.diagnostics_fix_unresolved_tmp_inodes,
  };

  let {
    claimTarget = null,
    initialDiagnostics = null,
    query = "",
    onherdrupdate,
    onaskassistant,
  }: {
    claimTarget?: import("#lib/components/repo-switcher/drain-notice.js").ClaimTarget | null;
    /** The store's latest checks, followed live; loaded fresh on tab open if absent. */
    initialDiagnostics?: DiagnosticCheck[] | null;
    /** Active settings-search query — highlights the panel\'s indexed labels. */
    query?: string;
    /** Open the shared herdr recovery/update modal. */
    onherdrupdate?: () => void;
    /** Ask the Operator Assistant a question (#1446): the page closes Settings and types it. */
    onaskassistant?: (question: string) => void;
  } = $props();

  // A failing check's "Ask the assistant": the question names the check and state as displayed.
  const askAboutCheck = $derived(
    onaskassistant
      ? (check: string, state: string) =>
          onaskassistant(m.operator_assistant_ask_check({ check, state }))
      : undefined,
  );

  // Diagnose tab — local checks + re-run state.
  let diagChecks = $state<DiagnosticCheck[] | null>(untrack(() => initialDiagnostics ?? null));
  // Follow later pushes while Settings is open: a change in another section re-checks (#4763).
  $effect(() => {
    if (initialDiagnostics) diagChecks = initialDiagnostics;
  });
  let diagBusy = $state(false);
  let claimRefreshToken = $state(0);
  let diagError = $state<string | null>(null);

  async function rerunDiagnostics() {
    if (diagBusy) return;
    diagBusy = true;
    claimRefreshToken++;
    diagError = null;
    try {
      const snap = await getDiagnostics(true);
      diagChecks = snap.checks;
    } catch {
      diagError = m.diagnostics_rerun_error();
    } finally {
      diagBusy = false;
    }
  }

  // One-click fix: run the check's remediation server-side, re-render from the
  // re-probed snapshot. Fail closed on two levels: a non-2xx surfaces a 12s,
  // deduped failure toast (and rethrows so DiagnoseRows clears busy); a 2xx whose
  // re-probe shows the target check STILL not ok (the command exited 0 but didn't
  // clear it) surfaces a 12s "unresolved" toast — never a green success.
  async function fixCheck(checkId: string) {
    try {
      const snap = await fixDiagnostic(checkId);
      diagChecks = snap.checks;
      const target = snap.checks.find((c) => c.id === checkId);
      const cleared = target?.state === "ok";
      if (cleared) {
        toasts.info(m.diagnostics_fix_success(), { duration: 3000 });
      } else {
        // A code fix (fixActionKey, no shell command) that didn't clear needs code-appropriate
        // wording — "the command ran" is wrong for a config seed / a set-property. Each code fix
        // carries its own unresolved copy; the selection lives in `unresolvedFixKey` so it is
        // testable without rendering this panel (#1862).
        const unresolved = UNRESOLVED_FIX_MSG[unresolvedFixKey(target)]();
        toasts.info(unresolved, {
          alert: true,
          key: `diagnose-fix:${checkId}`,
        });
      }
    } catch {
      toasts.info(m.diagnostics_fix_failed(), {
        alert: true,
        key: `diagnose-fix:${checkId}`,
      });
      throw new Error("fix failed");
    }
  }

  // Accept / revoke (#4313): display-only on the server; the store's pip follows the WS push.
  async function acceptCheck(checkId: string, accepted: boolean) {
    try {
      diagChecks = (await setDiagnosticAccepted(checkId, accepted)).checks;
    } catch {
      toasts.info(accepted ? m.diagnostics_accept_failed() : m.diagnostics_unaccept_failed(), {
        alert: true,
        key: `diagnose-accept:${checkId}`,
      });
      throw new Error("accept failed");
    }
  }

  onMount(async () => {
    // Seed diagnose tab: if no pre-seeded checks from the store, fetch once on mount.
    if (diagChecks === null) {
      try {
        const snap = await getDiagnostics();
        diagChecks = snap.checks;
      } catch {
        // diagnostics unavailable — panel shows empty state gracefully
      }
    }
  });
</script>

<div class="rc">
  <span class="micro"><HighlightText text={m.diagnostics_title()} {query} /></span>
  <p class="hint"><HighlightText text={m.diagnostics_subtitle()} {query} /></p>
</div>
<DiagnoseRows
  checks={diagChecks}
  onfix={fixCheck}
  {onherdrupdate}
  onask={askAboutCheck}
  onaccept={acceptCheck}
/>
<!-- Client-only: install/standalone state can't come from /api/diagnostics, so this
     row renders independently of the server snapshot's load/fail/empty state. -->
<PwaInstallRow />
<DrainClaimDiagnostics {claimTarget} refreshToken={claimRefreshToken} />
{#if diagError}
  <p class="hint err">{diagError}</p>
{/if}
<button type="button" class="run" disabled={diagBusy} onclick={rerunDiagnostics}>
  {diagBusy ? m.common_loading() : m.diagnostics_rerun()}
</button>

<style>
  .micro {
    font-size: var(--fs-meta);
    letter-spacing: 0.18em;
    text-transform: uppercase;
    color: var(--color-muted);
  }
  .err {
    color: var(--color-red);
    font-size: var(--fs-meta);
    margin-top: 2px;
  }
  .run {
    border: 1px solid var(--color-amber);
    color: var(--color-amber);
    background: transparent;
    padding: 9px 14px;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    font: inherit;
    font-size: var(--fs-meta);
    cursor: pointer;
    box-shadow: inset 0 0 18px -10px var(--color-amber);
  }
  .run:disabled {
    opacity: 0.5;
    cursor: default;
    box-shadow: none;
  }
  .rc {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .rc .hint {
    color: var(--color-faint);
    font-size: var(--fs-meta);
    margin: 0;
  }

  @media (max-width: 768px) {
    .run {
      min-height: 44px;
    }
  }
</style>
