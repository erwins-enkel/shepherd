<script lang="ts">
  import type {
    Session,
    GitState,
    SessionActivity,
    HoldReason,
    LivenessState,
    Epic,
    HeavySlotSnapshot,
    RemoteInstance,
    RelaunchOverrides,
  } from "#lib/types.js";
  import { machineHeavySlot } from "#lib/remote-sessions.js";
  import type { IntegratedNoteInput } from "#lib/integrated-child-note.js";
  import type { StageTag } from "../herd-repo-groups";
  import UnitRow from "../UnitRow.svelte";
  import InfoTip from "../InfoTip.svelte";

  export type HerdRowCtx = {
    selectedId: string | null;
    /** Transient post-jump highlight target — see Herd's `jumpFlashId` prop. Only ever
     *  honoured on the SELECTED row (see the row's `jumpFlash` below). */
    jumpFlashId: string | null;
    nowMs: number;
    onselect: (id: string) => void;
    git: Record<string, GitState>;
    activity: Record<string, SessionActivity>;
    preview: Record<string, number | null>;
    previewServe: Record<string, "ok" | "failed">;
    /** The host-wide heavy-check slot (#3181) — each card shows its session's part in it. */
    heavySlot: HeavySlotSnapshot | null;
    /** The connected machines (machines.list) — a mirrored card reads its machine's slot. */
    machines: readonly RemoteInstance[];
    onpreview?: (id: string, target?: "inline" | "tab") => void;
    onopenbrowser?: (id: string) => void;
    ondecommission?: (id: string) => void;
    onrename?: (id: string) => void;
    onamend?: (id: string) => void;
    onrelaunch?: (id: string, overrides?: RelaunchOverrides) => void;
    onrelaunchElsewhere?: (id: string) => void;
    oncleanTerminal?: (repoPath: string) => void;
    // "Ask the assistant" from a row's session menu (#1446): receives the row's desig
    onaskassistant?: (desig: string) => void;
    /** "Go to #N" from a row's session menu (#3892). */
    onjumpissue?: (repoPath: string, issueNumber: number, epicParent: number | null) => void;
    onvariant?: (id: string, anchor: { x: number; y: number }) => void;
    onreplace?: (id: string, anchor: { x: number; y: number }) => void;
    repoFilter: ReadonlySet<string>;
    onrepofilter?: (repoPath: string, additive: boolean) => void;
    workingBlocked: Record<string, boolean>;
    backgroundBusy: Record<string, boolean>;
    liveness: Record<string, LivenessState>;
    quotaKindFor: (id: string) => "rework" | "review" | "error" | "plan" | null;
    // returns the hold reason for a session, or undefined if none
    holdFor: (id: string) => HoldReason | undefined;
    // live epics (store.epics, keyed `${repoPath}#${parentIssueNumber}`) — the epic-run-stopped
    // hold's tooltip reads its child tally from here (#2735)
    epics?: Record<string, Epic>;
    // acknowledge a session's manual operator steps, clearing its auto-merge gate (#1060)
    onackmanualsteps?: (id: string) => void;
    // manual-steps chip -> Owed lens (#1275)
    onshowowed?: (id: string) => void;
    // print each row's model — false when every session on display runs the same one, where the
    // label repeats down the whole rail and says nothing. Decided once, over the full visible set,
    // so every group agrees (see modelsMixed).
    showModel: boolean;
    // print each row's CLI chip — false when every session on display runs the same CLI. Same
    // whole-visible-list decision as showModel (see providersMixed).
    showCli: boolean;
    // #3016: the note for a session its epic integrated (left its epic group for Merged)
    integratedFor?: (id: string) => IntegratedNoteInput | undefined;
  };

  type ActionDef = {
    class: string;
    title: string;
    label: string;
    onclick: () => void;
  };

  type HerdGroupProps = {
    sessions: Session[];
    headClass?: string | null;
    countLabel?: string | null;
    aboveLabel?: string | null;
    action?: ActionDef | null;
    withPreview?: boolean;
    // Optional stage explainer: a right-aligned "i" that opens a tooltip describing what
    // this lifecycle stage means, what Shepherd does automatically, and what happens next.
    help?: { text: string; label: string } | null;
    collapsible?: boolean;
    expanded?: boolean;
    ontoggle?: () => void;
    // coarse-pointer/touch input: keeps the 44px touch-target sizing on the header
    // toggle + its actions. False on fine-pointer desktop, where headers stay compact.
    touchTarget?: boolean;
    // Shelved group: rows step one ink level down so they recede (contrast stays AA).
    quiet?: boolean;
    // Repo layout (#4228): the stage each row names on itself (no stage heading says it there).
    tagFor?: (session: Session) => StageTag | null;
    ctx: HerdRowCtx;
  };

  let {
    sessions,
    headClass = null,
    countLabel = null,
    aboveLabel = null,
    action = null,
    withPreview = false,
    help = null,
    collapsible = false,
    expanded = true,
    ontoggle = undefined,
    touchTarget = false,
    quiet = false,
    tagFor = undefined,
    ctx,
  }: HerdGroupProps = $props();
  // Resolved here, not as a class: directive (keeps the template under its complexity cap).
  // `headed`: a ruled head sits directly above, so the first row drops its hairline.
  const rowsClass = $derived(
    ["rows", quiet && "quiet", headClass && "headed"].filter(Boolean).join(" "),
  );
