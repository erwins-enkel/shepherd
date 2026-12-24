<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { fromAction } from "svelte/attachments";
  import { dialog } from "#lib/a11yDialog.js";
  import { getStatsImport, previewStatsImport, runStatsImport } from "#lib/api.js";
  import { m } from "#lib/paraglide/messages.js";
  import { dayLabel } from "#lib/stats-import.js";
  import type { StatsImportKind, StatsImportResult, StatsImportSnapshot } from "#lib/types.js";
  import "../settings/settings-controls.css";
  import StatsImportGains from "./StatsImportGains.svelte";

  // Preview, then import, of older daily stats from backups. Opening it is the click that previews;
  // Import is the second, explicit one. The run belongs to the server, so closing the dialog doesn't
  // stop it and opening it again picks it up. There is no push frame for it: it polls while running.
  let { onclose, pollMs = 2000 }: { onclose: () => void; pollMs?: number } = $props();

  type View =
    | { at: "loading" }
    | { at: "running"; kind: StatsImportKind }
    | { at: "result"; result: StatsImportResult }
    // The run vanished without a result: the server restarted.
    | { at: "interrupted" }
    | { at: "error"; text: string };

  let view = $state.raw<View>({ at: "loading" });
  /** Why the last poll failed, while it keeps trying. */
  let pollError = $state<string | null>(null);
  /** Asked repo → DELETED or its new path. */
  let answers = $state<Record<string, string>>({});
  /** Not a path: those are absolute. */
  const DELETED = "deleted";

  /** Id of the newest result seen; a run that ends without a newer one was interrupted. */
  let lastId: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  onDestroy(() => {
    closed = true;
    clearTimeout(timer);
  });

  const reasonOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

  /** Poll until the run is over. */
  function follow(kind: StatsImportKind) {
    if (closed) return;
    view = { at: "running", kind };
    timer = setTimeout(async () => {
      let snap: StatsImportSnapshot | null = null;
      try {
        snap = await getStatsImport();
        pollError = null;
      } catch (e) {
        pollError = reasonOf(e);
      }
      if (closed) return;
      if (!snap || snap.running) follow(snap?.running ?? kind);
      else if (snap.last && snap.last.id !== lastId) show(snap.last);
      else view = { at: "interrupted" };
    }, pollMs);
  }

  function show(result: StatsImportResult) {
    answers = {};
    lastId = result.id;
    view = { at: "result", result };
  }

  async function start(kind: StatsImportKind, request: () => Promise<void>) {
    view = { at: "loading" };
    pollError = null;
    try {
      await request();
    } catch (e) {
      view = { at: "error", text: m.statsimport_request_failed({ reason: reasonOf(e) }) };
      return;
    }
    follow(kind);
  }
  const preview = () => start("preview", previewStatsImport);

  /** A finished import is old news, and so is an empty preview once there is an offer again: older
   *  backups have turned up since. Anything else is still open. */
  function outdated(last: StatsImportResult, offered: boolean): boolean {
    if (last.status !== "done") return false;
    return last.kind === "import" || (offered && last.report.recovered === 0);
  }

  async function open() {
    try {
      const { offer, running, last } = await getStatsImport();
      if (closed) return;
      lastId = last?.id;
      if (running) follow(running);
      else if (last && !outdated(last, offer !== null)) show(last);
      else await preview();
    } catch (e) {
      view = { at: "error", text: m.statsimport_check_failed({ reason: reasonOf(e) }) };
    }
  }
  onMount(open);

  const done = $derived(
    view.at === "result" && view.result.status === "done" ? view.result : undefined,
  );
  const report = $derived(done?.report);
  const pending = $derived(done?.kind === "preview" && done.report.recovered > 0);
  const asked = $derived(report?.unknownRepos.filter((r) => !r.counted) ?? []);
  const answered = $derived(asked.every((r) => answers[r.repoPath]));
  /** A repo that was itself renamed can't be the new home of another. */
  const targets = (repoPath: string) =>
    (report?.knownRepos ?? []).filter(
      (p) => p !== repoPath && (!answers[p] || answers[p] === DELETED),
    );

  function setAnswer(repoPath: string, answer: string) {
    answers[repoPath] = answer;
    if (answer === DELETED) return;
    // Repos sent to this one need a new answer now that it moved on itself.
    for (const other of Object.keys(answers))
      if (answers[other] === repoPath) delete answers[other];
  }

  function importNow() {
    if (!done || !pending || !answered) return;
    const { id } = done;
    const repos = Object.fromEntries(
      asked.map(({ repoPath }) => {
        const answer = answers[repoPath]!;
        return [repoPath, answer === DELETED ? null : answer];
      }),
    );
    void start("import", () => runStatsImport(id, repos));
  }

  function failureText(result: StatsImportResult & { status: "failed" }): string {
    if (result.kind === "preview") return m.statsimport_failed_preview();
    // Cut off from outside, the run can't say whether it had already saved.
    return result.reason === "killed" || result.reason === "timeout"
      ? m.statsimport_unsure_import()
      : m.statsimport_failed_import();
  }
  const REASONS = {
    timeout: () => m.statsimport_reason_timeout(),
    killed: () => m.statsimport_reason_killed(),
    changed: () => m.statsimport_reason_changed(),
    failed: () => null,
  };
</script>

<div
  class="scrim backdrop"
  role="presentation"
  onclick={(e) => {
    if (e.target === e.currentTarget) onclose();
  }}
