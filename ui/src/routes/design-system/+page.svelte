<script lang="ts">
  import { fromAction } from "svelte/attachments";
  // Design-system reference (issue #352). A live, single-page catalog of the
  // token layer (app.css) + the canonical component recipes the rest of the UI
  // follows, each with a when-to-use note and copy-paste markup. Its purpose is
  // to stop "design drift" — unattended agents re-inventing buttons/spacing/
  // colors every session. The .claude/rules/ui-design-system.md rule points
  // agents here before they author any UI.
  //
  // This is a developer/agent-facing INTERNAL reference, not end-user chrome, so
  // it is deliberately exempt from i18n (it is unlinked from the app and only
  // reached by navigating to /design-system directly) — see
  // .claude/rules/ui-design-system.md, which marks a dev-only styleguide as exempt. Swatches/type rows render straight
  // off the live `var(--color-*)` / `var(--fs-*)` tokens, so this page can never
  // drift from the real theme: change app.css and this updates with it.
  // +layout.svelte already inits the theme globally for every route; the toggles
  // below just read/drive the shared controller.
  import { setContext } from "svelte";
  import { theme } from "#lib/theme.svelte.js";
  import { INFO_TIPS_FORCE } from "#lib/info-tips.svelte.js";
  import IssueFilterPopover from "#lib/components/IssueFilterPopover.svelte";
  import IssueLabelChips from "#lib/components/IssueLabelChips.svelte";
  import { statusTip } from "#lib/tooltips/statusTip.svelte.js";
  import { coldResumeExplanation } from "#lib/tooltips/explanations.js";
  import type { TooltipExplanation } from "#lib/tooltips/content.js";
  import GlossaryText from "#lib/components/GlossaryText.svelte";
  import { labelChipStyle } from "#lib/label-color.js";
  // Graphical plugin-UI widgets (issue #1189). Unlike the static meter demo, these
  // widgets compute SVG geometry from props — a static copy would drift. Import the
  // real components via PluginUIRenderer so the showcase exercises the actual dispatch path.
  import PluginUIRenderer from "#lib/plugin-ui/PluginUIRenderer.svelte";
  import PluginUIRoot from "#lib/plugin-ui/PluginUIRoot.svelte";
  import IntegratedEpicRow from "#lib/components/IntegratedEpicRow.svelte";
  import type { CompletedEpic } from "#lib/types.js";
  import type { PluginUINode } from "#lib/types.js";
  import ContextMenu from "#lib/components/context-menu/ContextMenu.svelte";
  import type { CtxModel } from "#lib/components/context-menu/model.js";

  const epicExample: CompletedEpic = {
    repoPath: "/demo/checkout",
    parentIssueNumber: 42,
    parentTitle: "Complete the checkout flow",
    completedAt: Date.now() - 7 * 60 * 60_000,
    integrationBranch: "epic/42-checkout",
    children: [
      {
        number: 43,
        title: "Implement checkout",
        url: "https://example.test/issues/43",
        prNumber: 101,
        prUrl: "https://example.test/pull/101",
        mergedAt: Date.now() - 8 * 60 * 60_000,
        integrated: true,
      },
      {
        number: 44,
        title: "Retire the earlier prototype",
        url: "https://example.test/issues/44",
        prNumber: null,
        prUrl: null,
        mergedAt: null,
        integrated: false,
      },
    ],
    landingPrNumber: 102,
    landingPrUrl: "https://example.test/pull/102",
    landingState: "open",
    landingChecks: "success",
    landingMergeable: true,
    landingReady: true,
    landingStrandedAt: Date.now() - 60 * 60_000, // completed 7 h ago + 6 h threshold
    migrationPaths: [],
    migrationsAckedAt: null,
    landingConflictReworkCount: 0,
  };
  const epicActionMarkup = `<!-- One filled primary action in the card's semantic tone. Secondary actions stay .gbtn. -->
<button class="gbtn primary">Land epic</button>
<button class="gbtn" disabled aria-describedby="landing-reason">Land epic</button>
<span id="landing-reason">green CI required</span>

/* Inside IntegratedEpicLanding: quiet = slate; warn = caution; ready = green. */
.gbtn.primary {
  background: var(--epic-fill);
  border-color: var(--epic-fill);
  color: var(--epic-button-ink);
  font-weight: 600;
}
/* Ready */
.landing.ready { --epic-fill: var(--color-action-ready); --epic-button-ink: var(--color-on-action); }
/* Operator action */
.landing.warn { --epic-fill: var(--status-warn); --epic-button-ink: var(--color-on-action); }
/* Already landed */
.landing { --epic-fill: var(--color-action-quiet); --epic-button-ink: var(--color-on-quiet-action); }`;
  const epicTurnMarkup = `<span class="turn-chip">READY TO LAND</span>
<span class="waiting-chip">Waiting for 6d</span>
/* Turn label always carries meaning; slate = nothing to do / done, warn = your turn. */
.turn-chip {
  border: 1px solid var(--epic-tone);
  background: color-mix(in srgb, var(--epic-tone) 12%, transparent);
  color: var(--color-ink);
  border-radius: var(--radius-chip);
  font-size: var(--fs-micro);
}
/* Green is only for ready to land, never for already landed. */`;
  const epicPathMarkup = `<!-- Expanded IntegratedEpicRow composes these in order: -->
<ol class="landing-path">
  <li>Sub-tasks completed · 2/2 <small>1 with PR · 1 without PR</small></li>
  <li>Collected on the integration branch · 1 PR <small>epic/42-checkout</small></li>
  <li>Landing PR #102 → main · Merge-ready</li>
  <li>Landed in main</li>
</ol>
<!-- Then: Next step → included sub-task disclosure → Remove from list footer. -->
/* Markers: slate check = done; amber = running; red = CI failed;
   warn = conflict; green = merge-ready; empty ring = not reached. */
.landing-path { list-style: none; padding: 0; }
.landing-path li { display: flex; gap: 8px; padding-bottom: 12px; }
.marker { width: 15px; height: 15px; border: 1px solid var(--color-line-bright); border-radius: 50%; }
.marker.done { color: var(--status-done); border-color: var(--status-done); }
.marker.running { background: var(--color-amber); }
.marker.failure { background: var(--color-red); }
.marker.warn { background: var(--status-warn); }
.marker.ready { background: var(--color-green); }`;

  // Force the (i) / glossary affordances to render here regardless of the operator's
  // "hide info tooltips" preference (Settings → Device). This page is the canonical
  // component catalogue, so a specimen that silently vanished based on the viewer's
  // personal pref would make the reference lie about what the component looks like.
  setContext(INFO_TIPS_FORCE, true);

  type Token = { name: string; note: string };

  // Surfaces, lines and text colors — the structural palette. Names map 1:1 to
  // the `--color-*` theme tokens in app.css (single source of truth).
  const surfaces: Token[] = [
    { name: "bg", note: "App background (under the radial glow)" },
    { name: "glow", note: "Top-center radial glow toward bg" },
    { name: "panel", note: "Primary raised surface (cards, sheets)" },
    { name: "panel-2", note: "Secondary panel, slightly recessed" },
    { name: "head", note: "Header / chrome bars" },
    { name: "inset", note: "Sunken surface (inputs, terminals)" },
    { name: "hover", note: "Row/control hover fill" },
    { name: "sel", note: "Selected / active fill" },
    { name: "line", note: "Default hairline border" },
    { name: "line-bright", note: "Emphasized border / divider" },
  ];

  const textTokens: Token[] = [
    { name: "ink", note: "Body text (~12:1 on bg, AA+)" },
    { name: "ink-bright", note: "Headings / emphasized text" },
    { name: "muted", note: "Secondary text, labels (~5.5:1)" },
    { name: "faint", note: "Tertiary / disabled-ish text" },
  ];

  // Accents carry meaning — never pick a hue for looks; pick it for what it
  // signals. See the status tokens below for the running/done/blocked mapping.
  const accents: Token[] = [
    { name: "amber", note: "Running / armed / primary action" },
    { name: "green", note: "READY / actionable-complete only" },
    { name: "red", note: "Blocked / destructive / error" },
    { name: "blue", note: "Informational accent" },
    { name: "slate", note: "Idle / parked (neutral, not 'done')" },
    { name: "warn", note: "Caution / heads-up — not running, not error" },
  ];

  const dataColors: Token[] = [
    { name: "data-1", note: "Categorical series 1" },
    { name: "data-2", note: "Categorical series 2" },
    { name: "data-3", note: "Categorical series 3" },
    { name: "data-4", note: "Categorical series 4" },
    { name: "data-5", note: "Categorical series 5" },
    { name: "data-6", note: "Categorical series 6" },
    { name: "data-7", note: "Categorical series 7 / aggregate remainder" },
  ];

  // Type scale — the six deliberate rungs in app.css. Never hardcode a px size;
  // reach for the nearest rung.
  const typeScale: { name: string; px: string; note: string }[] = [
    { name: "fs-micro", px: "10px", note: "Dense chrome floor (badges)" },
    { name: "fs-meta", px: "11px", note: "Labels, numerics, buttons" },
    { name: "fs-base", px: "13px", note: "Body / titles (default)" },
    { name: "fs-lg", px: "16px", note: "Section heading" },
    { name: "fs-xl", px: "20px", note: "Page heading" },
    { name: "fs-2xl", px: "22px", note: "Hero / largest" },
  ];

  // Status tokens encode session state. The hue choices are load-bearing — the
  // notes spell out the non-obvious ones (done ≠ green; green is reserved).
  const statuses: { name: string; note: string }[] = [
    { name: "status-running", note: "Work in progress (amber)" },
    {
      name: "status-done",
      note: "WAITING / parked for the next steer — NOT actionable-complete, so it reads slate, never green",
    },
    { name: "status-blocked", note: "Blocked / needs the operator (red)" },
    { name: "status-idle", note: "Idle, no active turn (slate)" },
    {
      name: "status-warn",
      note: "Caution / heads-up — distinct from running (amber) and blocked (red)",
    },
    { name: "status-review", note: "Under review — Herd flow stage and epic child (violet)" },
    { name: "status-merging", note: "Merge under way — Herd flow stage (green, slightly dimmed)" },
    {
      name: "status-merged",
      note: "Merged / shipped — dimmed green, so the full green stays 'act now'",
    },
    { name: "status-merged-ink", note: "status-merged as a glyph or small text (AA)" },
  ];

  // Canonical markup blocks. Rendered as escaped text inside <pre>, so agents
  // (and humans) can copy the exact convention rather than re-deriving it.
  const btnMarkup = `<button class="gbtn">Action</button>
<button class="gbtn primary">Primary</button>
<button class="gbtn" disabled>Disabled</button>

/* canonical recipe — all colors via tokens, never raw hex */
.gbtn {
  background: transparent;
  border: 1px solid var(--color-line);
  border-radius: 2px;
  color: var(--color-muted);
  font-size: var(--fs-meta);
  letter-spacing: 0.08em;
  padding: 2px 8px;
}
.gbtn:hover:not(:disabled) { border-color: var(--color-amber); color: var(--color-amber); }
/* keyboard focus — flat inset amber ring (never an outer glow) */
.gbtn:focus-visible { outline: none; box-shadow: inset 0 0 0 1px var(--color-amber); }
.gbtn:disabled { opacity: 0.4; cursor: not-allowed; }
.gbtn.primary { border-color: var(--color-amber); color: var(--color-amber); }`;

  const fieldMarkup = `<input type="text" placeholder="…" />
<select>…</select>
<textarea></textarea>

/* one recipe for text input, select and textarea */
input, select, textarea {
  background: var(--color-inset);
  border: 1px solid var(--color-line);
  color: var(--color-ink-bright);
  font: inherit;
  font-size: var(--fs-base);
  padding: 8px 10px;
  border-radius: 2px;
}`;

  const badgeMarkup = `<span class="badge">OPEN</span>

.badge {
  font-size: var(--fs-micro);
  letter-spacing: 0.12em;
  text-transform: uppercase;
  padding: 1px 6px;
  border: 1px solid var(--color-line);
  border-radius: 2px;
  color: var(--color-muted);
}
/* state colors come from the accent/status tokens, applied to color + border */`;

  // Real forge label colors (GitHub's default "bug"/"good first issue"/"enhancement"
  // palette) run through the same labelChipStyle() every issue label chip uses — see
  // the "Sanctioned exception" note below.
  const demoLabelStyle = labelChipStyle("#d73a4a");
  const demoLabelStyle2 = labelChipStyle("#7057ff");
  const demoLabelStyle3 = labelChipStyle("#a2eeef");

  const labelChipMarkup = `import { labelChipStyle } from "#lib/label-color.js";

<span class={["label-chip", { hued: style !== null }]} style={style}>bug</span>

/* dark default; light theme overrides via the ancestor selector */
.label-chip.hued {
  color: var(--lc-text-d);
  border-color: var(--lc-border-d);
  background: var(--lc-fill-d);
}
:global([data-theme="light"]) .label-chip.hued {
  color: var(--lc-text-l);
  border-color: var(--lc-border-l);
  background: var(--lc-fill-l);
}`;

  const issueRowMarkup = `<div class="issue-list-row is-interactive">
  <span class="issue-list-number">#1699</span>
  <span class="issue-list-title">Diff tab: source per-line annotations</span>
  <span class="issue-list-author">by scoop</span>
  <IssueLabelChips labels={issue.labels} labelColors={issue.labelColors} />
  <span class="issue-list-actions"><button class="gbtn">Task</button></span>
</div>

<!-- The host owns semantics: New Task uses a whole-row button; Repos keeps
     links/actions; Up Next keeps checkbox/Start. The shared classes own only
     spacing, hierarchy, hover/focus and responsive label behaviour. -->`;

  // Context menu (epic #3888): the live scaffold, opened from a demo row or a button.
  let ctxDemo = $state<{ x: number; y: number; opener: HTMLElement } | null>(null);
  let ctxAttended = $state(true);
  const ctxNoop = () => {};
  const ctxDemoModel = $derived<CtxModel>({
    head: {
      id: "#3842",
      kind: "Issue",
      state: { label: "open · 40 minutes ago", tone: "idle" },
      title: "Diff tab: source per-line annotations",
    },
    groups: [
      {
        key: "understand",
        items: [
          { key: "ask", icon: "✦", label: "Ask the assistant", onselect: ctxNoop },
          { key: "details", icon: "≡", label: "Show details", onselect: ctxNoop },
        ],
      },
      {
        key: "run",
        heading: "Run",
        items: [
          {
            key: "attended",
            icon: ctxAttended ? "✓" : "□",
            label: "Attended",
            checked: ctxAttended,
            onselect: () => (ctxAttended = !ctxAttended),
          },
          {
            key: "restart",
            icon: "↻",
            label: "Restart",
            confirm: "Restart the session?",
            onselect: ctxNoop,
          },
        ],
      },
      {
        key: "open",
        items: [
          {
            key: "session",
            icon: "⧉",
            label: "Open session",
            note: "TASK-0412",
            noteMono: true,
            onselect: ctxNoop,
          },
          { key: "github", icon: "↗", label: "Open on GitHub", onselect: ctxNoop },
        ],
      },
    ],
    danger: [
      {
        key: "decommission",
        icon: "■",
        label: "Decommission",
        confirm: "Decommission it?",
        onselect: ctxNoop,
      },
    ],
  });
  function openCtxDemo(e: MouseEvent) {
    e.preventDefault();
    const opener = e.currentTarget as HTMLElement;
    const r = opener.getBoundingClientRect();
    // Right-click opens at the pointer; the button (a click, no pointer position) below itself.
    ctxDemo =
      e.type === "contextmenu"
        ? { x: e.clientX, y: e.clientY, opener }
        : { x: r.left, y: r.bottom + 4, opener };
  }

  const contextMenuMarkup = `<!-- One component for every row menu; the row kind only builds the model. -->
<ContextMenu {x} {y} label={m.issuemenu_aria({ number })} {model} opener={row} onclose={close} />

// context-menu/model.ts: context line, then understand → steer → open, then danger.
const model: CtxModel = {
  head: { id: "#3842", kind: m.ctxmenu_kind_issue(), state: { label, tone: "idle" }, title },
  // an epic's head sets \`accent: true\`: its kind chip reads amber
  groups: [
    { key: "understand", items: [{ key: "ask", icon: "✦", label, onselect: ask }] },
    // headed group; an empty group (or block) is dropped whole
    { key: "steer", heading: m.ctxmenu_group_start_task(), items: steerItems },
    // right note in mono for an identifier
    { key: "open", items: [{ key: "session", icon: "⧉", label, note: "TASK-0412", noteMono: true, onselect }] },
  ],
  // red, set apart; \`confirm\` makes any item a two-click (⚠ + question + "click again", 3 s)
  danger: [{ key: "end", icon: "■", label, confirm: "End the epic?", onselect: end }],
  // \`checked\` (true/false) makes an item a menuitemcheckbox with aria-checked
};`;

  const statusChipMarkup = `<span class="status-chip info"><span class="dot"></span>PR #42</span>
<span class="status-chip ready"><span class="dot"></span>CI passing</span>
<span class="status-chip fail"><span class="dot"></span>CI failed</span>

.status-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fs-meta);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  padding: 3px 9px;
  border: 1px solid var(--color-line);
  border-radius: 6px;          /* softer chip rung — not a 2px control, not a 999px pill */
  background: var(--color-panel-2);
  color: var(--color-muted);
}
.status-chip .dot {
  width: 7px; height: 7px;
  border-radius: 50%;
  background: currentColor;    /* dot follows the chip's hue */
}
/* semantic accent on border + text + dot, chosen by meaning */
.status-chip.info  { color: var(--color-blue);  border-color: var(--color-blue); }
.status-chip.ready { color: var(--color-green); border-color: var(--color-green); }
/* subordinate red — failure only; never a halo/pulse/wash (Four-Light Rule) */
.status-chip.fail  { color: var(--color-red);   border-color: var(--color-red); }`;

  const chipRowMarkup = `<!-- status/action chip row — read-only chips + interactive controls, one cohesive 6px set -->
<span class="status-chip info"><span class="dot"></span>PR #42</span>
<span class="status-chip ready"><span class="dot"></span>CI passing</span>
<button class="chip-action primary">Merge</button>
<button class="chip-action">Ready</button>
<button class="chip-action">⚙ Auto</button>

/* interactive control sharing the chip's 6px radius for row cohesion (a standalone button stays 2px) */
.chip-action {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font: inherit;
  font-size: var(--fs-meta);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  padding: 3px 9px;
  border: 1px solid var(--color-line-bright);
  border-radius: 6px;          /* the chip rung — NOT the forbidden 999px pill */
  background: transparent;
  color: var(--color-ink);
  cursor: pointer;
}
.chip-action:hover { background: var(--color-hover); border-color: var(--color-ink); }  /* hover-lift: action, not a resting chip */
.chip-action.primary {         /* amber primary — the loudest action in the row */
  color: var(--color-amber);
  border-color: var(--color-amber);
  box-shadow: inset 0 0 18px -10px var(--color-amber);
}`;

  const meterMarkup = `<!-- PuiMeter — plugin UI primitive (issue #1185); rendered via PluginUIRenderer -->
<div class="pui-meter">
  <div class="pui-meter-header">
    <span class="pui-meter-label">Tokens used</span>
    <span class="pui-meter-value" style:color="var(--color-blue)">42/100</span>
  </div>
  <div class="pui-meter-track" role="meter" aria-valuenow={42} aria-valuemin={0} aria-valuemax={100}>
    <div class="pui-meter-fill" style:width="42%" style:background="var(--color-blue)"></div>
  </div>
  <span class="pui-meter-caption">Monthly budget</span>
</div>

/* All sizing via tokens; tone color applied to value text + fill bar via style: */
.pui-meter-track  { height:6px; background:var(--color-inset); border:1px solid var(--color-line); border-radius:3px; overflow:hidden; }
.pui-meter-fill   { height:100%; border-radius:3px; transition:width .2s ease; }
.pui-meter-label  { font-size:var(--fs-meta); color:var(--color-ink); font-weight:600; }
.pui-meter-value  { font-size:var(--fs-micro); font-variant-numeric:tabular-nums; }
.pui-meter-caption{ font-size:var(--fs-micro); color:var(--color-muted); }`;

  // Sample nodes for the graphical plugin-UI widget demos below.
  const gaugeNode = {
    type: "gauge",
    props: { label: "5h quota", value: 72, max: 100, tone: "warn", caption: "resets 14:30" },
  } satisfies PluginUINode;

  const sparklineNode = {
    type: "sparkline",
    props: { label: "tokens/min", points: [4, 9, 7, 12, 10, 15, 11, 18, 14, 20], tone: "info" },
  } satisfies PluginUINode;

  const timeSeriesNode = {
    type: "time-series",
    props: {
      kind: "area",
      caption: "5h vs 7d usage",
      series: [
        { label: "5h", tone: "info", points: [10, 18, 14, 22, 19, 26, 30] },
        { label: "7d", tone: "warn", points: [40, 42, 38, 45, 50, 48, 55] },
      ],
    },
  } satisfies PluginUINode;

  const barChartNode = {
    type: "bar-chart",
    props: {
      bars: [
        { label: "acct-a", value: 82, tone: "error" },
        { label: "acct-b", value: 47, tone: "ok" },
        { label: "acct-c", value: 63, tone: "warn" },
      ],
    },
  } satisfies PluginUINode;

  const timelineNode = {
    type: "timeline",
    props: {
      events: [
        { at: "14:02", label: "spawned session", tone: "ok" },
        { at: "14:05", label: "quota check", caption: "5h at 72%", tone: "warn" },
        { at: "14:11", label: "refused spawn", caption: "capacity", tone: "error" },
      ],
    },
  } satisfies PluginUINode;

  const listRepos = [
    "acme/api",
    "acme/billing",
    "acme/docs",
    "acme/mobile",
    "acme/web",
    "labs/agent-sandbox",
    "labs/prototype",
    "local-scratch",
    "ops/terraform",
  ].map((label) => ({ value: `/r/${label}`, label }));
  const multiSelectNode = {
    type: "multi-select",
    props: { name: "addRepos", label: "Repository", mono: true, options: listRepos },
  } satisfies PluginUINode;
  const searchableSelectNode = {
    type: "select",
    props: {
      name: "mapRepo",
      label: "Repository",
      searchable: true,
      mono: true,
      options: listRepos,
    },
  } satisfies PluginUINode;
  const sectionsNode = {
    type: "stack",
    children: [
      {
        type: "section",
        props: { id: "repos", label: "Repositories", count: 3 },
        children: [{ type: "text", props: { value: "acme/api, acme/web, acme/docs" } }],
      },
      {
        type: "section",
        props: { id: "settings", label: "Settings" },
        children: [
          {
            type: "form",
            children: [
              { type: "number", props: { name: "poll", label: "Check every (minutes)", value: 5 } },
              {
                type: "action-button",
                props: {
                  label: "Save settings",
                  submit: true,
                  route: { method: "POST", path: "settings" },
                },
              },
            ],
          },
        ],
      },
    ],
  } satisfies PluginUINode;
  const actionListNode = {
    type: "action-list",
    props: {
      label: "Select a repo to edit its settings",
      param: "repo",
      route: { method: "POST", path: "repo/open" },
      mono: true,
      items: [
        { value: "/r/api", label: "acme/api", meta: "watching · 0/5 filed today", current: true },
        {
          value: "/r/web",
          label: "acme/web",
          meta: "needs acceptance · watching · 0/5 filed today",
        },
        { value: "/r/docs", label: "acme/docs", meta: "off · 0/5 filed today" },
      ],
    },
  } satisfies PluginUINode;

  // Descriptor strings — the node JSON a plugin would pass to ctx.publishUI().
  const listDescriptor = JSON.stringify(multiSelectNode.props.options.slice(0, 2), null, 2);
  const gaugeDescriptor = `// Plugin publishUI() descriptor — gauge
{
  "schemaVersion": 1,
  "slot": "settings-panel",
  "title": "Quota",
  "root": {
    "type": "gauge",
    "props": { "label": "5h quota", "value": 72, "max": 100, "tone": "warn", "caption": "resets 14:30" }
  }
}`;

  const sparklineDescriptor = `// Plugin publishUI() descriptor — sparkline
{
  "schemaVersion": 1,
  "slot": "settings-panel",
  "title": "Throughput",
  "root": {
    "type": "sparkline",
    "props": { "label": "tokens/min", "points": [4, 9, 7, 12, 10, 15, 11, 18, 14, 20], "tone": "info" }
  }
}`;

  const timeSeriesDescriptor = `// Plugin publishUI() descriptor — time-series
{
  "schemaVersion": 1,
  "slot": "settings-panel",
  "title": "Usage",
  "root": {
    "type": "time-series",
    "props": {
      "kind": "area",
      "caption": "5h vs 7d usage",
      "series": [
        { "label": "5h", "tone": "info", "points": [10, 18, 14, 22, 19, 26, 30] },
        { "label": "7d", "tone": "warn", "points": [40, 42, 38, 45, 50, 48, 55] }
      ]
    }
  }
}`;

  const barChartDescriptor = `// Plugin publishUI() descriptor — bar-chart
{
  "schemaVersion": 1,
  "slot": "settings-panel",
  "title": "Per-account usage",
  "root": {
    "type": "bar-chart",
    "props": {
      "bars": [
        { "label": "acct-a", "value": 82, "tone": "error" },
        { "label": "acct-b", "value": 47, "tone": "ok" },
        { "label": "acct-c", "value": 63, "tone": "warn" }
      ]
    }
  }
}`;

  const timelineDescriptor = `// Plugin publishUI() descriptor — timeline
{
  "schemaVersion": 1,
  "slot": "settings-panel",
  "title": "Activity",
  "root": {
    "type": "timeline",
    "props": {
      "events": [
        { "at": "14:02", "label": "spawned session", "tone": "ok" },
        { "at": "14:05", "label": "quota check", "caption": "5h at 72%", "tone": "warn" },
        { "at": "14:11", "label": "refused spawn", "caption": "capacity", "tone": "error" }
      ]
    }
  }
}`;

  const tooltipMarkup = `import { statusTip } from "#lib/tooltips/statusTip.svelte.js";
import type { TooltipExplanation } from "#lib/tooltips/content.js";

const explanation: TooltipExplanation = {
  title: m.my_tooltip_title(),
  summary: m.my_tooltip_summary(),
  sections: [
    { label: m.my_tooltip_label(), text: m.my_tooltip_detail() },
    // Genuinely parallel items (checks, events, outcomes) go in rows: short text, an optional
    // right-aligned aside, and a tone mark (ok ✓ · run ◷ · fail ✕ · warn ! · idle ·).
    { label: m.my_rows_label(), text: "", rows: [{ text: m.my_row(), aside: "2:59", tone: "ok" }] },
  ],
};
// Structure automatically selects the readable width; content is escaped text.
<button {@attach fromAction(statusTip, () => ({ text: explanation }))}>…</button>
// A status overview (the EPIC badge): panel: true is the session status panel's surface, and the
// optional pieces it uses — a timeline strip, a full-width section, a row meter, a note, a footer.
// navigates: true for a trigger whose click opens another view (touch: first tap previews).
const overview: TooltipExplanation = {
  title, summary,
  timeline: {
    segments: [{ from: 0, to: 0.22, tone: "done" }, { from: 0.24, to: 0.3, tone: "run" },
      { from: 0.3, to: 0.42, tone: "run", projected: true }, { from: 0.96, to: 1, tone: "landing", projected: true }],
    start: "10:21", end: "~20:00", now: { at: 0.3, label: "now 12:43" },
    legend: [{ tone: "done", label: "merged" }, { tone: "run", label: "running" }, …],
  },
  sections: [
    { label: "Forecast", text: "", note: "~1 h 45 min per step, plus ~20 min landing.",
      rows: [{ text: "Confidence", aside: "low", meter: { value: 1, max: 3 } }] },
    { label: "Steps", text: "", full: true, rows: [{ text: "#160 Baseline", aside: "2 h 10 min", tone: "ok" }] },
  ],
  footer: ["Click opens the epic in Repos."],
};
<button {@attach fromAction(statusTip, () => ({ text: overview, panel: true, navigates: true }))}>EPIC 1/5</button>
// Glossary registry entries can supply explanation: () => TooltipExplanation.
// For existing disclosure/popover shells (wide: sections flow into columns when there is room):
<TooltipBody content={explanation} wide />`;

  // Live rows example (the session status panel's shape). Exempt from i18n like the page.
  const rowsExplanation: TooltipExplanation = {
    title: "Making progress — waiting on CI",
    summary: "6 of 7 checks green. Release gate has run 9 of a usual ~43 min — done around 09:05.",
    sections: [
      {
        label: "CI · 6/7 green",
        text: "",
        rows: [
          { text: "CI / Release gate", aside: "9 / ~43 min", tone: "run" },
          { text: "CI / Unit tests", aside: "2:59", tone: "ok" },
          { text: "5 more green", tone: "ok" },
        ],
      },
      {
        label: "Next",
        text: "",
        rows: [
          { text: "Green: the PR moves on to review", tone: "ok" },
          { text: "Red: autopilot sends a CI-fix steer", tone: "fail" },
        ],
      },
    ],
  };

  // Live status-panel example (the EPIC badge's shape). Exempt from i18n like the page.
  const overviewExplanation: TooltipExplanation = {
    title: "Epic #158 running for 2 h 22 min",
    summary: "1 of 5 steps merged. At this pace the epic lands today around 20:00.",
    timeline: {
      segments: [
        { from: 0, to: 0.22, tone: "done" },
        { from: 0.24, to: 0.25, tone: "run" },
        { from: 0.25, to: 0.42, tone: "run", projected: true },
        { from: 0.42, to: 0.6, tone: "done", projected: true },
        { from: 0.6, to: 0.78, tone: "done", projected: true },
        { from: 0.78, to: 0.96, tone: "done", projected: true },
        { from: 0.96, to: 1, tone: "landing", projected: true },
      ],
      start: "10:21",
      end: "~20:00",
      now: { at: 0.25, label: "now 12:43" },
      legend: [
        { tone: "done", label: "merged" },
        { tone: "run", label: "running" },
        { tone: "done", projected: true, label: "forecast" },
        { tone: "landing", projected: true, label: "landing" },
      ],
    },
    sections: [
      {
        label: "Time",
        text: "",
        rows: [
          { text: "Started", aside: "Oct 9, 10:21" },
          { text: "Agents active", aside: "2 h 14 min" },
          { text: "Waited, no agent ran", aside: "8 min" },
        ],
      },
      {
        label: "Forecast",
        text: "",
        rows: [
          { text: "Remaining", aside: "~7 h 15 min" },
          { text: "Done around", aside: "~20:00" },
          { text: "Range", aside: "18:15–22:15" },
          { text: "Confidence", aside: "low", meter: { value: 1, max: 3 } },
        ],
        note: "~1 h 45 min per step, one after another (1 slot), plus ~20 min landing.",
      },
      {
        label: "Steps",
        text: "",
        full: true,
        rows: [
          {
            text: "#160 Baseline, U-15 decision and PostgreSQL 18",
            aside: "2 h 10 min",
            tone: "ok",
          },
          { text: "#161 Bun as package manager", aside: "04:13 · ~1 h 40 min left", tone: "run" },
          { text: "#159 Test server sync", aside: "ready · waiting for a slot" },
        ],
      },
    ],
    footer: ["/repo · Epic #158", "⏱ 2h 22m on the clock, ticking since Oct 9, 10:21"],
  };

  const glossMarkup = `<!-- In a message value, wrap a term with [[id|Label]]: -->
<!-- "Shepherd groups sessions under an [[epic|epic]]." -->

<!-- GlossaryText parses the markers and renders each term as a GlossaryTerm: -->
<GlossaryText text={m.feat_epic_runner_body()} />

<!-- GlossaryTerm is the low-level trigger + tooltip (rarely used directly): -->
<GlossaryTerm id="epic" label="epic" />

/* .gloss-term — applied by GlossaryTerm to its trigger button */
.gloss-term {
  background: none;
  border: none;
  padding: 0;
  font: inherit;
  color: inherit;
  cursor: help;
  text-decoration: underline dashed;
  text-decoration-color: var(--color-line-bright);
  text-underline-offset: 3px;
}`;

  const panelMarkup = `<section class="panel">…</section>

.panel {
  background: var(--color-panel);
  border: 1px solid var(--color-line);
  border-radius: 2px;
}
/* recessed child surface (input wells, terminals): var(--color-inset) */`;

  const segCtrlMarkup = `<div class="seg-row">
  <button class={["seg-btn", { "seg-active": active === "a" }]} aria-pressed={active === "a"}
    onclick={() => active = "a"}>A</button>
  <button class={["seg-btn", { "seg-active": active === "b" }]} aria-pressed={active === "b"}
    onclick={() => active = "b"}>B</button>
  <button class={["seg-btn", { "seg-active": active === "c" }]} aria-pressed={active === "c"}
    onclick={() => active = "c"}>C</button>
</div>

/* Segmented control (mobile flow mode). If placed inside a horizontally-padded
   parent, add margin-inline: calc(-1 * var(--mobile-shell-pad)) to escape that
   padding; not needed when the parent is already full-bleed (e.g. .panel.flow). */
.seg-row {
  display: flex;
  border-bottom: 1px solid var(--color-line);
}
.seg-btn {
  flex: 1;
  min-width: 0;
  min-height: 44px;
  border: 0;
  border-right: 1px solid var(--color-line);
  background: none;
  font-family: inherit;
  font-size: var(--fs-base);
  cursor: pointer;
  padding: 0 2px;
  /* Inactive labels use --color-muted for ≥4.5:1 contrast; active uses --color-amber */
  color: var(--color-muted);
  text-align: center;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.seg-btn:last-child { border-right: 0; }
.seg-btn:hover { color: var(--color-ink); }
.seg-btn.seg-active {
  color: var(--color-amber);
  background: var(--color-inset);
  box-shadow: inset 0 -2px 0 var(--color-amber);
}
.seg-btn:focus-visible {
  outline: none;
  box-shadow: inset 0 0 0 1px var(--color-amber);
}`;

  const iconBtnMarkup = `<!-- Default (28px hit area) -->
<button type="button" class="icon-btn" aria-label="Refresh">
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
       stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/>
    <path d="M21 3v5h-5"/>
  </svg>
</button>

<!-- Busy/loading: .spin on the glyph (reduced-motion safe) -->
<button type="button" class="icon-btn" aria-label="Loading">
  <svg class="spin" viewBox="0 0 24 24" fill="none" stroke="currentColor"
       stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/>
    <path d="M21 3v5h-5"/>
  </svg>
</button>

<!-- Compact (44px touch target) -->
<button type="button" class="icon-btn compact" aria-label="Close">
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
       stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M18 6 6 18"/><path d="M6 6l12 12"/>
  </svg>
</button>

<!-- Unicode-glyph child (e.g. a standalone fold chevron): the recipe only sizes
     SVG glyphs, so a text glyph needs its own font-size (matches .vp-fold) -->
<button type="button" class="icon-btn" style="font-size: var(--fs-base)" aria-label="Fold">
  <span aria-hidden="true">▾</span>
</button>

/* canonical recipe — all sizes/colors via tokens, never raw px/hex */
.icon-btn {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--icon-btn-hit);    /* 28px — desktop square hit area */
  height: var(--icon-btn-hit);
  padding: 0;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 2px;
  color: var(--color-faint);     /* quiet resting default */
  cursor: pointer;
  transition: color .12s, border-color .12s, background .12s;
}
.icon-btn:hover { color: var(--color-ink-bright); border-color: var(--color-line-bright); }
.icon-btn:focus-visible { outline: none; box-shadow: inset 0 0 0 1px var(--color-amber); }
.icon-btn:disabled { cursor: default; opacity: .6; }
.icon-btn.compact { width: var(--mobile-actionbar-hit); height: var(--mobile-actionbar-hit); } /* 44px touch target */
.icon-btn svg { width: var(--icon-btn-glyph); height: var(--icon-btn-glyph); display: block; } /* 18px glyph */
/* the recipe sizes SVG glyphs only — a Unicode text-glyph child needs its own
   font-size on the button (e.g. .vp-fold sets font-size: var(--fs-base)) */

/* .spin marks a busy/loading glyph (reduced-motion guarded) */
.spin { animation: icon-btn-spin 0.8s linear infinite; }
@media (prefers-reduced-motion: reduce) { .spin { animation: none; } }`;

  const scrimMarkup = `<div class="scrim"><!-- dialog --></div>

/* .scrim lives in app.css — one canonical backdrop for every dialog/drawer.
   Theme-aware dim (never a raw rgba()) + a soft blur so the app recedes.
   The blur stays on ::before: a panel inside a backdrop-filter host vanishes
   whenever Chrome on macOS drops that layer for a frame. */
.scrim {
  position: fixed;
  inset: 0;
  background: var(--color-scrim);
  isolation: isolate;
}
.scrim::before {
  content: "";
  position: fixed;
  inset: 0;
  z-index: -1;
  pointer-events: none;
  will-change: backdrop-filter;
  -webkit-backdrop-filter: blur(3px);
  backdrop-filter: blur(3px);
}
/* Existing modal backdrops use class="overlay" and keep their own
   background/z-index; app.css adds the same blur layer to .overlay too. */`;
