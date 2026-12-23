<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { RemotePlan } from "#lib/remote-plan.svelte.js";
  import { planGateStalledNow } from "./plan-gate-badge";
  import PlanGateBadge from "./PlanGateBadge.svelte";
  import RemotePlanControls from "./RemotePlanControls.svelte";
  import ReviewInFlightBanner from "./viewport/ReviewInFlightBanner.svelte";
  import { setContext, tick, untrack } from "svelte";
  import type {
    BlockReason,
    PendingAsk,
    Session,
    SessionActivity,
    SessionUsage,
    TerminalClientInfo,
  } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import { getSessionUsage, interruptSession, replySession } from "#lib/api.js";
  import { resolveStartTab, sessionStartTab } from "#lib/session-start-tab.svelte.js";
  import { pollWhileVisible } from "#lib/visibility.js";
  import { isMirrored, qualifiedDesig } from "#lib/remote-sessions.js";
  import { statusTip } from "#lib/tooltips/statusTip.svelte.js";
  import { remoteFactsExplanation, remoteSessionExplanation } from "#lib/tooltips/explanations.js";
  import StatusPip from "./StatusPip.svelte";
  import MachineBadge from "./MachineBadge.svelte";
  import RemoteConnectionNote from "./RemoteConnectionNote.svelte";
  import RemoteTerminal from "./RemoteTerminal.svelte";
  import ChatView from "./chat/ChatView.svelte";
  import DiffPanel from "./DiffPanel.svelte";
  import FilesTab from "./viewport/FilesTab.svelte";
  import SessionStatusBar from "./SessionStatusBar.svelte";
  import SteerBar from "./SteerBar.svelte";
  import ViewportFootHints from "./viewport/ViewportFootHints.svelte";
  import SteerToggle, { readPhoneSteers, writePhoneSteers } from "./viewport/SteerToggle.svelte";
  import RemoteSessionActions from "./remote-session/RemoteSessionActions.svelte";
  import RemotePreview from "./remote-session/RemotePreview.svelte";
  import PrActionRow from "./viewport/PrActionRow.svelte";
  import { prActionRowVisible } from "./viewport/pr-action-row";
  import ArtifactRow from "./viewport/ArtifactRow.svelte";
  import { publishToolIds, rowArtifacts } from "./viewport/artifact-row";
  import { hideSessionArtifacts } from "#lib/artifacts-hide.js";
  import { toasts } from "#lib/toasts.svelte.js";

  // The detail of a session mirrored from a connected machine (#2762), mounted in place of the
  // Viewport and laid out like it: one header row (identity, tabs, machine, status, stop and
  // archive), the Chat or the live terminal (bridged by this server, #2764) filling the body, then
  // the status bar, the steer bar and the keyboard hints. What the machine reports about the task
  // sits in the designator's hover panel, as the Viewport's meta popover does locally. Every
  // action and read — the Chat's transcript, replies, answers, attachments and commands included —
  // is forwarded to the machine and runs there (#2765, #2767). While it is disconnected only the
  // terminal tab (which says so) and the disabled, explained actions remain.
  let {
    session,
    nowMs,
    plan,
    retryPlan,
    ambiguousPlan = false,
    activity = undefined,
    terminalOwners = null,
    previewTick = 0,
    compact = false,
    block = null,
    ask = null,
    onback = undefined,
    ondecommission = undefined,
    onedit = undefined,
  }: {
    session: Session;
    nowMs: number;
    plan?: RemotePlan;
    retryPlan?: () => void;
    ambiguousPlan?: boolean;
    /** The session's live activity signal, when the machine reports one: drives the Chat's fuse. */
    activity?: SessionActivity;
    /** Who holds each terminal, the machines' included; null until the event stream reports. */
    terminalOwners?: Record<string, TerminalClientInfo> | null;
    /** Bumped whenever the machine reports a change of this session's preview (#2767). */
    previewTick?: number;
    /** Phone or touch layout, as the Viewport's: the header wraps, the keyboard hints go. */
    compact?: boolean;
    /** This session's block reason (store.remoteBlocks): the Chat answers its menu or (y/n)
     *  prompt with keys on the machine's terminal. */
    block?: BlockReason | null;
    /** The open AskUserQuestion on this session's block: the Chat shows its form and the machine
     *  types the answer. */
    ask?: PendingAsk | null;
    onback?: () => void;
    /** Archive the session on its machine — the page's undo-windowed decommission. */
    ondecommission?: (id: string, reap?: string[]) => void;
    /** Open this Shepherd's steers editor (the steer bar's pencil). */
    onedit?: (steerId?: string) => void;
  } = $props();

  const mirrored = $derived(isMirrored(session) ? session : null);
  const live = $derived(session.connection?.state === "connected");
  const current = $derived(
    live &&
      !ambiguousPlan &&
      plan &&
      plan.host === session.host?.instanceId &&
      plan.id === session.id
      ? plan
      : undefined,
  );
  const ready = $derived(
    current && !current.invalid && current.planState === "ready" ? current : undefined,
  );
  setContext(RemotePlan, () => ready);
  const gate = $derived(ready?.gates.map[session.id]);
  const reviewing = $derived(ready?.gates.isReviewing(session.id) ?? false);
  const stalled = $derived(planGateStalledNow(session, gate, reviewing, nowMs));
  let ended = $state(false);
  let bannerHeight = $state(0);
  $effect(() => {
    void sessionId;
    ended = false;
    bannerHeight = 0;
  });
  const tip = $derived(
    session.host && session.connection
      ? remoteSessionExplanation(session.host, session.connection, nowMs)
      : null,
  );
  const facts = $derived(mirrored ? { text: remoteFactsExplanation(mirrored), wide: true } : null);

  // The Viewport's header branch label: every session branch is cut as `shepherd/<name>`, so the
  // prefix goes, and a branch that only repeats the session's name is not shown twice.
  const slug = (value: string) =>
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
  const branchLabel = $derived(session.branch?.replace(/^shepherd\//, ""));
  const showBranch = $derived(!!branchLabel && slug(branchLabel) !== slug(session.name));

  type Tab = "chat" | "term" | "diff" | "files" | "preview";
  const TABS: { id: Tab; label: () => string }[] = [
    { id: "chat", label: m.viewport_chat_tab },
    { id: "term", label: m.viewport_terminal_tab },
    { id: "diff", label: m.viewport_diff_tab },
    { id: "files", label: m.viewport_files_tab },
    { id: "preview", label: m.viewport_preview_tab },
  ];
  // A clean terminal is a bare shell: there is no agent to chat with, so it has no Chat tab.
  const isTerminal = $derived(session.terminal === true);
  const tabs = $derived(isTerminal ? TABS.filter((t) => t.id !== "chat") : TABS);
  // A string, so a fresh session object from every mirrored frame never counts as another session.
  const sessionId = $derived(session.id);
  // The chosen tab belongs to the session it was chosen on: another session opens on the start
  // tab again (the operator's Settings → Device choice, as the Viewport's), and a lost link —
  // which leaves nothing to read — shows the terminal. The start tab is taken when the session
  // opens, so a later layout or Settings change never moves it.
  let chosen = $state<{ id: string; tab: Tab }>({ id: "", tab: "term" });
  const startTab = $derived.by(() => {
    // eslint-disable-next-line @typescript-eslint/no-unused-expressions -- reactive dep
    sessionId;
    return untrack(() =>
      session.terminal
        ? "term"
        : resolveStartTab(sessionStartTab.pref, { mobile: compact, touch: compact }),
    );
  });
  const tab = $derived(!live ? "term" : chosen.id === session.id ? chosen.tab : startTab);
  const panelId = $derived(`remote-panel-${session.id}`);
  const tabId = (t: Tab) => `remote-tab-${session.id}-${t}`;

  // Token usage for the status bar, read from the machine (forwarded like the other reads) while it
  // is connected; kept per session, so another session never shows this one's numbers.
  let usageOf = $state<{ id: string; usage: SessionUsage } | null>(null);
  const usage = $derived(usageOf?.id === session.id ? usageOf.usage : null);
  $effect(() => {
    const id = sessionId;
    if (!live) return;
    let alive = true;
    const load = () =>
      getSessionUsage(id)
        .then((u) => {
          if (alive) usageOf = { id, usage: u };
        })
        .catch(() => {});
    load();
    const stop = pollWhileVisible(load, 5000); // skip hidden-tab ticks; refresh on return
    return () => {
      alive = false;
      stop();
    };
  });

  // The Chat mounts on its first open for a session and then stays, hidden, keeping its draft.
  let chatFor = $state("");
  $effect(() => {
    if (tab === "chat") chatFor = session.id;
  });
  // On the phone the steer row waits behind the composer's toggle, as in the Viewport.
  let phoneSteersOpen = $state(readPhoneSteers());
  $effect(() => writePhoneSteers(phoneSteersOpen));
  const bannerPadding = $derived(
    ready && (tab === "term" || tab === "chat") ? bannerHeight + "px" : undefined,
  );
  const terminalOwner = $derived(
    terminalOwners === null ? undefined : (terminalOwners[session.id] ?? null),
  );
  const terminalPlan = $derived(live ? block?.plan : null);
  const badgeLabel = $derived(stalled ? m.unitrow_quota_plan() : null);
  const steerShown = $derived(tab === "term" || (tab === "chat" && (!compact || phoneSteersOpen)));

  let terminal = $state<RemoteTerminal>();
  let chatView = $state<ReturnType<typeof ChatView>>();
  let actions = $state<ReturnType<typeof RemoteSessionActions>>();

  // The merge row (#3957), as the Viewport shows it above the steer bar: the PR the machine
  // reports, its prerequisites and Merge — forwarded to the machine, behind the same confirmation.
  // Only while the machine is connected: otherwise nothing could act, and the note above says why.
  const prRowGit = $derived(
    mirrored && live && (tab === "term" || tab === "chat") && prActionRowVisible(mirrored.git)
      ? mirrored.git
      : null,
  );
  // The artifact row (#3875/#3876) stands where the merge row would, whenever that is not shown:
  // no or a closed PR, or the machine unreachable — opening the artifact needs no machine.
  const artifacts = $derived(mirrored ? rowArtifacts(mirrored.artifacts) : []);
  const artifactRowShown = $derived(
    artifacts.length > 0 && !prRowGit && (tab === "term" || tab === "chat"),
  );
  // The Chat's "in the bar" chips (#3877), as in the Viewport.
  const artifactToolIds = $derived(
    mirrored ? publishToolIds(mirrored.artifacts) : new Set<string>(),
  );
  // "Show in Chat" and "Hide for this session" (#3877) act on the machine: only while it is
  // connected, as its Chat tab and the forwarded hide need it.
  const canActOnArtifacts = $derived(live && !isTerminal);

  async function showArtifactInChat(toolUseId: string | null) {
    const id = session.id;
    chosen = { id, tab: "chat" };
    chatFor = id;
    await tick();
    // A later "Show in Chat" supersedes this one while it waits: it then says nothing.
    const outcome = (await chatView?.revealTool(toolUseId)) ?? "missing";
    if (outcome === "missing" && id === session.id)
      toasts.info(m.artifactrow_chat_missing(), { key: `artifact-chat:${id}` });
  }
  const onShowArtifact = $derived(canActOnArtifacts ? showArtifactInChat : undefined);
  const onHideArtifacts = $derived(
    canActOnArtifacts ? () => void hideSessionArtifacts(session.id) : undefined,
  );
  /** Hand the keyboard back to the terminal — the page's Enter, as the Viewport's focusTerminal. */
  export function focusTerminal() {
    if (tab === "term") terminal?.focus();
  }
  /** Explicit card or command-bar selection, including reselecting this session. */
  export async function focusSessionInput(id: string) {
    if (session.id !== id || !live) return;
    if (tab === "term") return focusTerminal();
    if (tab !== "chat") {
      chosen = { id, tab: "chat" };
      await tick();
    }
    if (session.id === id && tab === "chat") chatView?.focus();
  }
  /** Switch to the Terminal tab and, on desktop, hand it the keyboard (#4221) — as the
   *  Viewport's showTerminal. A tick so the `hidden` term pane can take focus. */
  async function showTerminal() {
    chosen = { id: session.id, tab: "term" };
    await tick();
    if (!compact) focusTerminal();
  }
</script>

{#snippet steerToggle()}
  <SteerToggle bind:open={phoneSteersOpen} />
{/snippet}

<section class="remote-detail" aria-label={qualifiedDesig(session)}>
  <header class={["head", { compact }]}>
    {#if onback}
      <button type="button" class="back" aria-label={m.viewport_back_aria()} onclick={onback}>
        {m.viewport_back_button()}
      </button>
    {/if}
    <button type="button" class="desig" {@attach fromAction(statusTip, () => facts)}>
      {qualifiedDesig(session)}
    </button>
    <span class="name" title={session.name}>{session.name}</span>
    {#if !compact && showBranch}
      <span class="sep">·</span>
      <span class="branch" title={session.branch}>{branchLabel}</span>
    {/if}
    <div class="spacer"></div>
    <div class="tabs" role="tablist" aria-label={m.viewport_tablist_aria()}>
      {#each tabs as t (t.id)}
        <button
          type="button"
          class={["tab", { active: tab === t.id }]}
          role="tab"
          id={tabId(t.id)}
          aria-selected={tab === t.id}
          aria-controls={panelId}
          disabled={!live && t.id !== "term"}
          onclick={() =>
            t.id === "term" ? showTerminal() : (chosen = { id: session.id, tab: t.id })}
        >
          {t.label()}
        </button>
      {/each}
    </div>
    <span class="sep">·</span>
    {#if session.host}
      <MachineBadge host={session.host} connection={session.connection} {nowMs} />
    {/if}
    {#key ready}
      {#if ready}
        <PlanGateBadge {session} pulseReady labelOverride={badgeLabel} />
      {/if}
    {/key}
    <StatusPip status={session.status} ready={session.readyToMerge} tip />
    {#if mirrored && tip}
      <!-- Keyed: an Archive armed on one session must never confirm another. -->
      {#key mirrored.id}
        <RemoteSessionActions bind:this={actions} session={mirrored} {tip} {ondecommission} />
      {/key}
    {/if}
  </header>
  <RemoteConnectionNote {session} {nowMs} />
  <RemotePlanControls
    {session}
    {current}
    {ready}
    {stalled}
    {ended}
    {compact}
    {retryPlan}
    {ambiguousPlan}
  />
  <div
    class="body"
    style:padding-bottom={bannerPadding}
    id={panelId}
    role="tabpanel"
    aria-labelledby={tabId(tab)}
  >
    {#if mirrored}
      <!-- Kept mounted (hidden) under the other tabs, so its socket and scrollback survive. -->
      <div class="term" hidden={tab !== "term"}>
        {#key mirrored.id}
          <RemoteTerminal
            bind:this={terminal}
            bind:ended
            plan={terminalPlan}
            session={mirrored}
            owner={terminalOwner}
          />
        {/key}
      </div>
      {#if tab === "chat" || chatFor === mirrored.id}
        <div class="chat" hidden={tab !== "chat"}>
          <!-- Keyed: another session never inherits this one's draft. -->
          {#key mirrored.id}
            <ChatView
              bind:this={chatView}
              sessionId={mirrored.id}
              status={mirrored.status}
              variant="session"
              {block}
              {ask}
              tools
              active={tab === "chat"}
              mobile={compact}
              touch={compact}
              repoPath={mirrored.repoPath}
              host={mirrored.host.instanceId}
              agentProvider={mirrored.agentProvider ?? "claude"}
              onsend={(text) =>
                replySession(mirrored.id, text).then(
                  () => true,
                  () => false,
                )}
              onkeys={(seq) => terminal?.sendKeys(seq) ?? false}
              oninterrupt={() => interruptSession(mirrored.id).catch(() => {})}
              onterminal={showTerminal}
              composerLead={compact ? steerToggle : undefined}
              {activity}
              {nowMs}
              {artifactToolIds}
            />
          {/key}
        </div>
      {/if}
    {/if}
    {#if tab === "diff"}
      <DiffPanel sessionId={session.id} />
    {:else if tab === "files"}
      <!-- the remote detail keeps its own Diff tab, so its Files tab offers no Diff source -->
      <FilesTab sessionId={session.id} filesAvailable={true} withDiff={false} />
    {:else if tab === "preview" && mirrored}
      {#key mirrored.id}
        <RemotePreview session={mirrored} tick={previewTick} />
      {/key}
    {/if}
    {#key ready}
      {#if ready}
        <ReviewInFlightBanner
          {session}
          dStatus={session.status}
          {activity}
          keystrokes={0}
          {tab}
          bind:height={bannerHeight}
        />
      {/if}
    {/key}
  </div>
  <SessionStatusBar {session} {usage} />
  {#if mirrored && prRowGit}
    <!-- It resets itself on a session switch, as in the Viewport. -->
    <PrActionRow
      session={mirrored}
      git={prRowGit}
      status={mirrored.status}
      mobile={compact}
      touch={compact}
      ondecommission={() => void actions?.decommission()}
      onsent={(text, sent) => chatView?.echo(text, sent)}
      onshowartifact={onShowArtifact}
      onhideartifacts={onHideArtifacts}
    />
  {:else if artifactRowShown}
    <ArtifactRow
      sessionId={session.id}
      {artifacts}
      mobile={compact}
      touch={compact}
      onshowinchat={onShowArtifact}
      onhide={onHideArtifacts}
    />
  {/if}
  {#if steerShown}
    {#if live}
      <SteerBar
        focusedId={session.id}
        repoPath={session.repoPath}
        agentProvider={session.agentProvider ?? "claude"}
        {onedit}
        onsent={(text, sent) => chatView?.echo(text, sent)}
      />
    {:else if tip}
      <!-- Where the steer bar stands: disabled, saying why, like the header's actions. -->
      <div class="steer-off">
        <button
          type="button"
          class="gbtn"
          aria-disabled="true"
          {@attach fromAction(statusTip, () => ({ text: tip, wide: true }))}
        >
          {m.remote_detail_steer()}
        </button>
      </div>
    {/if}
  {/if}
  {#if !compact}
    <ViewportFootHints showEnter={tab === "term"} />
  {/if}
</section>

<style>
  /* The Viewport's frame (.viewport): the body fills, nothing scrolls the whole detail. */
  .remote-detail {
    display: flex;
    flex-direction: column;
    flex: 1;
    height: 100%;
    min-width: 0;
    min-height: 0;
    background: var(--color-inset);
    border: 1px solid var(--color-line);
    border-radius: 2px;
    overflow: hidden;
  }
  /* The Viewport's header row (.vp-head). */
  .head {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 6px 12px;
    background: var(--color-head);
    border-bottom: 1px solid var(--color-line);
    font-size: var(--fs-meta);
    flex-shrink: 0;
    white-space: nowrap;
    min-width: 0;
  }
  .head.compact {
    flex-wrap: wrap;
  }
  .back {
    background: transparent;
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    color: var(--color-ink);
    font: inherit;
    font-size: var(--fs-meta);
    letter-spacing: 0.08em;
    padding: 4px 9px;
    cursor: pointer;
    flex-shrink: 0;
  }
  .back:hover {
    background: var(--color-hover);
  }
  .desig {
    flex-shrink: 0;
    background: transparent;
    font: inherit;
    font-family: var(--font-mono);
    font-size: var(--fs-meta);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--color-muted);
    border: 1px solid var(--color-line);
    border-radius: 6px;
    padding: 3px 9px;
    cursor: default;
  }
  .desig:hover {
    color: var(--color-ink);
  }
  .desig:focus-visible {
    color: var(--color-ink);
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  .name {
    color: var(--color-ink);
    font-size: var(--fs-base);
    min-width: 0;
    flex: 1 1 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .branch {
    color: var(--color-ink);
    font-size: var(--fs-base);
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 22ch;
  }
  .spacer {
    flex: 1;
  }
  .sep {
    color: var(--color-faint);
  }
  .tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 2px;
    flex-shrink: 0;
  }
  /* The Viewport tab strip's recipe (viewport/ViewportTabBar). */
  .tab {
    background: transparent;
    border: 1px solid transparent;
    border-radius: 2px;
    color: var(--color-muted);
    font-size: var(--fs-meta);
    letter-spacing: 0.1em;
    padding: 2px 8px;
    cursor: pointer;
  }
  .tab:hover:not(:disabled) {
    color: var(--color-ink);
  }
  .tab:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  .tab.active {
    color: var(--color-ink-bright);
    border-color: var(--color-line-bright);
    background: var(--color-inset);
  }
  .tab:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  /* The Viewport's body (.vp-body): takes the height, with a floor so a sliver always remains. */
  .body {
    position: relative;
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 4rem;
    overflow: hidden;
  }
  .term {
    display: flex;
    flex: 1 1 auto;
    min-height: 0;
  }
  .term[hidden] {
    display: none;
  }
  /* The Viewport's .chat-wrap: the conversation fills the body like the terminal. */
  .chat {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 0;
    background: var(--color-bg);
  }
  .chat[hidden] {
    display: none;
  }
  /* Stands where the steer bar would (SteerBar .steer-row). */
  .steer-off {
    display: flex;
    padding: 6px 12px;
    background: var(--color-head);
    border-top: 1px solid var(--color-line);
    flex-shrink: 0;
  }
  /* The canonical .gbtn recipe (/design-system); disabled through aria-disabled so it keeps focus
     and hover — and with them the tooltip that says why. */
  .gbtn {
    background: transparent;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: var(--color-muted);
    font-size: var(--fs-meta);
    letter-spacing: 0.08em;
    padding: 2px 8px;
    opacity: 0.4;
    cursor: not-allowed;
  }
  .gbtn:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
</style>
