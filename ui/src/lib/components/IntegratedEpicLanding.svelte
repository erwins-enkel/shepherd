<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { firstSafeHttpUrl } from "#lib/url.js";
  import type { Snippet } from "svelte";
  import type { CompletedEpic } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import { coachTarget } from "#lib/actions/coachTarget.svelte.js";
  import { deriveIntegratedEpicStatus } from "#lib/integrated-epic-status.js";
  import { protectedFilesText } from "#lib/auto-merge-banner.js";
  import { statusTip } from "#lib/tooltips/statusTip.svelte.js";
  import {
    landingCiRepairExplanation,
    landingConflictReworkExplanation,
  } from "#lib/tooltips/explanations.js";
  import GlossaryText from "./GlossaryText.svelte";
  import LandingCiStatus from "./LandingCiStatus.svelte";

  let {
    epic,
    landing = false,
    onland,
    ondismiss,
    onackmigrations,
    onresolveconflicts = () => {},
    onrepairci = async () => true,
    onopensession = () => {},
    nowMs = Date.now(),
    confirming = $bindable(false),
    children,
  }: {
    epic: CompletedEpic;
    /** The operator's land request is in flight. */
    landing?: boolean;
    onland: (repoPath: string, parent: number) => Promise<void>;
    ondismiss: (repoPath: string, parent: number) => void;
    onackmigrations: (repoPath: string, parent: number) => void;
    onresolveconflicts?: (repoPath: string, parent: number) => void;
    /** #2872: start a CI-repair agent; resolves false when it could not be started. */
    onrepairci?: (repoPath: string, parent: number) => Promise<boolean>;
    onopensession?: (id: string) => void;
    nowMs?: number;
    /** The land confirm is showing; bindable so the row's READY TO LAND pill can open it. */
    confirming?: boolean;
    children?: Snippet;
  } = $props();
  let repairStarting = $state(false);
  let repairFailed = $state(false);
  const status = $derived(deriveIntegratedEpicStatus(epic, confirming, landing));
  const total = $derived(epic.children.length);
  const included = $derived(epic.children.filter((c) => c.integrated).length);
  const pendingAck = $derived(epic.migrationPaths.length > 0 && epic.migrationsAckedAt == null);
  // #4587: protected files hold the auto-land; [] = its changed files couldn't be listed.
  const protectedHold = $derived(
    epic.landingState === "open" && epic.protectedPaths != null
      ? epic.protectedPaths.length
        ? m.integrated_epics_protected_paths({ files: protectedFilesText(epic.protectedPaths) })
        : m.integrated_epics_protected_paths_unknown()
      : null,
  );
  const ackInstead = $derived(epic.landingState !== "open" && pendingAck);
  const warnings = $derived(
    [
      protectedHold,
      ackInstead ? m.epic_migrations_pending({ count: epic.migrationPaths.length }) : null,
    ].filter((w) => w !== null),
  );
  const fieldRemoval = $derived(
    status.situation === "nothing-to-land" || status.situation === "landed",
  );
  // While a land request is in flight neither the locked Land button nor the remove footer shows.
  const lockedLand = $derived(
    epic.landingState === "open" && !status.canLand && status.situation !== "landing",
  );
  const showFooter = $derived(
    !fieldRemoval &&
      !ackInstead &&
      status.situation !== "confirming" &&
      status.situation !== "landing",
  );
  const reasonId = $props.id();
  // Forge URLs, validated once here (#2102) so every link below binds an http(s) href.
  const landingPrHref = $derived(firstSafeHttpUrl(epic.landingPrUrl));
  const parentHref = $derived.by(() => {
    const ref = epic.children.find((c) => c.url)?.url;
    return firstSafeHttpUrl(
      ref ? ref.replace(/\/\d+(?=\/?$)/, `/${epic.parentIssueNumber}`) : null,
    );
  });
  const checksHref = $derived(landingPrHref ? `${landingPrHref.replace(/\/$/, "")}/checks` : null);
  const checking = $derived(epic.landingChecks === "pending" || epic.landingMergeable === null);
  // #2872: the live repair session, else the last recorded one (server omits archived sessions).
  const repairSessionId = $derived(epic.landingCiAutomation?.repair.sessionId ?? null);
  const showCiStatus = $derived(
    status.situation === "ci-failed" ||
      status.situation === "ci-retrying" ||
      (status.situation === "repairing" && status.repairKind === "ci"),
  );
  const paused = $derived.by(() => {
    switch (epic.landingRebasePauseReason) {
      case "cap":
        return m.integrated_epics_rebase_paused_cap();
      case "conflict":
        return m.integrated_epics_rebase_paused_conflict();
      case "driver":
        return m.integrated_epics_rebase_paused_driver();
      default:
        return null;
    }
  });
  const copy = $derived.by(() => {
    const number = epic.landingPrNumber;
    const bySituation = {
      preparing: () => ({
        heading: m.integrated_epics_heading_preparing(),
        body: m.integrated_epics_body_preparing(),
        label: m.integrated_epics_status_preparing(),
        reason: "",
      }),
      checking: () => ({
        heading:
          checking && number != null
            ? m.integrated_epics_heading_checking({ number })
            : m.integrated_epics_heading_unknown(),
        body: checking ? m.integrated_epics_body_checking() : m.integrated_epics_body_unknown(),
        label: checking
          ? m.integrated_epics_status_checking()
          : m.integrated_epics_status_unknown(),
        reason: checking
          ? m.integrated_epics_land_not_ready_computing()
          : m.integrated_epics_land_not_ready_generic(),
      }),
      repairing: () => ({
        heading:
          status.repairKind === "conflicts"
            ? m.integrated_epics_heading_repairing_conflicts()
            : m.integrated_epics_heading_repairing_ci(),
        body:
          status.repairKind === "conflicts"
            ? m.integrated_epics_body_repairing_conflicts()
            : m.integrated_epics_body_repairing_ci(),
        label: m.integrated_epics_status_repairing(),
        reason: m.integrated_epics_land_not_ready_repairing(),
      }),
      "ci-retrying": () => ({
        heading:
          status.ciRetrying === "repair"
            ? m.integrated_epics_heading_ci_retrying_repair()
            : m.integrated_epics_heading_ci_retrying_reruns(),
        body:
          status.ciRetrying === "repair"
            ? m.integrated_epics_body_ci_retrying_repair()
            : m.integrated_epics_body_ci_retrying_reruns(),
        label: m.integrated_epics_status_ci_retrying(),
        reason: m.integrated_epics_land_not_ready_ci_failing(),
      }),
      "ci-failed": () => ({
        heading:
          status.ciVariant === "after-repair"
            ? m.integrated_epics_heading_ci_after_repair()
            : number != null
              ? m.integrated_epics_heading_ci_failed({ number })
              : m.integrated_epics_heading_ci_failed_nonum(),
        body:
          status.ciVariant === "after-repair"
            ? m.integrated_epics_body_ci_after_repair()
            : status.ciVariant === "drain-off"
              ? m.integrated_epics_body_ci_drain_off()
              : status.ciVariant === "unsupported"
                ? m.integrated_epics_body_ci_failed()
                : m.integrated_epics_body_ci_exhausted(),
        label: m.integrated_epics_status_ci_failed(),
        reason: m.integrated_epics_land_not_ready_ci_failing(),
      }),
      conflicts: () => ({
        heading:
          paused ??
          (number != null
            ? m.integrated_epics_heading_conflicts({ number })
            : m.integrated_epics_heading_conflicts_nonum()),
        body: status.canResolveConflicts
          ? m.integrated_epics_body_conflicts()
          : m.integrated_epics_body_paused(),
        label: paused ? m.integrated_epics_status_paused() : m.integrated_epics_status_conflicts(),
        reason: status.canResolveConflicts
          ? m.integrated_epics_land_not_ready_conflicts()
          : m.integrated_epics_land_not_ready_generic(),
      }),
      "nothing-to-land": () => ({
        heading: m.integrated_epics_heading_none(),
        body:
          included === 0
            ? m.integrated_epics_body_nothing_merged({ number: epic.parentIssueNumber })
            : m.integrated_epics_body_nothing_left(),
        label: m.integrated_epics_status_none(),
        reason: "",
      }),
      ready: () => ({
        heading: m.integrated_epics_heading_ready(),
        body: m.integrated_epics_body_ready({ pr: number!, number: epic.parentIssueNumber }),
        label: m.integrated_epics_status_ready(),
        reason: "",
      }),
      confirming: () => ({
        heading: m.integrated_epics_land_confirm_prompt({ number: number! }),
        body: m.integrated_epics_land_confirm_body({
          count: included,
          number: epic.parentIssueNumber,
        }),
        label: m.integrated_epics_status_ready(),
        reason: "",
      }),
      landing: () => ({
        heading: m.integrated_epics_heading_landing({ number: number! }),
        body: m.integrated_epics_body_landing(),
        label: m.integrated_epics_status_landing(),
        reason: "",
      }),
      landed: () => ({
        heading: m.integrated_epics_path_landed(),
        body:
          number != null
            ? m.integrated_epics_body_landed({ pr: number, number: epic.parentIssueNumber })
            : m.integrated_epics_body_landed_nonum(),
        label: m.integrated_epics_status_merged(),
        reason: "",
      }),
      error: () => ({
        heading: m.integrated_epics_landing_failed(),
        body: m.integrated_epics_body_error(),
        label: m.integrated_epics_status_error(),
        reason: "",
      }),
      "not-ready": () => ({
        heading: m.integrated_epics_heading_not_ready(),
        body: m.integrated_epics_body_not_ready(),
        label: m.integrated_epics_status_not_ready(),
        reason: m.integrated_epics_land_not_ready_generic(),
      }),
    };
    return bySituation[status.situation]();
  });
  const landingMarker = $derived(
    status.canLand
      ? "ready"
      : status.situation === "landed"
        ? "done"
        : status.situation === "ci-failed"
          ? "failure"
          : status.situation === "conflicts" || status.situation === "error"
            ? "warn"
            : ["preparing", "checking", "repairing", "ci-retrying", "landing"].includes(
                  status.situation,
                )
              ? "running"
              : "open",
  );
  const steps = $derived([
    {
      label: m.integrated_epics_path_tasks(),
      value: `${total}/${total}`,
      detail: m.integrated_epics_path_counts({ included, excluded: total - included }),
      marker: "done",
      href: null,
    },
    {
      label: m.integrated_epics_path_collected(),
      value: m.integrated_epics_path_pr_count({ count: included }),
      detail: epic.integrationBranch ?? m.integrated_epics_path_branch_unknown(),
      marker: included > 0 ? "done" : "open",
      href: null,
    },
    {
      label:
        epic.landingPrNumber != null
          ? m.integrated_epics_path_landing({ number: epic.landingPrNumber })
          : m.integrated_epics_path_landing_nonum(),
      value: copy.label,
      detail: "",
      marker: landingMarker,
      href: landingPrHref,
    },
    {
      label: m.integrated_epics_path_landed(),
      value: "",
      detail: "",
      marker: status.situation === "landed" ? "done" : "open",
      href: null,
    },
  ]);
  $effect(() => {
    if (!status.canLand) confirming = false;
  });
  $effect(() => {
    if (!status.canRepairCi) repairFailed = false;
  });
  async function handleRepairCi() {
    repairFailed = false;
    repairStarting = true;
    try {
      repairFailed = !(await onrepairci(epic.repoPath, epic.parentIssueNumber));
    } finally {
      repairStarting = false;
    }
  }
  function handleLandConfirm() {
    if (!deriveIntegratedEpicStatus(epic).canLand) return;
    confirming = false;
    void onland(epic.repoPath, epic.parentIssueNumber);
  }