</script>

{#if headClass}
  <div class="{headClass} micro" class:collapsible class:touch={touchTarget}>
    {#if collapsible}
      <button class="group-toggle" type="button" aria-expanded={expanded} onclick={ontoggle}>
        <span class="chev" class:collapsed={!expanded} aria-hidden="true">▾</span>
        {#if countLabel}<span>{countLabel}</span>{/if}
        {#if aboveLabel}<span class="above">{aboveLabel}</span>{/if}
      </button>
    {:else}
      {#if countLabel}{countLabel}{/if}
      {#if aboveLabel}<span class="above">{aboveLabel}</span>{/if}
    {/if}
    {#if action || help}
      <!-- right-aligned cluster: the optional bulk action, then the stage-explainer "i"
           (kept rightmost for a consistent target across every header). -->
      <span class="head-right">
        {#if action}
          <button
            type="button"
            class="{action.class} micro"
            title={action.title}
            onclick={action.onclick}
          >
            {action.label}
          </button>
        {/if}
        {#if help}
          <InfoTip text={help.text} label={help.label} prominent />
        {/if}
      </span>
    {/if}
  </div>
{/if}
{#if !collapsible || expanded}
  <div class={rowsClass}>
    {#each sessions as session (session.id)}
      <!-- jumpFlash is ANDed with the selection on purpose: the flash is the loudest cue in
         the rail, so it may only ever mark the row that is actually selected. The selection
         can move out from under a running flash by several routes — a click or j/k inside
         the ~1.5s window, or the page reassigning selectedId when a session is
         decommissioned or its merged rows are cleared — and an outline left behind on the
         old row would restate exactly the rail-disagrees-with-the-terminal confusion this
         whole path exists to end. Gating here, rather than clearing the id inside one
         selection function, holds for every one of those routes and for later ones. -->
      {#if session.host}
        <!-- A session mirrored from a connected machine (#2762, joined into this group by #3055)
           gets only what this server forwards to its machine and the card has an item for
           (#2765): Stop, and Decommission while the link is live. Every other callback here acts
           on a local session and its side maps, so none is passed; `git` is its machine's. -->
        <UnitRow
          {session}
          selected={session.id === ctx.selectedId}
          jumpFlash={session.id === ctx.jumpFlashId && session.id === ctx.selectedId}
          nowMs={ctx.nowMs}
          onselect={ctx.onselect}
          git={session.git}
          ondecommission={session.connection?.state === "connected"
            ? ctx.ondecommission
            : undefined}
          showModel={ctx.showModel}
          showCli={ctx.showCli}
          heavySlot={machineHeavySlot(session.host.instanceId, ctx.machines)}
          integrated={ctx.integratedFor?.(session.id)}
          stageTag={tagFor?.(session) ?? null}
        />
      {:else}
        <UnitRow
          {session}
          selected={session.id === ctx.selectedId}
          jumpFlash={session.id === ctx.jumpFlashId && session.id === ctx.selectedId}
          nowMs={ctx.nowMs}
          onselect={ctx.onselect}
          git={ctx.git[session.id]}
          activity={ctx.activity[session.id]}
          previewPort={withPreview ? (ctx.preview[session.id] ?? null) : null}
          previewServeFailed={withPreview ? ctx.previewServe[session.id] === "failed" : false}
          onpreview={withPreview ? ctx.onpreview : undefined}
          onopenbrowser={ctx.onopenbrowser}
          ondecommission={ctx.ondecommission}
          onrename={ctx.onrename}
          onamend={ctx.onamend}
          onrelaunch={ctx.onrelaunch}
          onrelaunchElsewhere={ctx.onrelaunchElsewhere}
          oncleanTerminal={ctx.oncleanTerminal}
          onaskassistant={ctx.onaskassistant}
          onjumpissue={ctx.onjumpissue}
          onvariant={ctx.onvariant}
          onreplace={ctx.onreplace}
          repoFilter={ctx.repoFilter}
          onrepofilter={ctx.onrepofilter}
          workingBlocked={ctx.workingBlocked}
          backgroundBusy={ctx.backgroundBusy}
          liveness={ctx.liveness[session.id]}
          quotaKind={ctx.quotaKindFor(session.id)}
          hold={ctx.holdFor(session.id)}
          epics={ctx.epics}
          onackmanualsteps={ctx.onackmanualsteps}
          onshowowed={ctx.onshowowed}
          showModel={ctx.showModel}
          showCli={ctx.showCli}
          heavySlot={ctx.heavySlot}
          integrated={ctx.integratedFor?.(session.id)}
          stageTag={tagFor?.(session) ?? null}
        />
      {/if}
    {/each}
  </div>
{/if}

<style>
  /* layout-neutral row wrapper: scopes the quiet ink step and the first-row hairline below */
  .rows {
    display: contents;
  }
  .rows.quiet {
    --color-ink-bright: var(--ink);
    --color-ink: var(--muted);
  }
  /* under a rendered head (which draws its own rule) the first row drops its ledger
     hairline, unless selected: the cursor line keeps its bright top edge. Headless groups
     (active group, epic/experiment children) keep it so rows stay divided. */
  .rows.headed > :global(.unit:first-child:not(.sel)),
  .rows.headed > :global(.swipe-wrap:first-child .unit:not(.sel)) {
    border-top-color: transparent;
  }

  .micro {
    font-size: var(--fs-meta);
    letter-spacing: 0.18em;
    text-transform: uppercase;
    color: var(--color-muted);
  }

  /* 44px touch targets are keyed to input modality (.touch = phone layout or a
     coarse-pointer wide device), not to collapsibility — fine-pointer desktop
     headers stay at their compact height. */
  .micro.collapsible.touch {
    min-height: 44px;
    padding-block: 0;
  }

  .group-toggle {
    display: flex;
    align-items: center;
    align-self: stretch;
    gap: 7px;
    flex: 1;
    min-width: 0;
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    letter-spacing: inherit;
    text-transform: inherit;
    text-align: left;
    cursor: pointer;
  }
  .touch .group-toggle {
    min-height: 44px;
  }
  .group-toggle:hover {
    background: var(--color-hover);
  }
  .group-toggle:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }

  .chev {
    flex: none;
    transition: transform 0.12s ease;
  }
  .chev.collapsed {
    transform: rotate(-90deg);
  }

  /* amber section headers for the in-flight stages (PR CI running, critic
     reviewing) — amber mirrors the CI-pending dot and the critic badge */
  .ci-head,
  .reviewing-head,
  .rework-head,
  .merging-head {
    display: flex;
    align-items: center;
    padding: 10px 8px 6px;
    margin-top: 6px;
    color: var(--color-amber);
    border-top: 1px solid color-mix(in srgb, var(--color-amber) 30%, var(--color-line));
  }

  /* red section header for an open PR whose CI failed — done but needs a look */
  .ci-failed-head {
    display: flex;
    align-items: center;
    padding: 10px 8px 6px;
    margin-top: 6px;
    color: var(--color-red);
    border-top: 1px solid color-mix(in srgb, var(--color-red) 30%, var(--color-line));
  }

  /* slate section header for a green-CI draft PR awaiting human sign-off —
     parked but NOT actionable (must never read as the green "Your turn" state) */
  .draft-head {
    display: flex;
    align-items: center;
    padding: 10px 8px 6px;
    margin-top: 6px;
    color: var(--color-slate);
    border-top: 1px solid color-mix(in srgb, var(--color-slate) 30%, var(--color-line));
  }

  /* green section headers for the "waiting for a human to merge" stages:
     auto-detected (open PR, CI green) and operator-parked "ready to merge" */
  .awaiting-head,
  .ready-head {
    display: flex;
    align-items: center;
    padding: 10px 8px 6px;
    margin-top: 6px;
    color: var(--color-green);
    border-top: 1px solid color-mix(in srgb, var(--color-green) 30%, var(--color-line));
  }

  /* slate section header for "waiting on someone else" (a foreign reviewer/merger):
     NOT the operator's turn, so it must read as parked, not actionable-green. */
  .waiting-head {
    display: flex;
    align-items: center;
    padding: 10px 8px 6px;
    margin-top: 6px;
    color: var(--color-slate);
    border-top: 1px solid color-mix(in srgb, var(--color-slate) 30%, var(--color-line));
  }

  .needs-rework-head,
  .branch-blocked-head {
    display: flex;
    align-items: center;
    padding: 10px 8px 6px;
    margin-top: 6px;
    color: var(--color-amber);
    border-top: 1px solid color-mix(in srgb, var(--color-amber) 30%, var(--color-line));
  }

  /* neutral section header for operator-shelved sessions: not a state, so no status hue */
  .shelved-head {
    display: flex;
    align-items: center;
    padding: 10px 8px 6px;
    margin-top: 6px;
    color: var(--color-muted);
    border-top: 1px solid var(--color-line);
  }

  /* blue section header for the landed "merged PR" group */
  .merged-head {
    display: flex;
    align-items: center;
    padding: 10px 8px 6px;
    margin-top: 6px;
    color: var(--color-blue);
    border-top: 1px solid color-mix(in srgb, var(--color-blue) 30%, var(--color-line));
  }

  /* right-aligned cluster holding the optional bulk action + the stage-explainer "i".
     Owns the `margin-left:auto` so the action buttons no longer need their own. */
  .head-right {
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }

  /* right-aligned action in the ready-to-merge group header */
  .merge-train {
    border: 0;
    background: none;
    font-family: inherit;
    cursor: pointer;
    padding: 0 2px;
    color: color-mix(in srgb, var(--color-green) 70%, var(--color-faint));
    transition: color 0.12s ease;
  }
  .merge-train:hover {
    color: var(--color-green);
  }
  .merge-train:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }

  .collapsible.touch .merge-train,
  .collapsible.touch .clear-merged {
    align-self: stretch;
    min-height: 44px;
    padding-inline: 8px;
  }

  /* right-aligned bulk action in the merged group header */
  .clear-merged {
    border: 0;
    background: none;
    font-family: inherit;
    cursor: pointer;
    padding: 0 2px;
    color: color-mix(in srgb, var(--color-blue) 70%, var(--color-faint));
    transition: color 0.12s ease;
  }
  .clear-merged:hover {
    color: var(--color-blue);
  }
  .clear-merged:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }

  /* "N in epics above" — a quiet annotation beside a section count when that
     stage's rows live in epic groups above the lifecycle list. */
  .above {
    color: var(--color-faint);
  }
</style>