</script>

<svelte:head>
  <title>Shepherd · Design system</title>
</svelte:head>

<main id="main-content" class="ds">
  <header class="ds-head">
    <div>
      <h1>Design system</h1>
      <p class="lede">
        The token layer + canonical component recipes the Shepherd UI follows. Consult this before
        authoring any UI: use the <code>--color-*</code> / <code>--fs-*</code> tokens, reuse a
        recipe below, and never introduce raw hex or ad-hoc sizes. Swatches render live from
        <code>app.css</code>, so this page tracks the real theme.
      </p>
    </div>
    <div class="ds-toggles">
      <button class="gbtn" onclick={() => theme.cycle()}>Theme: {theme.pref}</button>
      <button class={["gbtn", { primary: theme.contrast }]} onclick={() => theme.toggleContrast()}>
        Contrast: {theme.contrast ? "high" : "normal"}
      </button>
    </div>
  </header>

  <!-- ── Foundations ──────────────────────────────────────────────────── -->
  <section class="panel">
    <h2>Color · surfaces &amp; lines</h2>
    <p class="when">
      Build with these for any background, border or fill — never a literal hex. Surfaces nest bg →
      panel → inset; borders use line / line-bright.
    </p>
    <div class="swatches">
      {#each surfaces as t (t.name)}
        <figure class="swatch">
          <span class="chip" style="background: var(--color-{t.name})"></span>
          <figcaption><code>--color-{t.name}</code><span>{t.note}</span></figcaption>
        </figure>
      {/each}
    </div>
  </section>

  <section class="panel">
    <h2>Color · text</h2>
    <p class="when">
      Pick by hierarchy: ink for body, ink-bright to emphasize, muted/faint to recede.
    </p>
    <div class="swatches">
      {#each textTokens as t (t.name)}
        <figure class="swatch">
          <span class="text-sample" style="color: var(--color-{t.name})">Aa</span>
          <figcaption><code>--color-{t.name}</code><span>{t.note}</span></figcaption>
        </figure>
      {/each}
    </div>
  </section>

  <section class="panel">
    <h2>Color · accents</h2>
    <p class="when">
      Hues are semantic, not decorative — choose by meaning. <strong>Green is reserved</strong> for genuinely
      actionable-complete (READY); a finished-but-parked session is slate, not green.
    </p>
    <div class="swatches">
      {#each accents as t (t.name)}
        <figure class="swatch">
          <span class="chip" style="background: var(--color-{t.name})"></span>
          <figcaption><code>--color-{t.name}</code><span>{t.note}</span></figcaption>
        </figure>
      {/each}
    </div>
  </section>

  <section class="panel">
    <h2>Color · categorical data</h2>
    <p class="when">
      Use these ordered tones for categorical charts whose series are also identified by text. They
      encode identity, never status. Green is intentionally absent so READY stays exclusive.
    </p>
    <div class="swatches">
      {#each dataColors as t (t.name)}
        <figure class="swatch">
          <span class="chip" style="background: var(--color-{t.name})"></span>
          <figcaption><code>--color-{t.name}</code><span>{t.note}</span></figcaption>
        </figure>
      {/each}
    </div>
  </section>

  <section class="panel">
    <h2>Type scale</h2>
    <p class="when">
      Six rungs — anchor on fs-base (13px). Reach for the nearest rung; never invent a size.
    </p>
    <ul class="type-list">
      {#each typeScale as t (t.name)}
        <li>
          <span class="type-demo" style="font-size: var(--{t.name})">Shepherd</span>
          <code>--{t.name}</code><span class="px">{t.px}</span><span class="note">{t.note}</span>
        </li>
      {/each}
    </ul>
  </section>

  <section class="panel">
    <h2>Type families</h2>
    <p class="when">
      Inter (--font-sans) for everything read, buttons included; it is the inherited default.
      JetBrains Mono (--font-mono) only for identifiers (TASK-…, #issue, PR #…, SHAs, versions, repo
      names, @logins), code, paths, the terminal and numeric readouts — set on that element, never
      on a container. Never a literal family, never a third.
    </p>
    <ul class="type-list">
      <li>
        <span class="type-demo" style="font-family: var(--font-sans)">Review blocked</span>
        <code>--font-sans</code><span class="note">Titles, body, labels, buttons</span>
      </li>
      <li>
        <span class="type-demo" style="font-family: var(--font-mono)">
          TASK-4727 · 9a073251e · 10:44
        </span>
        <code>--font-mono</code><span class="note">Identifiers, code, terminal, readouts</span>
      </li>
    </ul>
  </section>

  <section class="panel">
    <h2>Status tokens</h2>
    <p class="when">
      Session state → hue. Driven by app.css <code>--status-*</code>; read the notes — the mapping
      is load-bearing.
    </p>
    <ul class="status-list">
      {#each statuses as s (s.name)}
        <li>
          <span class="status-dot" style="background: var(--{s.name})"></span>
          <code>--{s.name}</code><span class="note">{s.note}</span>
        </li>
      {/each}
    </ul>
  </section>

  <section class="panel">
    <h2>Epics to land · filled primary action</h2>
    <p class="when">
      <strong>When:</strong> the one next action for an epic, where a ghost button was too easy to overlook.
      This is a scoped exception to the default button recipe. Warn for operator action, green only for
      merge-ready, slate for removing a landed epic. Use the theme-aware foreground tokens. A locked action
      always has its reason beside it and an accessible description.
    </p>
    <pre><code>{epicActionMarkup}</code></pre>
  </section>
  <section class="panel">
    <h2>Epics to land · whose turn</h2>
    <p class="when">
      <strong>When:</strong> identifying who acts next. SHEPHERD IS ON IT is amber with a pulsing pip
      (and a sweep along the collapsed row) while Shepherd acts, YOUR TURN is warn, READY TO LAND is green,
      DONE is slate. The additional waiting chip reports elapsed time from completion. Neither replaces
      the next-step explanation.
    </p>
    <pre><code>{epicTurnMarkup}</code></pre>
  </section>
  <section class="panel">
    <h2>Epics to land · vertical path</h2>
    <p class="when">
      <strong>When:</strong> distinguishing task completion from work reaching main. The first count is
      all finished tasks; PR inclusion is separate. Click these live cards to see the path, next action,
      lock reason, confirmation and child disclosure at sidebar width.
    </p>
    <div style="max-width: 340px">
      <IntegratedEpicRow
        epic={epicExample}
        onland={async () => {}}
        ondismiss={() => {}}
        onackmigrations={() => {}}
      />
      <IntegratedEpicRow
        epic={{
          ...epicExample,
          parentIssueNumber: 45,
          parentTitle: "Landing checks failed",
          landingChecks: "failure",
          landingReady: false,
          landingStrandedAt: null,
        }}
        onland={async () => {}}
        ondismiss={() => {}}
        onackmigrations={() => {}}
      />
    </div>
    <pre><code>{epicPathMarkup}</code></pre>
  </section>

  <!-- ── Component recipes ────────────────────────────────────────────── -->
  <section class="panel">
    <h2>Buttons</h2>
    <p class="when">
      <strong>When:</strong> any in-chrome action. Base <code>.gbtn</code> is the default; add
      <code>.primary</code> for the single emphasized action in a group. <strong>When not:</strong>
      destructive actions get a red treatment + confirmation, not a plain button.
    </p>
    <div class="demo">
      <button class="gbtn">Action</button>
      <button class="gbtn primary">Primary</button>
      <button class="gbtn" disabled>Disabled</button>
    </div>
    <pre><code>{btnMarkup}</code></pre>
  </section>

  <section class="panel">
    <h2>Icon buttons</h2>
    <p class="when">
      <strong>When:</strong> an icon-only chrome control that needs a clear square hit target and a
      glyph recognisable at a distance — e.g. the Viewport header's resume, decommission, redraw
      (wrench), and fold controls. Desktop hit area is <code>--icon-btn-hit</code> (28px); add
      <code>.compact</code> for the <code>--mobile-actionbar-hit</code> (44px) touch target. Use a
      <code>.spin</code> class on the glyph for a busy/loading state (reduced-motion safe). The
      recipe sizes <code>svg</code> glyphs (18px) — a Unicode text-glyph child (e.g. a standalone
      fold chevron) needs its own <code>font-size</code> on the button, as <code>.vp-fold</code>
      does.
      <strong>When not:</strong> a control with a visible text label uses <code>.gbtn</code>
      (icon + word), not <code>.icon-btn</code>; a decorative disclosure caret inside an
      already-clickable labeled pill (e.g. the git-actions caret) is just a Unicode
      <code>▾</code>/<code>▴</code> and gets no hit area of its own; destructive actions still need their
      red treatment + confirm.
    </p>
    <div class="demo">
      <button type="button" class="icon-btn" aria-label="Refresh">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" /><path d="M21 3v5h-5" />
        </svg>
      </button>
      <button type="button" class="icon-btn" aria-label="Loading (spinning)">
        <svg
          class="spin"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" /><path d="M21 3v5h-5" />
        </svg>
      </button>
      <button type="button" class="icon-btn" aria-label="Close">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M18 6 6 18" /><path d="M6 6l12 12" />
        </svg>
      </button>
      <button
        type="button"
        class="icon-btn"
        aria-label="Decommission (confirm)"
        style="background: var(--color-red); border-color: var(--color-red); color: var(--color-bg)"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M18 6 6 18" /><path d="M6 6l12 12" />
        </svg>
      </button>
      <button type="button" class="icon-btn" aria-label="Upload">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="M17 8l-5-5-5 5" /><path
            d="M12 3v12"
          />
        </svg>
      </button>
      <button type="button" class="icon-btn" aria-label="Alert">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path
            d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"
          /><path d="M12 9v4" /><path d="M12 17h.01" />
        </svg>
      </button>
      <button type="button" class="icon-btn" aria-label="Disabled example" disabled>
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M18 6 6 18" /><path d="M6 6l12 12" />
        </svg>
      </button>
      <button type="button" class="icon-btn compact" aria-label="Compact (44px touch target)">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" /><path d="M21 3v5h-5" />
        </svg>
      </button>
      <button
        type="button"
        class="icon-btn"
        style="font-size: var(--fs-base)"
        aria-label="Fold (Unicode chevron — standalone fold control, not a labeled-pill caret)"
      >
        <span aria-hidden="true">▾</span>
      </button>
    </div>
    <pre><code>{iconBtnMarkup}</code></pre>
  </section>

  <section class="panel">
    <h2>Form fields</h2>
    <p class="when">
      <strong>When:</strong> text input, select (dropdown) and textarea all share one recipe — a
      sunken <code>--color-inset</code> well with a <code>--color-line</code> border.
      <strong>When not:</strong> boolean choices use a toggle/checkbox, not a select.
    </p>
    <div class="demo demo-col">
      <input type="text" placeholder="Prompt…" />
      <select><option>main</option><option>develop</option></select>
      <textarea placeholder="Longer text…"></textarea>
    </div>
    <pre><code>{fieldMarkup}</code></pre>
  </section>

  <section class="panel">
    <h2>Badges &amp; chips</h2>
    <p class="when">
      Two status primitives, split by size and context.
      <strong>Badge</strong> — the smallest inline, read-only micro-label (2px radius, 10px, no dot)
      embedded in running text, a table cell, or beside a title for a single state token.
      <strong>Status chip</strong> — the 6px chip-row control (11px, optional leading dot,
      thumb-reachable) for a row of functional-status values (git / CI / PR / ready). Both may carry
      a semantic hue on border + text; only the chip adds the dot and the softer radius.
      <strong>When not:</strong> a badge stays read-only — a clickable control is a button. But
      <em>inside a status/action chip row</em> a button may adopt the chip's 6px radius so the row reads
      as one cohesive chip set (a standalone button stays 2px); hue is reserved for genuine state, never
      decoration.
    </p>

    <p class="when"><strong>Badge</strong> — inline micro-label:</p>
    <div class="demo">
      <span class="badge">OPEN</span>
      <span class="badge" style="color: var(--color-green); border-color: var(--color-green)">
        READY
      </span>
      <span class="badge" style="color: var(--color-red); border-color: var(--color-red)">
        BLOCKED
      </span>
    </div>
    <pre><code>{badgeMarkup}</code></pre>

    <p class="when"><strong>Status chip</strong> — functional-status row (radius 6px):</p>
    <div class="demo">
      <span class="status-chip"><span class="dot"></span>PR #42</span>
      <span class="status-chip info"><span class="dot"></span>PR #42</span>
      <span class="status-chip ready"><span class="dot"></span>CI passing</span>
      <span class="status-chip ready"><span class="dot"></span>READY</span>
      <span class="status-chip fail"><span class="dot"></span>CI failed</span>
    </div>
    <p class="when">
      The <code>fail</code> chip's red is <strong>subordinate</strong> — text + border + dot only, never
      a halo, pulse, or wash — so the blocked-agent pip stays the loudest red on screen (Four-Light Rule).
    </p>
    <pre><code>{statusChipMarkup}</code></pre>

    <p class="when">
      <strong>Chip-row cohesion</strong> — inside a status/action row, interactive controls (MERGE, READY,
      ⚙ AUTO) may share the chip's 6px radius so the whole row reads as one cohesive chip set, not a 6px-chip
      + 2px-button mix. The action still separates itself with its hover-lift (a resting status chip never
      lifts) and, for the primary, the amber treatment — a deliberate relaxation of shape-encodes-interactivity,
      scoped to the chip row; a standalone button stays 2px:
    </p>
    <div class="demo">
      <span class="status-chip info"><span class="dot"></span>PR #42</span>
      <span class="status-chip ready"><span class="dot"></span>CI passing</span>
      <button type="button" class="chip-action primary">Merge</button>
      <button type="button" class="chip-action">Ready</button>
      <button type="button" class="chip-action">⚙ Auto</button>
    </div>
    <pre><code>{chipRowMarkup}</code></pre>

    <p class="when">
      <strong>Two scoped allowances beyond a literal chip row</strong> — used by the Viewport
      identity row (task bar), where a control relates to the git chip strip it sits with but is not
      physically <em>in</em>
      a chip row. Each is justified on its own footing, not by treating the identity row as one cohesive
      cluster:
    </p>
    <ul class="when">
      <li>
        <strong>Standalone ghost chip</strong> — a read-only <em>identity label</em> (the
        <code>TASK-XX</code>
        designation) may take the 6px radius as a <strong>hue-less, dot-less</strong> boxed label. Distinct
        from the inline 2px badge (status tokens) and the semantic status chip (hue + dot): the ghost
        chip is shape-only and never borrows a status color.
      </li>
      <li>
        <strong>Chip-radius disclosure control</strong> — the control that <em>discloses</em> a chip
        strip (the git-rail foldout) may take the 6px radius to rhyme with what it opens, and may
        keep a subordinate inset glow (<code>inset 0 0 18px -10px</code>) on its semantic states as
        the disclosure's emphasis — a tight −10px inner tint, never a broadcast halo, so the
        blocked-agent pip stays the loudest red (Four-Light Rule).
      </li>
      <li>
        <strong>What stays a badge</strong> — read-only status pips that live among other 2px badges (the
        ready pip, the plan-gate / autopilot status badges in the identity row) remain the 2px badge primitive,
        so a lone 6px chip is never stranded between 2px siblings.
      </li>
    </ul>

    <p class="when">
      <strong>Sanctioned exception — issue label chips render the real forge color.</strong> Rule 4
      above ("accent hues are semantic, not decorative") governs Shepherd's OWN chrome — states
      Shepherd itself defines (READY, running, blocked). Issue labels are the opposite: they are
      <em>data</em>, not chrome — a label's color is whatever the forge (GitHub, etc.) assigned it,
      the same way an avatar's color is whoever the person is. This is the ONLY place raw
      data-driven color is allowed into chip chrome; nowhere else may a hex/rgba literal stand in
      for a semantic token.
    </p>
    <p class="when">
      The raw forge hex is never used verbatim (a fully-saturated yellow or navy label is unreadable
      against a near-black or near-white row). Instead it is normalized through OKLCH (<code>
        label-color.ts
      </code>): the source hue and chroma are preserved, but lightness is substituted for a fixed
      per-theme constant (<code>LABEL_CHIP_THEME</code>), so every label — regardless of hue —
      clears WCAG AA (4.5:1) text contrast in both themes (verified by a gamut-aware worst-case test
      over every hue/chroma the browser can actually paint). The tunable knobs (text/border
      lightness, fill lightness + alpha, per theme) live in that one constant, not scattered across
      components.
    </p>
    <div class="demo">
      <span class="label-chip-demo" style={demoLabelStyle}>bug</span>
      <span class="label-chip-demo" style={demoLabelStyle2}>good first issue</span>
      <span class="label-chip-demo" style={demoLabelStyle3}>enhancement</span>
    </div>
    <pre><code>{labelChipMarkup}</code></pre>
  </section>

  <section class="panel">
    <h2>Issue-list rows</h2>
    <p class="when">
      <strong>When:</strong> an issue appears in New Task, Repos or Up Next. Use the shared row
      anatomy for number, truncating title, secondary metadata, forge labels and trailing actions.
      The host still owns the correct semantics: never put a checkbox/link/button inside a whole-row
      button. Labels cap against the row's actual width, not the viewport.
      <strong>When not:</strong> expanded epic content remains an in-flow panel beneath its issue row;
      it is not forced into this single-line recipe.
    </p>
    <div class="demo demo-col">
      <div class="issue-list-row is-interactive">
        <span class="issue-list-number">#1699</span>
        <span class="issue-list-title">Diff tab: source per-line annotations</span>
        <span class="issue-list-author">by scoop</span>
        <IssueLabelChips
          labels={["enhancement", "feedback", "operator UX"]}
          labelColors={{ enhancement: "#a2eeef", feedback: "#d4c5f9", "operator UX": "#7057ff" }}
        />
        <span class="issue-list-actions"><button class="gbtn">Task</button></span>
      </div>
      <div class="issue-list-row is-interactive">
        <input type="checkbox" aria-label="Select issue 1630" />
        <span class="issue-list-number">#1630</span>
        <span class="issue-list-title">Revive stranded sessions after restart</span>
        <span class="issue-list-meta">2d</span>
        <span class="issue-list-actions"><button class="gbtn primary">Start</button></span>
      </div>
    </div>
    <pre><code>{issueRowMarkup}</code></pre>
  </section>

  <section class="panel">
    <h2>Context menu</h2>
    <p class="when">
      <strong>When:</strong> a row in a list (issue, epic, epic child, session) offers its actions
      on right-click, long-press, the Menu key or ⋯. Build a <code>CtxModel</code> and render
      <code>ContextMenu</code> from <code>#lib/components/context-menu</code>: a non-clickable
      context line (identifier in mono, kind chip, state dot, one-line title), then understand →
      steer (headed groups) → open (in-app targets first, external links last) → a red danger block.
      The component owns the rest: on the desktop a popover with no scrim — Esc (capture phase, so a
      host <code>a11yDialog</code> stays open), outside click and scroll close; arrows, Home/End and
      Tab move focus and plain keys never reach the host; the menu stays in the viewport and scrolls
      inside; focus returns to the row, which carries a frame while its menu is open, and falls back
      to the menu itself when no item is left. It closes once its opener leaves the document. A ⋯
      trigger passes <code>anchored</code>: the menu hangs below it, its height capped to the space
      beneath, and the button's own click toggles. Opened from a listbox row by Shift+F10 / the Menu
      key, <code>returnFocus</code> gives focus back to the list. In the phone layout (<code>
        PHONE_LAYOUT_QUERY
      </code>) the same menu is a modal bottom sheet: an
      <code>aria-modal</code> dialog portaled to <code>&lt;body&gt;</code> over the
      <code>.scrim</code> (the rest of the page inert), with a grip, a larger title, rows of at
      least 48px and a Close button that Tab reaches and focus falls back to; a tap on the scrim
      closes it. Leave out what doesn't fit — never disable it. <code>confirm</code> gives any item
      the shared two-click;
      <code>lines</code> puts non-clickable lines under an item (a repo's short status and its
      hints),
      <code>foot</code> a closing line under everything (what only works elsewhere, and where).
      <strong>When not:</strong> a single control's menu (task ID, PR badge, steer picker, merge method)
      keeps its own content; a choice that must block the app is a modal (scrim recipe).
    </p>
    <div class="demo demo-col">
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div class="issue-list-row is-interactive" oncontextmenu={openCtxDemo}>
        <span class="issue-list-number">#3842</span>
        <span class="issue-list-title">Right-click this row</span>
      </div>
      <div>
        <button class="gbtn" type="button" onclick={openCtxDemo}>Open the context menu</button>
      </div>
    </div>
    {#if ctxDemo}
      <ContextMenu
        x={ctxDemo.x}
        y={ctxDemo.y}
        label="Actions for issue #3842"
        model={ctxDemoModel}
        opener={ctxDemo.opener}
        onclose={() => (ctxDemo = null)}
      />
    {/if}
    <pre><code>{contextMenuMarkup}</code></pre>
  </section>

  <section class="panel">
    <h2>Plugin UI · meter</h2>
    <p class="when">
      <strong>When:</strong> a plugin publishes a <code>meter</code> node via
      <code>ctx.publishUI</code>
      to display a numeric progress value relative to a maximum (e.g. token budget, rate-limit usage,
      task completion). The filled bar and value text share the same tone color; ratio is clamped to [0,
      1]. <strong>When not:</strong> for determinate process progress inside Shepherd's own chrome,
      prefer a loading indicator; <code>PuiMeter</code> is plugin-data only.
    </p>
    <div class="demo">
      <div class="pui-meter-demo">
        <div class="pui-meter-header-demo">
          <span class="pui-meter-label-demo">Tokens used</span>
          <span class="pui-meter-value-demo" style:color="var(--color-blue)">42/100</span>
        </div>
        <div
          class="pui-meter-track-demo"
          role="meter"
          aria-valuenow={42}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            class="pui-meter-fill-demo"
            style:width="42%"
            style:background="var(--color-blue)"
          ></div>
        </div>
        <span class="pui-meter-caption-demo">Monthly budget</span>
      </div>
    </div>
    <pre><code>{meterMarkup}</code></pre>
  </section>

  <section class="panel">
    <h2>Plugin UI · gauge</h2>
    <p class="when">
      <strong>When:</strong> a plugin publishes a <code>gauge</code> node via
      <code>ctx.publishUI</code>
      to display a single numeric value as a radial arc — e.g. quota consumption, capacity, or rate. The
      arc and percentage text share the tone color; the ratio is clamped to [0, 1]. Rendered from the
      whitelisted SVG registry; theme-aware.
      <strong>When not:</strong> use <code>meter</code> for a linear bar;
      <code>gauge</code> is for circular, at-a-glance readouts.
    </p>
    <div class="demo" style="max-width: 280px">
      <PluginUIRenderer node={gaugeNode} />
    </div>
    <pre><code>{gaugeDescriptor}</code></pre>
  </section>

  <section class="panel">
    <h2>Plugin UI · sparkline</h2>
    <p class="when">
      <strong>When:</strong> a plugin publishes a <code>sparkline</code> node via
      <code>ctx.publishUI</code>
      to surface a compact inline trend from a short numeric history — e.g. tokens/min, error rate, or
      latency over the last N samples. Single-series only; no axis labels (for those, use
      <code>time-series</code>). Theme-aware SVG polyline.
    </p>
    <div class="demo" style="max-width: 280px">
      <PluginUIRenderer node={sparklineNode} />
    </div>
    <pre><code>{sparklineDescriptor}</code></pre>
  </section>

  <section class="panel">
    <h2>Plugin UI · time-series</h2>
    <p class="when">
      <strong>When:</strong> a plugin publishes a <code>time-series</code> node via
      <code>ctx.publishUI</code>
      to compare one or more numeric series over time — e.g. 5 h vs. 7-day usage. Supports
      <code>kind: "line"</code> (default) or <code>"area"</code> fills. Each series carries an independent
      tone color from the design-token vocabulary. Theme-aware SVG.
    </p>
    <div class="demo" style="max-width: 320px">
      <PluginUIRenderer node={timeSeriesNode} />
    </div>
    <pre><code>{timeSeriesDescriptor}</code></pre>
  </section>

  <section class="panel">
    <h2>Plugin UI · bar-chart</h2>
    <p class="when">
      <strong>When:</strong> a plugin publishes a <code>bar-chart</code> node via
      <code>ctx.publishUI</code>
      to show a categorical distribution — e.g. per-account quota usage. Each bar carries an independent
      tone color. Default orientation is <code>"horizontal"</code>; pass
      <code>"vertical"</code> for a column chart. Theme-aware, token-driven layout.
    </p>
    <div class="demo" style="max-width: 280px">
      <PluginUIRenderer node={barChartNode} />
    </div>
    <pre><code>{barChartDescriptor}</code></pre>
  </section>

  <section class="panel">
    <h2>Plugin UI · timeline</h2>
    <p class="when">
      <strong>When:</strong> a plugin publishes a <code>timeline</code> node via
      <code>ctx.publishUI</code>
      to surface a chronological list of discrete events — e.g. session lifecycle, quota checks, or spawn
      refusals. Each event carries a timestamp (<code>at</code>), a label, an optional
      <code>caption</code>, and a tone dot. Theme-aware; no SVG — pure token-driven layout.
    </p>
    <div class="demo">
      <PluginUIRenderer node={timelineNode} />
    </div>
    <pre><code>{timelineDescriptor}</code></pre>
  </section>

  <section class="panel">
    <h2>Plugin UI · filterable lists</h2>
    <p class="when">
      <strong>When:</strong> a choice among more options than a native dropdown handles well, such
      as repos. <code>multi-select</code> picks several for a <code>submit</code> button, a
      <code>searchable</code> <code>select</code> picks one, and <code>action-list</code> POSTs on a
      row click and costs one node however many rows it has. The filter appears from 8 rows, and the
      host keeps plugin order until a query ranks matches.
      <strong>When not:</strong> a few fixed values stay a plain <code>select</code>.
    </p>
    <div class="demo">
      <PluginUIRenderer node={multiSelectNode} />
    </div>
    <div class="demo">
      <PluginUIRenderer node={searchableSelectNode} />
    </div>
    <div class="demo">
      <PluginUIRenderer node={actionListNode} />
    </div>
    <pre><code>{listDescriptor}</code></pre>
  </section>

  <section class="panel">
    <h2>Plugin UI · sections and form</h2>
    <p class="when">
      <strong>When:</strong> a plugin page has parts the operator visits for different reasons. Two
      or more <code>section</code> nodes directly under the root become tabs. A <code>form</code>
      groups inputs with the one button that saves them; the button wakes up on the first edit.
      <strong>When not:</strong> a plugin's on/off switch belongs in <code>header.toggle</code>,
      which applies at once.
    </p>
    <div class="demo">
      <PluginUIRoot pluginId="demo" node={sectionsNode} />
    </div>
    <pre><code>{JSON.stringify(sectionsNode.children[1], null, 2)}</code></pre>
  </section>

  <section class="panel">
    <h2>Glossary term</h2>
    <p class="when">
      <strong>When:</strong> a dashed underline marks a term that has a definition in the glossary
      registry. Internal terms (kind <code>"internal"</code>) show an in-app definition only.
      External terms (kind <code>"external"</code>) add a locale-aware Wikipedia link. The
      presentation is chosen <strong>per interaction</strong>: hover or focus (fine pointer) opens a
      small anchored,
      <strong>non-blocking popover</strong> (no scrim) that dismisses on Esc, outside pointerdown,
      or scroll/resize; tap (coarse pointer) opens an <strong>in-flow inline disclosure</strong>
      that pushes content down and dismisses on Esc or outside pointerdown — but not on scroll.
      <strong>When not:</strong> do not use for decorative underlines or links — every dashed-underline
      term must resolve to a glossary entry.
    </p>
    <div class="demo">
      <p class="gloss-demo-text">
        <GlossaryText
          text="Shepherd groups sessions under an [[epic|epic]] and posts results to a [[pr|PR]]."
        />
      </p>
    </div>
    <pre><code>{glossMarkup}</code></pre>
    <h3>Explanatory tooltips</h3>
    <p class="note">
      A title, a short summary, then labelled sections. Keep one idea per section; foreground costs,
      consequences and choices. Plain strings are for short labels. Use the shared tooltip module,
      including inside glossary disclosures.
    </p>
    <div class="demo-row">
      <button
        class="gbtn"
        {@attach fromAction(statusTip, () => ({
          text: coldResumeExplanation({ context: "147k", units: "1.2" }),
        }))}
      >
        ⚠ Cold cache · ~1.2 units
      </button>
      <GlossaryText text="[[plan-gate|Plan gate]] · [[autopilot|Autopilot]]" />
      <button class="gbtn" {@attach fromAction(statusTip, () => ({ text: rowsExplanation }))}>
        ◷ Waiting on CI
      </button>
      <button
        class="gbtn"
        {@attach fromAction(statusTip, () => ({ text: overviewExplanation, panel: true }))}
      >
        EPIC 1/5
      </button>
    </div>
    <pre><code>{tooltipMarkup}</code></pre>
  </section>

  <section class="panel">
    <h2>Panels &amp; surfaces</h2>
    <p class="when">
      <strong>When:</strong> group related content on a raised <code>--color-panel</code> surface;
      nest inputs/terminals on the recessed <code>--color-inset</code>. The app shell layers head →
      panel → inset for depth.
    </p>
    <div class="demo">
      <div class="mini-panel">
        panel
        <div class="mini-inset">inset</div>
      </div>
    </div>
    <pre><code>{panelMarkup}</code></pre>
  </section>

  <section class="panel">
    <h2>Segmented control</h2>
    <p class="when">
      <strong>When:</strong> a single-select view switch with ≤5 equal options that must all be
      visible at once (e.g. the Herd status filter on mobile). Prefer scrollable chips when there
      are more than 5 options or labels vary widely in length. Equal-width segments via
      <code>flex:1; min-width:0</code>; 44 px touch target (<code>min-height:44px</code>);
      <code>--fs-base</code> (13 px) labels; no uppercase, no letter-spacing (monospace). Active
      state: <code>--color-amber</code> text + <code>--color-inset</code> fill + amber 2 px bottom
      inset. Inactive: <code>--color-muted</code> (≥4.5:1 contrast — not the lower-contrast
      <code>--color-faint</code>). Full-bleed on mobile via
      <code>margin-inline: calc(-1 * var(--mobile-shell-pad))</code>.
    </p>
    <div class="demo">
      <div class="seg-row-demo">
        <button class="seg-btn-demo seg-active-demo" aria-pressed="true">All</button>
        <button class="seg-btn-demo" aria-pressed="false">Ready</button>
        <button class="seg-btn-demo" aria-pressed="false">Research</button>
        <button class="seg-btn-demo" aria-pressed="false">Done</button>
        <button class="seg-btn-demo" aria-pressed="false">Owed</button>
      </div>
    </div>
    <pre><code>{segCtrlMarkup}</code></pre>
  </section>

  <section class="panel">
    <h2>Modal &amp; scrim</h2>
    <p class="when">
      <strong>When:</strong> a blocking dialog, modal or side drawer dims
      <em>and</em> blurs the app behind a <code>--color-scrim</code> backdrop (theme-aware — never a
      raw <code>rgba()</code>), so the foreground reads clearly. Use the global <code>.scrim</code>
      class for new backdrops; existing modals on <code>.overlay</code> inherit the same blur from
      <code>app.css</code>. The dialog itself is a <code>.panel</code>.
    </p>
    <div class="demo">
      <div class="scrim-demo">
        <span class="scrim-fill"></span>
        <div class="mini-panel dialog">Dialog</div>
      </div>
    </div>
    <pre><code>{scrimMarkup}</code></pre>
  </section>

  <section class="panel">
    <h2>Filter popover</h2>
    <p class="when">
      <strong>When:</strong> collapsing a set of related list filters into a compact
      <em>Filters · N</em> control — e.g. the issue lists in the Repos pane and New Task. Uses the
      native <code>popover="manual"</code> top-layer together with the <code>anchorPopover</code>
      recipe from <code>#lib/floating-anchor</code> (same pattern as InfoTip). Non-modal, small,
      anchored: no scrim, dismiss on Esc or outside pointerdown.
      <strong>When not:</strong> don't use for a single toggle (prefer an inline chip or checkbox) or
      for a modal dialog (use the scrim recipe above).
    </p>
    <div class="demo">
      <IssueFilterPopover showMine={true} />
    </div>
    <pre><code>{"<IssueFilterPopover showMine={viewer != null} coachTargets />"}</code></pre>
  </section>
</main>

<style>
  .ds {
    max-width: 880px;
    margin: 0 auto;
    padding: 28px 20px 80px;
    display: flex;
    flex-direction: column;
    gap: 20px;
  }
  .ds-head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 16px;
    flex-wrap: wrap;
  }
  h1 {
    font-size: var(--fs-xl);
    color: var(--color-ink-bright);
    margin: 0 0 6px;
    letter-spacing: 0.04em;
  }
  h2 {
    font-size: var(--fs-lg);
    color: var(--color-ink-bright);
    margin: 0 0 8px;
    letter-spacing: 0.04em;
  }
  .lede {
    margin: 0;
    max-width: 60ch;
    color: var(--color-muted);
    line-height: 1.6;
  }
  .ds-toggles {
    display: flex;
    gap: 8px;
    flex-shrink: 0;
  }
  code {
    color: var(--color-ink-bright);
    background: var(--color-inset);
    padding: 0 4px;
    border-radius: 2px;
  }
  .when {
    margin: 0 0 14px;
    color: var(--color-muted);
    line-height: 1.6;
    max-width: 70ch;
  }
  .when strong {
    color: var(--color-ink);
  }

  .panel {
    background: var(--color-panel);
    border: 1px solid var(--color-line);
    border-radius: 2px;
    padding: 18px 20px;
  }

  /* swatches */
  .swatches {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
    gap: 12px;
  }
  .swatch {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 0;
  }
  .chip {
    width: 34px;
    height: 34px;
    border-radius: 2px;
    border: 1px solid var(--color-line);
    flex-shrink: 0;
  }
  .text-sample {
    width: 34px;
    height: 34px;
    display: grid;
    place-items: center;
    font-size: var(--fs-lg);
    flex-shrink: 0;
  }
  figcaption {
    display: flex;
    flex-direction: column;
    gap: 2px;
    font-size: var(--fs-meta);
  }
  figcaption span {
    color: var(--color-faint);
  }

  /* type scale */
  .type-list,
  .status-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .type-list li,
  .status-list li {
    display: flex;
    align-items: baseline;
    gap: 12px;
  }
  .type-demo {
    color: var(--color-ink-bright);
    min-width: 130px;
  }
  .px {
    color: var(--color-faint);
    font-size: var(--fs-meta);
  }
  .note {
    color: var(--color-muted);
    font-size: var(--fs-meta);
  }
  .status-dot {
    width: 12px;
    height: 12px;
    border-radius: 50%;
    flex-shrink: 0;
    align-self: center;
  }

  /* component demos */
  .demo {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    margin-bottom: 14px;
  }
  .demo-col {
    flex-direction: column;
    align-items: stretch;
    max-width: 320px;
  }

  /* canonical recipes mirrored locally (documentation), all token-driven */
  .gbtn {
    background: transparent;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: var(--color-muted);
    font-size: var(--fs-meta);
    letter-spacing: 0.08em;
    padding: 2px 8px;
    cursor: pointer;
    transition:
      border-color 0.12s,
      color 0.12s;
  }
  .gbtn:hover:not(:disabled) {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }
  .gbtn:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  .gbtn:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  .gbtn.primary {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }
  input,
  select,
  textarea {
    background: var(--color-inset);
    border: 1px solid var(--color-line);
    color: var(--color-ink-bright);
    font: inherit;
    font-size: var(--fs-base);
    padding: 8px 10px;
    border-radius: 2px;
    width: 100%;
    box-sizing: border-box;
  }
  textarea {
    resize: none;
    min-height: 70px;
  }
  .badge {
    font-size: var(--fs-micro);
    letter-spacing: 0.12em;
    text-transform: uppercase;
    padding: 1px 6px;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    color: var(--color-muted);
  }
  /* Issue label chip demo — mirrors IssueRow's .label-chip.hued recipe: --lc-* vars
     (from labelChipStyle()) drive dark-default color/border/fill, overridden per theme
     via the ancestor [data-theme="light"] selector. See the "Sanctioned exception" note
     in the Badges & chips section above. */
  .label-chip-demo {
    font-size: var(--fs-micro);
    letter-spacing: 0.1em;
    text-transform: uppercase;
    border-radius: 2px;
    padding: 1px 5px;
    color: var(--lc-text-d);
    border: 1px solid var(--lc-border-d);
    background: var(--lc-fill-d);
  }
  :global([data-theme="light"]) .label-chip-demo {
    color: var(--lc-text-l);
    border-color: var(--lc-border-l);
    background: var(--lc-fill-l);
  }
  /* Status chip — 6px chip-row control; distinct from the 2px .chip color swatch above */
  .status-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--fs-meta);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    padding: 3px 9px;
    border: 1px solid var(--color-line);
    border-radius: 6px;
    background: var(--color-panel-2);
    color: var(--color-muted);
  }
  .status-chip .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
  }
  .status-chip.info {
    color: var(--color-blue);
    border-color: var(--color-blue);
  }
  .status-chip.ready {
    color: var(--color-green);
    border-color: var(--color-green);
  }
  /* subordinate red — failure only; never a halo/pulse/wash (Four-Light Rule) */
  .status-chip.fail {
    color: var(--color-red);
    border-color: var(--color-red);
  }
  /* interactive control sharing the chip's 6px radius for row cohesion (a standalone button stays 2px) */
  .chip-action {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font: inherit;
    font-size: var(--fs-meta);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    padding: 3px 9px;
    border: 1px solid var(--color-line-bright);
    border-radius: 6px;
    background: transparent;
    color: var(--color-ink);
    cursor: pointer;
  }
  /* hover-lift marks the action — a resting status chip never lifts */
  .chip-action:hover {
    background: var(--color-hover);
    border-color: var(--color-ink);
  }
  /* amber primary — the loudest action in the row */
  .chip-action.primary {
    color: var(--color-amber);
    border-color: var(--color-amber);
    box-shadow: inset 0 0 18px -10px var(--color-amber);
  }
  /* PuiMeter demo styles (mirrors PuiMeter.svelte) */
  .pui-meter-demo {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-width: 280px;
  }
  .pui-meter-header-demo {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 8px;
  }
  .pui-meter-label-demo {
    font-size: var(--fs-meta);
    color: var(--color-ink);
    font-weight: 600;
  }
  .pui-meter-value-demo {
    font-size: var(--fs-micro);
    font-variant-numeric: tabular-nums;
  }
  .pui-meter-track-demo {
    height: 6px;
    background: var(--color-inset);
    border: 1px solid var(--color-line);
    border-radius: 3px;
    overflow: hidden;
  }
  .pui-meter-fill-demo {
    height: 100%;
    border-radius: 3px;
  }
  .pui-meter-caption-demo {
    font-size: var(--fs-micro);
    color: var(--color-muted);
  }
  .mini-panel {
    background: var(--color-panel-2);
    border: 1px solid var(--color-line);
    border-radius: 2px;
    padding: 14px;
    color: var(--color-muted);
    font-size: var(--fs-meta);
  }
  .mini-inset {
    background: var(--color-inset);
    border: 1px solid var(--color-line);
    border-radius: 2px;
    padding: 10px;
    margin-top: 8px;
    color: var(--color-faint);
  }
  .scrim-demo {
    position: relative;
    width: 240px;
    height: 120px;
    /* faux app content (stripes) behind the scrim so the blur is visible */
    background: repeating-linear-gradient(
      45deg,
      var(--color-bg),
      var(--color-bg) 8px,
      var(--color-line) 8px,
      var(--color-line) 16px
    );
    border: 1px solid var(--color-line);
    border-radius: 2px;
    overflow: hidden;
    display: grid;
    place-items: center;
  }
  .scrim-fill {
    position: absolute;
    inset: 0;
    background: var(--color-scrim);
    -webkit-backdrop-filter: blur(3px);
    backdrop-filter: blur(3px);
  }
  .dialog {
    position: relative;
    z-index: 1;
    background: var(--color-panel);
  }

  /* segmented control demo */
  .seg-row-demo {
    display: flex;
    width: 100%;
    max-width: 390px;
    border: 1px solid var(--color-line);
    border-radius: 2px;
    overflow: hidden;
  }
  .seg-btn-demo {
    flex: 1;
    min-width: 0;
    min-height: 44px;
    border: 0;
    border-right: 1px solid var(--color-line);
    background: none;
    font-family: inherit;
    font-size: var(--fs-base);
    cursor: pointer;
    padding: 0 2px;
    color: var(--color-muted);
    text-align: center;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .seg-btn-demo:last-child {
    border-right: 0;
  }
  .seg-active-demo {
    color: var(--color-amber);
    background: var(--color-inset);
    box-shadow: inset 0 -2px 0 var(--color-amber);
  }

  .gloss-demo-text {
    margin: 0;
    color: var(--color-ink);
    font-size: var(--fs-base);
    line-height: 1.6;
  }

  pre {
    background: var(--color-inset);
    border: 1px solid var(--color-line);
    border-radius: 2px;
    padding: 12px 14px;
    overflow-x: auto;
    margin: 0;
  }
  pre code {
    background: none;
    padding: 0;
    color: var(--color-ink);
    font-size: var(--fs-meta);
    line-height: 1.6;
  }
</style>