</script>

<div class={["landing", { ready: status.tone === "ready", warn: status.tone === "warn" }]}>
  <section class="path" aria-label={m.integrated_epics_path_heading()}>
    <h4>{m.integrated_epics_path_heading()}</h4>
    <ol class="landing-path">
      {#each steps as step, i (i)}
        <li
          class={{
            running: step.marker === "running",
            flowing: steps[i + 1]?.marker === "running",
          }}
        >
          <span class="marker {step.marker}" aria-hidden="true">
            {step.marker === "done" ? "✓" : ""}
          </span>
          <div class="step-content">
            <div class="step-line">
              {#if step.href}
                <!-- eslint-disable svelte/no-navigation-without-resolve -- external forge URL -->
                <a
                  href={firstSafeHttpUrl(step.href) ?? undefined}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {step.label}
                </a>
                <!-- eslint-enable svelte/no-navigation-without-resolve -->
              {:else}<span>{step.label}</span>{/if}
              <span class="step-value">{step.value}</span>
            </div>
            {#if step.detail}<div class="step-detail">{step.detail}</div>{/if}
          </div>
        </li>
      {/each}
    </ol>
  </section>

  <section class="next-step" aria-label={m.integrated_epics_next_heading()}>
    <h4>{m.integrated_epics_next_heading()}</h4>
    <h3
      {@attach fromAction(coachTarget, () =>
        epic.landingRebasePauseReason ? "rebase-paused-chip" : "",
      )}
    >
      {copy.heading}
    </h3>
    <p><GlossaryText text={copy.body} /></p>
    {#if showCiStatus}<LandingCiStatus {epic} {nowMs} {onopensession} />{/if}
    {#if status.situation === "confirming" && pendingAck}
      <p class="migration-warn">
        {m.integrated_epics_land_confirm_migration_warn({ count: epic.migrationPaths.length })}
      </p>
    {/if}
    <div class="actions">
      {#if status.situation === "confirming"}
        <button class="gbtn primary" type="button" onclick={handleLandConfirm}>
          {m.integrated_epics_land_confirm()}
        </button>
        <button class="gbtn" type="button" onclick={() => (confirming = false)}>
          {m.common_cancel()}
        </button>
      {:else if status.situation === "landing"}
        <button class="gbtn primary" type="button" disabled aria-busy="true">
          {m.integrated_epics_land_in_progress()}
        </button>
      {:else if status.situation === "ready"}
        <button class="gbtn primary" type="button" onclick={() => (confirming = true)}>
          {m.integrated_epics_land()}
        </button>
      {:else if status.canRepairCi}
        <!-- #2872: primary once nothing automatic is left; secondary while Shepherd still retries. -->
        <button
          class={["gbtn", { primary: status.situation === "ci-failed" }]}
          type="button"
          disabled={repairStarting}
          {@attach fromAction(statusTip, () => ({
            text: landingCiRepairExplanation(),
            stopClickPropagation: false,
          }))}
          onclick={handleRepairCi}
        >
          {status.ciVariant === "after-repair"
            ? m.integrated_epics_repair_ci_again()
            : m.integrated_epics_repair_ci()}
        </button>
        {#if status.ciVariant === "after-repair" && repairSessionId}
          <button class="gbtn" type="button" onclick={() => onopensession(repairSessionId)}>
            {m.integrated_epics_last_session()}
          </button>
        {/if}
        {#if checksHref}
          <!-- eslint-disable svelte/no-navigation-without-resolve -- external forge URL -->
          <a class="gbtn" href={checksHref} target="_blank" rel="noopener noreferrer">
            {m.integrated_epics_view_checks()}
          </a>
          <!-- eslint-enable svelte/no-navigation-without-resolve -->
        {/if}
      {:else if (status.situation === "ci-retrying" || status.situation === "ci-failed") && checksHref}
        <!-- No agent repair here (rerun in flight, or a non-GitHub forge): checks are the action. -->
        <!-- eslint-disable svelte/no-navigation-without-resolve -- external forge URL -->
        <a
          class={["gbtn", { primary: status.situation === "ci-failed" }]}
          href={checksHref}
          target="_blank"
          rel="noopener noreferrer"
        >
          {m.integrated_epics_view_checks()}
        </a>
        <!-- eslint-enable svelte/no-navigation-without-resolve -->
      {:else if status.situation === "repairing" && repairSessionId}
        <button class="gbtn" type="button" onclick={() => onopensession(repairSessionId)}>
          {m.integrated_epics_open_session()}
        </button>
      {:else if status.situation === "conflicts" && status.canResolveConflicts}
        <button
          class="gbtn primary"
          type="button"
          {@attach fromAction(statusTip, () => ({
            text: landingConflictReworkExplanation(),
            stopClickPropagation: false,
          }))}
          onclick={() => onresolveconflicts(epic.repoPath, epic.parentIssueNumber)}
        >
          {m.integrated_epics_resolve_conflicts()}
        </button>
      {:else if status.situation === "nothing-to-land" && parentHref}
        <!-- eslint-disable svelte/no-navigation-without-resolve -- external forge URL -->
        <a class="gbtn primary" href={parentHref} target="_blank" rel="noopener noreferrer">
          {m.integrated_epics_open_issue()}
        </a>
        <!-- eslint-enable svelte/no-navigation-without-resolve -->
      {:else if status.situation === "not-ready" && landingPrHref}
        <!-- eslint-disable svelte/no-navigation-without-resolve -- external forge URL -->
        <a class="gbtn primary" href={landingPrHref} target="_blank" rel="noopener noreferrer">
          {m.integrated_epics_open_pr()}
        </a>
        <!-- eslint-enable svelte/no-navigation-without-resolve -->
      {/if}
      {#if lockedLand}
        <div class="locked-action">
          <button class="gbtn land" type="button" disabled aria-describedby={reasonId}>
            <svg
              class="lock"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              aria-hidden="true"
            >
              <rect x="3" y="7" width="10" height="7" rx="1" /><path d="M5 7V4a3 3 0 0 1 6 0v3" />
            </svg>{m.integrated_epics_land()}
          </button>
          <span class="blocked-reason" id={reasonId}>{copy.reason}</span>
        </div>
      {/if}
      {#if ackInstead}
        <button
          class="gbtn primary"
          type="button"
          onclick={() => onackmigrations(epic.repoPath, epic.parentIssueNumber)}
        >
          {m.integrated_epics_ack_migrations()}
        </button>
      {:else if fieldRemoval}
        <button
          class={["gbtn", { primary: status.situation === "landed" }]}
          type="button"
          onclick={() => ondismiss(epic.repoPath, epic.parentIssueNumber)}
        >
          {m.integrated_epics_dismiss()}
        </button>
      {/if}
    </div>
    {#if status.canRepairCi}<p class="repair-hint">{m.integrated_epics_repair_ci_hint()}</p>{/if}
    {#if repairFailed}<p class="repair-failed" role="alert">
        {m.integrated_epics_repair_ci_failed()}
      </p>{/if}
    {#each warnings as warning (warning)}<p class="migration-warn">{warning}</p>{/each}
    {#if fieldRemoval && !ackInstead}<p class="remove-hint">
        {m.integrated_epics_dismiss_hint()}
      </p>{/if}
  </section>

  {@render children?.()}

  {#if showFooter}
    <footer>
      <button
        class="gbtn"
        type="button"
        onclick={() => ondismiss(epic.repoPath, epic.parentIssueNumber)}
      >
        {m.integrated_epics_dismiss()}
      </button>
      <span class="remove-hint">{m.integrated_epics_dismiss_hint()}</span>
    </footer>
  {/if}
</div>

<style>
  .landing {
    --epic-tone: var(--status-done);
    --epic-fill: var(--color-action-quiet);
    --epic-button-ink: var(--color-on-quiet-action);
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
  }
  .landing.warn {
    --epic-tone: var(--status-warn);
    --epic-fill: var(--status-warn);
    --epic-button-ink: var(--color-on-action);
  }
  .landing.ready {
    --epic-tone: var(--color-green);
    --epic-fill: var(--color-action-ready);
    --epic-button-ink: var(--color-on-action);
  }
  h4 {
    margin: 0 0 8px;
    color: var(--color-muted);
    font-size: var(--fs-micro);
    text-transform: uppercase;
    letter-spacing: 0.08em;
  }
  h3 {
    margin: 0;
    font-size: var(--fs-base);
    color: var(--color-ink-bright);
    line-height: 1.4;
    overflow-wrap: anywhere;
  }
  p {
    margin: 6px 0 0;
    font-size: var(--fs-meta);
    color: var(--color-muted);
    line-height: 1.5;
  }
  .landing-path {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .landing-path li {
    display: flex;
    gap: 8px;
    padding-bottom: 12px;
    position: relative;
  }
  .landing-path li:last-child {
    padding-bottom: 0;
  }
  .landing-path li:not(:last-child)::before {
    content: "";
    position: absolute;
    left: 7px;
    top: 16px;
    bottom: 0;
    width: 1px;
    background: var(--color-line);
  }
  .marker {
    flex: none;
    width: 15px;
    height: 15px;
    display: grid;
    place-items: center;
    border: 1px solid var(--color-line-bright);
    border-radius: 50%;
    font-size: var(--fs-micro);
    color: var(--status-done);
  }
  .marker.done {
    border-color: var(--status-done);
  }
  .marker.running {
    position: relative;
    background: var(--status-running);
    border-color: var(--status-running);
  }
  /* Shepherd is acting on this step: an expanding halo (decorative) around the solid marker. */
  .marker.running::after {
    content: "";
    position: absolute;
    inset: -1px;
    border-radius: 50%;
    background: color-mix(in srgb, var(--status-running) 70%, transparent);
    pointer-events: none;
    animation: pip-pulse 1.8s ease-out infinite;
  }
  /* The connector into the running step carries a downward flow; reduced motion freezes it into a
     dashed amber line, which still reads as "in progress". */
  .landing-path li.flowing::before {
    width: 2px;
    left: 6.5px;
    background: repeating-linear-gradient(
      to bottom,
      var(--status-running) 0 4px,
      transparent 4px 10px
    );
    background-size: 2px 10px;
    animation: path-flow 0.9s linear infinite;
  }
  @keyframes path-flow {
    from {
      background-position: 0 0;
    }
    to {
      background-position: 0 10px;
    }
  }
  /* Indeterminate progress under the running step (decorative; hidden under reduced motion). */
  .landing-path li.running .step-content::after {
    content: "";
    display: block;
    height: 2px;
    margin-top: 6px;
    background-color: var(--color-line);
    background-image: linear-gradient(var(--status-running), var(--status-running));
    background-size: 38% 100%;
    background-repeat: no-repeat;
    animation: step-sweep 1.6s cubic-bezier(0.4, 0, 0.2, 1) infinite;
  }
  @keyframes step-sweep {
    from {
      background-position: -62% 0;
    }
    to {
      background-position: 162% 0;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    :global(html:not([data-motion="full"])) .landing-path li.running .step-content::after {
      display: none;
    }
  }
  :global(html[data-motion="reduced"]) .landing-path li.running .step-content::after {
    display: none;
  }
  .step-content {
    flex: 1;
    min-width: 0;
  }
  .step-line {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: baseline;
    gap: 6px;
    font-size: var(--fs-meta);
    color: var(--color-ink);
  }
  .step-line a {
    color: inherit;
    text-decoration: none;
  }
  .step-line a:hover {
    text-decoration: underline;
    color: var(--color-ink-bright);
  }
  .step-value,
  .step-detail {
    font-size: var(--fs-micro);
    color: var(--color-muted);
  }
  .step-detail {
    margin-top: 3px;
    overflow-wrap: anywhere;
  }
  .next-step {
    border: 1px solid color-mix(in srgb, var(--epic-tone) 55%, var(--color-line));
    background: color-mix(in srgb, var(--epic-tone) 7%, transparent);
    padding: 10px;
    min-width: 0;
  }
  .actions,
  footer,
  .locked-action {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .actions:not(:empty) {
    margin-top: 10px;
  }
  .blocked-reason,
  .remove-hint,
  .repair-hint {
    font-size: var(--fs-micro);
    color: var(--color-muted);
  }
  .migration-warn,
  .repair-failed {
    color: var(--status-warn);
  }
  .gbtn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    background: transparent;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: var(--color-muted);
    font-size: var(--fs-meta);
    letter-spacing: 0.08em;
    padding: 4px 8px;
    cursor: pointer;
    text-decoration: none;
    text-align: left;
  }
  .gbtn:hover:not(:disabled) {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }
  .gbtn:focus-visible {
    outline: 2px solid var(--color-ink-bright);
    outline-offset: 2px;
  }
  .gbtn.primary {
    background: var(--epic-fill);
    border-color: var(--epic-fill);
    color: var(--epic-button-ink);
    font-weight: 600;
  }
  .gbtn.primary:hover {
    color: var(--epic-button-ink);
    border-color: var(--color-ink-bright);
  }
  .gbtn:disabled {
    border-style: dashed;
    cursor: not-allowed;
  }
  .lock {
    width: 1em;
    height: 1em;
    flex: none;
  }
  @media (pointer: coarse) {
    .gbtn {
      min-height: 44px;
    }
  }
</style>
