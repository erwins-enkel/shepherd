<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import type { Epic, EpicChild } from "#lib/types.js";
  import { m } from "#lib/paraglide/messages.js";
  import {
    firstParallelStage,
    layoutEpicFlow,
    FLOW_COL_WIDTH,
    FLOW_GAP_X,
    type FlowEdge,
    type FlowStage,
  } from "#lib/epic-flow.js";
  import {
    EPIC_TONES,
    EPIC_TONE_HUE,
    EPIC_TONE_INK,
    epicTone,
    epicToneLabel,
    type EpicSessionLookup,
    type EpicTone,
  } from "#lib/epic-tone.js";
  import EpicToneGlyph from "./EpicToneGlyph.svelte";
  import GlossaryText from "../GlossaryText.svelte";
  import { issueMenuTrigger } from "../issue-menu-trigger";

  // Flow graph of an epic's dependencies in the epic detail (#2621): one column per stage of
  // the blockedBy DAG, so a reader sees where the epic is a chain and from which stage more
  // agent slots pay off. Below COMPACT_BELOW (phone, narrow dialog) the stages stack as a list;
  // an epic without any dependency edges is a plain list with a hint.
  let {
    epic,
    onselect = undefined,
    onmenu = undefined,
    sessionInfo = undefined,
  }: {
    epic: Epic;
    /** Select the clicked child in the issue list. */
    onselect?: (child: number) => void;
    /** Right-click / long-press on a card: open the child's menu (#3891), the card as opener. */
    onmenu?: (child: number, x: number, y: number, node: HTMLElement) => void;
    /** A session from the store, by id; null when unknown. Drives the working pulse and the
     *  "needs you" tone. */
    sessionInfo?: EpicSessionLookup;
  } = $props();

  /** Narrower than this, the columns stack as a list. */
  const COMPACT_BELOW = 480;
  /** Up to this many stages the columns stretch to the width; beyond it the graph scrolls. */
  const FIT_STAGES = 4;
  /** Height of the stage-label row above the nodes. */
  const LABEL_HEIGHT = 22;

  let width = $state(0);

  const tones = $derived(
    new Map(epic.children.map((c) => [c.number, epicTone(c, epic.children, sessionInfo)])),
  );
  const toneOf = (n: number): EpicTone => tones.get(n) ?? "waiting";
  const groups = $derived(
    EPIC_TONES.map((tone) => ({
      tone,
      count: epic.children.filter((c) => toneOf(c.number) === tone).length,
    })),
  );
  // "0 ready" stays listed: it says why nothing in a running epic is green.
  const legend = $derived(groups.filter((g) => g.count > 0 || g.tone === "ready"));
  const stageCount = $derived(layoutEpicFlow(epic.children).stages.length);
  const colWidth = $derived(
    width > 0 && stageCount > 0 && stageCount <= FIT_STAGES
      ? Math.max(FLOW_COL_WIDTH, (width + FLOW_GAP_X) / stageCount)
      : FLOW_COL_WIDTH,
  );
  const layout = $derived(layoutEpicFlow(epic.children, { colWidth }));
  const noDeps = $derived(epic.noDependencyEdges === true);
  // Width 0 = not measured yet: keep the diagram rather than flash the list.
  const compact = $derived(width > 0 && width < COMPACT_BELOW);
  const hintStage = $derived(noDeps ? null : firstParallelStage(layout));
  const listed = $derived([...epic.children].sort((a, b) => a.order - b.order));

  const LEGEND: Record<EpicTone, () => string> = {
    merged: m.epicflow_legend_merged,
    running: m.epicflow_legend_in_progress,
    review: m.epic_state_in_review,
    stuck: m.epicflow_legend_stuck,
    ready: m.epicflow_legend_ready,
    next: m.epicflow_legend_next,
    waiting: m.epic_state_blocked,
  };

  function stageLabel(s: FlowStage): string {
    if (s.parallel) return m.epicflow_stage_parallel({ stage: s.index });
    return s.index === 1 ? m.epicflow_stage_first() : String(s.index);
  }

  /** In flight and its agent mid-turn — not parked waiting for the operator or a review. */
  function working(c: EpicChild): boolean {
    const tone = toneOf(c.number);
    if ((tone !== "running" && tone !== "review") || c.sessionId == null) return false;
    return sessionInfo?.(c.sessionId)?.session.status === "running";
  }

  const inFlight = (t: EpicTone) => t === "running" || t === "review" || t === "stuck";

  /** An edge's hue: where the epic moves next stands out, finished and far-off links recede. */
  function edgeStyle(e: FlowEdge): { stroke: string; strong: boolean } {
    const from = toneOf(e.from);
    const to = toneOf(e.to);
    if (to === "ready") return { stroke: EPIC_TONE_HUE.ready, strong: true };
    if (inFlight(from)) return { stroke: EPIC_TONE_HUE[from], strong: true };
    if (from === "merged" && (to === "merged" || inFlight(to)))
      return {
        stroke: `color-mix(in srgb, ${EPIC_TONE_HUE[to]} 50%, var(--color-panel))`,
        strong: false,
      };
    return { stroke: "var(--color-line-bright)", strong: false };
  }

  /** The strong edges last, so they are painted over the quiet ones. */
  const edges = $derived(
    layout.edges
      .map((e) => ({ ...e, ...edgeStyle(e) }))
      .sort((a, b) => Number(a.strong) - Number(b.strong)),
  );

  function edgePath(e: { x1: number; y1: number; x2: number; y2: number }): string {
    const mid = (e.x1 + e.x2) / 2;
    return `M ${e.x1} ${e.y1} C ${mid} ${e.y1}, ${mid} ${e.y2}, ${e.x2} ${e.y2}`;
  }