>
  <div
    class="card"
    role="dialog"
    aria-modal="true"
    aria-label={m.statsimport_title()}
    {@attach fromAction(dialog, () => ({ onclose }))}
  >
    <div class="head">
      <span class="set-lbl">{m.statsimport_title()}</span>
      <button type="button" class="x" onclick={onclose} aria-label={m.common_close()}>✕</button>
    </div>

    <div class="body">
      {#if view.at === "loading"}
        <p role="status">{m.statsimport_loading()}</p>
      {:else if view.at === "running"}
        <p role="status">
          {view.kind === "import" ? m.statsimport_importing() : m.statsimport_previewing()}
        </p>
        <p class="note">{m.statsimport_running_note()}</p>
        {#if pollError}
          <p class="warn">{m.statsimport_reconnecting({ reason: pollError })}</p>
        {/if}
      {:else if view.at === "interrupted"}
        <p class="err" role="alert">{m.statsimport_interrupted()}</p>
      {:else if view.at === "error"}
        <p class="err" role="alert">{view.text}</p>
      {:else if view.result.status === "failed"}
        <div role="alert">
          <p class="err">{failureText(view.result)}</p>
          {#if REASONS[view.result.reason]()}<p>{REASONS[view.result.reason]()}</p>{/if}
          {#if view.result.detail}<p class="note detail">{view.result.detail}</p>{/if}
        </div>
      {:else if report}
        {#if report.recovered === 0}
          <p role="status">{m.statsimport_nothing()}</p>
        {:else}
          <p role="status">{pending ? m.statsimport_found() : m.statsimport_done()}</p>
        {/if}
        <StatsImportGains {report} />
        {#if pending && report.unknownRepos.length > 0}
          <h3>{m.statsimport_repos_heading()}</h3>
          <p class="note">{m.statsimport_repos_hint()}</p>
          <ul class="repos">
            {#each report.unknownRepos as repo (repo.repoPath)}
              <li>
                <span class="path">{repo.repoPath}</span>
                <span class="note">
                  {m.statsimport_repo_range({ from: dayLabel(repo.from), to: dayLabel(repo.to) })}
                </span>
                {#if repo.counted}
                  <span class="note">{m.statsimport_repo_counted()}</span>
                {:else}
                  <span class="set-select">
                    <select
                      bind:value={
                        () => answers[repo.repoPath], (answer) => setAnswer(repo.repoPath, answer!)
                      }
                      aria-label={m.statsimport_repo_answer({ repo: repo.repoPath })}
                    >
                      <option value={undefined} disabled>{m.statsimport_repo_choose()}</option>
                      <option value={DELETED}>{m.statsimport_repo_deleted()}</option>
                      <optgroup label={m.statsimport_repo_renamed()}>
                        {#each targets(repo.repoPath) as path (path)}
                          <option value={path}>{path}</option>
                        {/each}
                      </optgroup>
                    </select>
                    <span class="set-chev" aria-hidden="true">▾</span>
                  </span>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      {/if}
    </div>

    <div class="actions">
      {#if pending && !answered}<span class="note">{m.statsimport_unanswered()}</span>{/if}
      <button type="button" class="set-gbtn" onclick={onclose}>{m.common_close()}</button>
      {#if pending}
        <button type="button" class="set-run" disabled={!answered} onclick={importNow}>
          {m.statsimport_import()}
        </button>
      {:else if view.at === "interrupted" || view.at === "error" || (view.at === "result" && view.result.status === "failed")}
        <button type="button" class="set-run" onclick={preview}>{m.statsimport_again()}</button>
      {/if}
    </div>
  </div>
</div>

<style>
  .backdrop {
    display: flex;
    align-items: center;
    justify-content: center;
    /* Above the Wrapped prompt (55), which opens it. */
    z-index: 60;
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: 12px;
    width: min(560px, 92vw);
    max-height: min(720px, 90dvh);
    padding: 16px;
    background: var(--color-panel);
    border: 1px solid var(--color-line-bright);
    color: var(--color-ink);
    font-size: var(--fs-base);
    line-height: 1.5;
  }
  .head {
    display: flex;
    align-items: center;
  }
  .x {
    margin-left: auto;
    background: transparent;
    border: 0;
    color: var(--color-muted);
    font: inherit;
    cursor: pointer;
  }
  .body {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-height: 0;
    overflow-y: auto;
  }
  p,
  h3 {
    margin: 0;
  }
  h3 {
    font-size: var(--fs-base);
    font-weight: 600;
    color: var(--color-ink-bright);
  }
  .note {
    font-size: var(--fs-meta);
    color: var(--color-muted);
  }
  .detail,
  .path {
    font-family: var(--font-mono);
    overflow-wrap: anywhere;
  }
  .path {
    color: var(--color-ink-bright);
  }
  .warn {
    color: var(--color-amber);
  }
  .err {
    color: var(--color-red);
  }
  .repos {
    display: flex;
    flex-direction: column;
    gap: 12px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .repos li {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
  }
  .actions .note {
    margin-right: auto;
  }
  .actions .set-gbtn {
    padding: 9px 14px;
  }
  @media (max-width: 768px) {
    .card {
      width: 100%;
      height: 100dvh;
      max-height: none;
      padding: calc(16px + env(safe-area-inset-top)) calc(16px + env(safe-area-inset-right))
        calc(16px + env(safe-area-inset-bottom)) calc(16px + env(safe-area-inset-left));
      border: 0;
    }
    .body {
      flex: 1;
    }
    .x {
      min-width: 44px;
      min-height: 44px;
    }
  }
</style>
