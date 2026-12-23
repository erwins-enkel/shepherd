<script lang="ts">
  import { m } from "#lib/paraglide/messages.js";
  import type { ReadinessIssue, ScoredRepo } from "#lib/types.js";
  import { firstSafeHttpUrl } from "#lib/url.js";
  import type { RowState } from "./readiness-overview-view";

  // The last cell of a repo row: file, or say why not / what already happened.
  let { repo, row, onfile }: { repo: ScoredRepo; row: RowState; onfile: () => void } = $props();

  type Failure = Extract<RowState, { kind: "ready" }>["failure"];
  function failureText(f: NonNullable<Failure>): string {
    switch (f) {
      case "scan_failed":
        return m.readiness_ov_fail_scan();
      case "issue_list_failed":
        return m.readiness_ov_fail_list();
      case "issue_list_incomplete":
        return m.readiness_ov_fail_incomplete();
      case "create_failed":
        return m.readiness_ov_fail_create();
      case "request_failed":
        return m.readiness_ov_fail_request();
    }
  }
  function filedNext(labelled: boolean): string {
    if (!labelled) return m.readiness_ov_filed_unlabelled({ label: repo.autoLabel });
    return repo.autoDrain ? m.readiness_ov_filed_drain() : m.readiness_ov_filed_backlog();
  }
</script>

{#snippet links(text: string, issues: ReadinessIssue[])}
  <span class="line">
    {text}
    {#each issues as issue (issue.number)}
      {const href = $derived(firstSafeHttpUrl(issue.url))}
      {#if href}
        <a {href} target="_blank" rel="external noopener noreferrer">#{issue.number}</a>
      {:else}
        <span class="num">#{issue.number}</span>
      {/if}
    {/each}
  </span>
{/snippet}

<div class="action">
  {#if row.kind === "ready"}
    {#if row.issues.length}{@render links(m.readiness_ov_issue_open(), row.issues)}{/if}
    <button
      class="gbtn"
      type="button"
      aria-label={m.readiness_ov_file_aria({ repo: repo.name })}
      onclick={onfile}
    >
      {row.issues.length ? m.readiness_ov_file_rest() : m.readiness_ov_file()}
    </button>
    {#if row.failure}<span class="fail" role="alert">{failureText(row.failure)}</span>{/if}
  {:else if row.kind === "filing"}
    <span role="status">{m.readiness_ov_filing()}</span>
  {:else if row.kind === "filed"}
    {@render links(m.readiness_ov_filed(), [row.issue])}
    <span class={["sub", { warn: !row.labelled }]}>{filedNext(row.labelled)}</span>
  {:else if row.kind === "open"}
    {@render links(m.readiness_ov_issue_open(), row.issues)}
  {:else if row.kind === "operator"}
    <span class="sub">{m.readiness_ov_operator()}</span>
  {:else if row.kind === "no-forge"}
    <span class="sub">{m.readiness_ov_no_forge()}</span>
  {:else if row.kind === "nothing"}
    <span class="sub">{m.readiness_ov_nothing()}</span>
  {/if}
</div>

<style>
  .action {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    color: var(--color-muted);
  }
  .line a,
  .num {
    font-family: var(--font-mono);
  }
  .line a {
    color: var(--color-blue);
  }
  .sub {
    font-size: var(--fs-meta);
  }
  .warn {
    color: var(--color-warn);
  }
  .fail {
    color: var(--color-red);
    font-size: var(--fs-meta);
  }
  .gbtn {
    min-height: 32px;
    padding: 0 10px;
    background: transparent;
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    color: var(--color-ink);
    font-size: var(--fs-meta);
    white-space: nowrap;
    cursor: pointer;
    touch-action: manipulation;
  }
  .gbtn:hover {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }
  .gbtn:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  @media (pointer: coarse) {
    .gbtn,
    .line a {
      min-height: 44px;
    }
    .line a {
      display: inline-flex;
      align-items: center;
    }
  }
</style>