</script>

{#snippet node(c: EpicChild)}
  {const tone = $derived(toneOf(c.number))}
  {const label = $derived(epicToneLabel(c, epic.children, sessionInfo))}
  <button
    class={["node", `tone-${tone}`, { working: working(c) }]}
    type="button"
    style:--hue={EPIC_TONE_HUE[tone]}
    onclick={() => onselect?.(c.number)}
    {@attach fromAction(issueMenuTrigger, () => ({
      onopen: (x, y, node) => onmenu?.(c.number, x, y, node),
    }))}
  >
    <span class="node-line">
      <EpicToneGlyph {tone} />
      <span class="num">#{c.number}</span>
      <span class="state" title={label} style:color={EPIC_TONE_INK[tone]}>{label}</span>
    </span>
    <span class="node-title">{c.title}</span>
  </button>
{/snippet}

{#if epic.children.length > 0}
  <section class="flow" aria-label={m.epicflow_title()}>
    <!-- Measured here: the head always renders and spans the content box (padding excluded). -->
    <div class="flow-head" bind:clientWidth={width}>
      <span class="caption">{m.epicflow_title()}</span>
      <ul class="legend" aria-label={m.epicflow_legend()}>
        {#each legend as g (g.tone)}
          <li class={{ none: g.count === 0 }} data-tone={g.tone}>
            <EpicToneGlyph tone={g.tone} />
            <span><b>{g.count}</b> {LEGEND[g.tone]()}</span>
          </li>
        {/each}
      </ul>
    </div>
    <div class="share" aria-hidden="true">
      {#each groups.filter((g) => g.count > 0) as g (g.tone)}
        <span
          class={{ hollow: g.tone === "next" }}
          style:--hue={EPIC_TONE_HUE[g.tone]}
          style:flex-grow={g.count}
        ></span>
      {/each}
    </div>

    {#if noDeps}
      <p class="hint">{m.epicflow_no_deps()}</p>
      <ul class="list">
        {#each listed as c (c.number)}
          <li>{@render node(c)}</li>
        {/each}
      </ul>
    {:else if compact}
      <ol class="stage-list">
        {#each layout.stages as s (s.index)}
          <li class="stage-item">
            <span class="stage-label">{stageLabel(s)}</span>
            <ul class="list">
              {#each s.nodes as n (n.child.number)}
                <li>{@render node(n.child)}</li>
              {/each}
            </ul>
          </li>
        {/each}
      </ol>
    {:else}
      <div class="scroll">
        <div
          class="canvas"
          style:width="{layout.width}px"
          style:height="{LABEL_HEIGHT + layout.height}px"
        >
          <svg
            class="edges"
            aria-hidden="true"
            width={layout.width}
            height={layout.height}
            style:top="{LABEL_HEIGHT}px"
          >
            {#each edges as e (`${e.from}-${e.to}`)}
              <path class={{ strong: e.strong }} style:stroke={e.stroke} d={edgePath(e)} />
            {/each}
          </svg>
          {#each layout.stages as s (s.index)}
            <div class="stage" role="group" aria-label={stageLabel(s)}>
              <span
                class="stage-label"
                aria-hidden="true"
                style:left="{(s.index - 1) * colWidth}px"
                style:width="{layout.nodeWidth}px"
              >
                {stageLabel(s)}
              </span>
              {#each s.nodes as n (n.child.number)}
                <div
                  class="slot"
                  style:left="{n.x}px"
                  style:top="{LABEL_HEIGHT + n.y}px"
                  style:width="{layout.nodeWidth}px"
                  style:height="{layout.nodeHeight}px"
                >
                  {@render node(n.child)}
                </div>
              {/each}
            </div>
          {/each}
        </div>
      </div>
    {/if}

    {#if hintStage != null}
      <p class="hint"><GlossaryText text={m.epicflow_slots_hint({ stage: hintStage })} /></p>
    {/if}
  </section>
{/if}

<style>
  .flow {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
    padding: 8px 10px;
    background: var(--color-panel);
    border: 1px solid var(--color-line);
    border-radius: 2px;
    font-size: var(--fs-meta);
  }

  .flow-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 16px;
  }

  .caption {
    color: var(--color-faint);
    font-size: var(--fs-micro);
    letter-spacing: 0.14em;
    text-transform: uppercase;
  }

  .legend {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 14px;
    margin: 0;
    padding: 0;
    list-style: none;
    color: var(--color-muted);
    font-size: var(--fs-meta);
  }
  .legend li {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .legend b {
    color: var(--color-ink-bright);
    font-weight: 600;
  }
  .legend .none,
  .legend .none b {
    color: var(--color-muted);
    font-weight: 400;
  }

  /* The epic's makeup at a glance: one segment per tone, as wide as its share. */
  .share {
    display: flex;
    gap: 2px;
    height: 6px;
  }
  .share span {
    flex: 1 1 0;
    background: var(--hue);
  }
  .share span.hollow {
    background: transparent;
    box-shadow: inset 0 0 0 1px var(--hue);
  }

  /* ── diagram ─────────────────────────────────────────────────────────── */
  .scroll {
    overflow-x: auto;
    overscroll-behavior-x: contain;
  }

  .canvas {
    position: relative;
  }

  .edges {
    position: absolute;
    left: 0;
    overflow: visible;
    pointer-events: none;
  }
  .edges path {
    fill: none;
    stroke-width: 1;
  }
  .edges path.strong {
    stroke-width: 1.5;
  }

  .stage-label {
    color: var(--color-faint);
    font-size: var(--fs-micro);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    white-space: nowrap;
  }
  .canvas .stage-label {
    position: absolute;
    top: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .slot {
    position: absolute;
    display: flex;
  }

  /* ── node ────────────────────────────────────────────────────────────── */
  .node {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
    overflow: hidden;
    padding: 5px 7px;
    background: var(--color-inset);
    border: 1px solid var(--color-line);
    border-left-width: 2px;
    border-radius: 2px;
    color: var(--color-ink);
    font-size: var(--fs-meta);
    text-align: left;
    cursor: pointer;
  }
  .node.tone-ready,
  .node.tone-running,
  .node.tone-review,
  .node.tone-stuck {
    background: color-mix(in srgb, var(--hue) 12%, var(--color-inset));
    border-color: var(--hue);
    border-left-width: 4px;
    padding-left: 5px;
    color: var(--color-ink-bright);
  }
  .node.tone-next {
    border: 1px dashed var(--hue);
    padding-left: 8px;
  }
  .node.tone-merged {
    border-color: color-mix(in srgb, var(--hue) 45%, var(--color-inset));
    border-left-color: var(--hue);
    color: var(--color-muted);
  }
  /* Agent at work: the left edge glows and the glyph breathes, slow enough to stay in the
     background. The glow is decoration (reduced motion leaves it standing at its resting
     opacity); the glyph is functional status motion like the other working dots (app.css). */
  .node.working {
    position: relative;
    isolation: isolate;
  }
  .node.working::before {
    content: "";
    position: absolute;
    inset: 0;
    z-index: -1;
    background: linear-gradient(
      90deg,
      color-mix(in srgb, var(--hue) 22%, transparent),
      transparent 55%
    );
    opacity: 0.6;
    pointer-events: none;
    animation: dot-pulse 3.2s ease-in-out infinite;
  }
  .node.working :global(.tone-glyph) {
    animation: dot-pulse 3.2s ease-in-out infinite !important;
  }
  .node:hover {
    border-color: var(--color-amber);
  }
  .node:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }

  .node-line {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
  }
  .num {
    font-family: var(--font-mono);
    color: var(--color-ink-bright);
  }
  .state {
    overflow: hidden;
    font-size: var(--fs-micro);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .node-title {
    display: -webkit-box;
    overflow: hidden;
    line-clamp: 2;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow-wrap: anywhere;
  }

  /* ── list modes (no dependencies, narrow width) ──────────────────────── */
  .list,
  .stage-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .list li {
    display: flex;
  }
  .stage-list {
    gap: 10px;
  }
  .stage-item {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .hint {
    margin: 0;
    color: var(--color-muted);
    font-size: var(--fs-micro);
  }
</style>
