---
name: Shepherd
description: Self-hosted mission control for interactive Claude Code, a terminal-native green-phosphor HUD.
colors:
  bg: "#0a0d0c"
  glow: "#0d1211"
  panel: "#0f1413"
  panel-2: "#0c100f"
  head: "#0a0f0d"
  inset: "#070a09"
  hover: "#0c1110"
  sel: "#18211e"
  line: "#1b2422"
  line-bright: "#2c3835"
  ink: "#c4d0cb"
  ink-bright: "#eef4f0"
  muted: "#7c8c86"
  faint: "#4a5752"
  amber: "#e8a13a"
  green: "#5ad19a"
  red: "#e5484d"
  blue: "#4a90d9"
  slate: "#566460"
typography:
  title:
    fontFamily: "Inter Variable, Inter, ui-sans-serif, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: "normal"
  body:
    fontFamily: "Inter Variable, Inter, ui-sans-serif, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.45
    letterSpacing: "normal"
  label:
    fontFamily: "Inter Variable, Inter, ui-sans-serif, system-ui, sans-serif"
    fontSize: "11px"
    fontWeight: 500
    lineHeight: 1.2
    letterSpacing: "0.12em"
  numeric:
    fontFamily: "Inter Variable, Inter, ui-sans-serif, system-ui, sans-serif"
    fontSize: "11px"
    fontWeight: 400
    lineHeight: 1.2
    letterSpacing: "0.06em"
    fontFeature: "tnum"
  identifier:
    fontFamily: "Berkeley Mono, JetBrains Mono, ui-monospace, SFMono-Regular, Menlo, monospace"
    fontSize: "11px"
    fontWeight: 400
    lineHeight: 1.2
    letterSpacing: "0.12em"
rounded:
  sm: "2px"
  md: "3px"
  chip: "6px"
  lg: "12px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
components:
  panel:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.ink}"
    rounded: "0"
    padding: "10px 14px"
  button:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "7px 14px"
  button-hover:
    backgroundColor: "{colors.hover}"
    textColor: "{colors.ink}"
  button-primary:
    backgroundColor: "transparent"
    textColor: "{colors.amber}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "7px 14px"
  input:
    backgroundColor: "{colors.inset}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: "10px 12px"
  pip:
    backgroundColor: "{colors.amber}"
    size: "9px"
    rounded: "50%"
  status-chip:
    backgroundColor: "{colors.panel-2}"
    textColor: "{colors.muted}"
    typography: "{typography.label}"
    letterSpacing: "0.08em"
    rounded: "{rounded.chip}"
    padding: "3px 9px"
  compose-sheet:
    backgroundColor: "{colors.head}"
    textColor: "{colors.ink}"
    rounded: "{rounded.lg}"
    padding: "12px 14px"
---

# Design System: Shepherd

## 1. Overview

**Creative North Star: "The Phosphor Watchfloor"**

Shepherd is the dim room where one operator watches a herd of live agents at 2am. The interface is an instrument panel, not a dashboard: a near-black, green-tinted ground with text glowing like phosphor on a CRT, status lights that mean something, and gauges that read at a glance. Machine text (designations, hashes, code, the terminal itself) stays monospace because it is, literally, terminal output; everything a human reads runs in a quiet, legible sans. The aesthetic is earned, not styled: it reads like mission telemetry or an aircraft glass cockpit, where every mark on screen is a measurement and decoration is a liability.

The system is dense and quiet. Surfaces are flat and square, separated by hairline strokes and shifts in tonal value rather than shadows or cards. Color is rationed: the ground and chrome are desaturated greens and grays, and saturation is spent almost entirely on the four status lights and the single amber action. When nothing needs the operator, the screen is calm to the point of being recessive. When an agent is blocked, the red pip is unmistakable. That contrast between calm and alarm is the whole design.

This system explicitly rejects four families. It is not a **generic SaaS dashboard** (no rounded-card grids, pastel gradients, hero-metric tiles, or sans-on-white). It is not a **consumer chat app** (no bubbly, emoji-forward, soft coziness). It is not an **enterprise admin panel** (no heavy gray chrome or density-without-elegance). It is not **crypto or gamer neon** (no glow-on-black spectacle, RGB, or glassmorphism for its own sake). If a mark on screen is not telemetry, it does not belong.

**One exception:** Shepherd Wrapped (`/wrapped`), the yearly recap, deliberately drops this look for flat bold grounds, a rounded display face (Bagel Fat One) and cartoon sheep. Its tokens (`--wrapped-*` in `ui/src/lib/components/wrapped/wrapped.css`) and typeface stay on that page; its offer card in the HUD follows this document.

**Key Characteristics:**

- Two typefaces with fixed jobs: Inter for reading, Berkeley Mono for machine text; hierarchy from weight, case, and color, never a third family.
- Near-black green-phosphor ground; chroma reserved for four status lights plus one amber action.
- Flat, square panels separated by tonal layering and 1px hairlines; no shadows at rest.
- Dense, telemetry-first layout that reads at a glance and survives on a phone in one hand.
- Calm by default, alarm when earned: the blocked state is the loudest thing on screen.

## 2. Colors

A desaturated, green-tinted monochrome ground with four reserved status accents. Dark is the default theme; a luminance-inverted light theme shares the same green-tinted family for daytime use.

### Primary

- **Signal Amber** (#e8a13a): The single action accent and the "working" status light. Carries the primary button (as an outline + inset glow, never a fill), active toolbar states, and the slow scanline wash over the live terminal. Its scarcity is what makes it read as "act here."

### Secondary

- **Phosphor Green** (#5ad19a): The "ready" light and the ready check glyph. Reserved for actionable-complete (a session ready to merge). Means go / ship. It does not paint a merely finished turn — a parked WAITING agent is not "done, ignore me."
- **Alert Red** (#e5484d): The "blocked, needs you" light. The loudest color in the system; it appears only when an agent is waiting on the operator.
- **Cold Blue** (#4a90d9): Informational accent and links. Never a status light; keeps "info" distinct from "state."
- **Idle Slate** (#566460): The "idle / parked" light. A near-neutral so a quiet agent recedes rather than nags. Carries both a dormant agent and a WAITING one (finished its turn, parked for the operator's next steer); a hollow ring vs a solid dot separates parked from idle.

### Neutral

- **Deep Pine Black** (#0a0d0c): The app ground, lifted by a faint radial glow (#0d1211) at the top.
- **Console Panel** (#0f1413) / **panel-2** (#0c100f) / **head** (#0a0f0d) / **inset** (#070a09): The tonal layering vocabulary. Depth is built by stepping these values, not by stacking shadows.
- **Phosphor Ink** (#c4d0cb): Body text, ~12:1 on the ground.
- **Bright Phosphor** (#eef4f0): Emphasis text, titles, the value the eye should land on.
- **Muted Sage** (#7c8c86): Secondary text and metadata, ~5.5:1 (AA).
- **Faint Moss** (#4a5752): De-emphasized labels, disabled glyphs, the quietest legible step.
- **Hairline** (#1b2422) / **Bright Hairline** (#2c3835): The 1px strokes that separate every flat panel.

### Named Rules

**The Four-Light Rule.** Status speaks in exactly four colors: amber (working), green (ready / actionable-complete), red (blocked), slate (idle / parked, including a WAITING agent awaiting its next steer). These hues are reserved for **state — never decoration**. State is not only _agent_ state: a **functional-status chip** reporting genuine machine state (git / CI / PR / ready) is status too, and may carry the matching semantic hue (blue stays informational, not a status light). What the rule forbids is a _decorative_ element borrowing a status color, which would dilute the only signal that must never be missed. Green is spent only on a ready-to-ship session, never on a merely finished turn — so a parked agent reads quiet, not "done, ignore me."

**Red is rationed by loudness, not banned outright.** The _loudest_ red — a pulsing, haloed status pip, or the oxblood header wash (`--wash-blocked`) — stays fully reserved for blocked agent state, so it is never out-competed. Quieter, _subordinate_ red is permitted for non-agent failure: a CI-failure chip may go red on its text, border and dot, and the usage-limit bar may go red when `pct > 90` (approaching cap) as a bar-fill/text-only signal. Neither carries a halo, pulse, or wash, so a blocked agent's red pip remains the loudest red on screen.

**The Quiet Ground Rule.** The surface is desaturated green-black; visible chroma stays at or below ~10% of any screen, spent on status lights and the one amber action. If the screen looks colorful at rest, color has leaked out of its lane.

## 3. Typography

**Display / Body / Label Font:** Inter (`--font-sans`: Inter Variable, ui-sans-serif, system-ui, sans-serif).

**Machine Font:** Berkeley Mono (`--font-mono`: with JetBrains Mono, ui-monospace, SFMono-Regular, Menlo, monospace).

**Character:** Inter carries everything the operator reads: titles, summaries, prose, labels and readouts, with tabular figures on by default so numbers never reflow. Berkeley Mono marks machine text: designations, issue and PR numbers, SHAs, versions, paths, code and the terminal, plus chrome that deliberately sets `--font-mono`. Personality comes from weight, case, letter-spacing, and ink brightness. Base size is a deliberate 13px, tight and instrument-like.

### Hierarchy

- **Title** (Inter 600, 13px, 1.35): Panel and section headers, the agent designation, the value the operator scans for. Brighter ink (Bright Phosphor) does as much work as the weight.
- **Body** (Inter 400, 13px, 1.45, tabular figures): Default running text. The global base on `html, body`.
- **Label** (Inter 500, 11px, uppercase, +0.12em): Buttons, tab and status labels, toolbar chrome. The wide tracking and small caps read as machine labeling, not prose.
- **Numeric** (Inter 400, 11px, +0.06em, tabular): Token counts, usage percentages, gauge readouts. Tabular figures so digits never reflow as values tick.
- **Identifier** (Berkeley Mono, 11px, +0.12em): Task designations, `#issue` and `PR #` numbers, SHAs, versions. Always mono, everywhere, so the same ID reads the same in every surface.

### Scale (implemented rung ladder)

The hierarchy above is realized as a 6-rung type scale, the single source of truth for every font size. The rungs are CSS custom properties on `:root` in `app.css`; components read them as `var(--fs-*)` and never hardcode a px size. The ladder is anchored on the 11px (label / numeric) and 13px (title / body) defined above, with 10px as a deliberate floor so dense chrome never drops into sub-10px territory.

- **micro** (`--fs-micro`, 10px): The floor. Dense chrome: pip captions, micro-badges, the tightest metadata.
- **meta** (`--fs-meta`, 11px): Label and Numeric. Buttons, tab and status labels, counts, readouts.
- **base** (`--fs-base`, 13px): Title and Body. The global base size and default running text.
- **lg** (`--fs-lg`, 16px): Step-up emphasis: modal section heads, mobile inputs (also avoids iOS zoom-on-focus).
- **xl** (`--fs-xl`, 20px): Prominent modal and empty-state headings.
- **2xl** (`--fs-2xl`, 22px): The largest display step: update-modal hero and the like.

### Named Rules

**The Two Typeface Rule.** Inter for reading, Berkeley Mono for machine text (identifiers, code, paths, terminal). Use `var(--font-sans)` (inherited by default) or `var(--font-mono)`, never a literal family and never a third typeface. Hierarchy is built from size, weight, case, and color.

**The Tabular Rule.** Every numeral that updates in place (tokens, gauges, counts, percentages) uses tabular figures. Digits must hold their column so a ticking value reads as motion, not jitter.

## 4. Elevation

This system is flat by doctrine. Depth is built from tonal layering, not shadow: the four ground values (inset #070a09 < panel-2 #0c100f < panel #0f1413 < head #0a0f0d) step against each other, and 1px hairlines (#1b2422, brightening to #2c3835 on focus or hover) draw every boundary. At rest there are no drop shadows and no glassmorphism. The only ambient light in the system is the faint radial glow at the top of the page and the inset amber glow on a primary button.

Shadows are permitted in exactly one situation: a summoned overlay. Bottom sheets and modals that rise over the live terminal carry a single soft shadow to lift them off the busy backdrop, paired with a subtle backdrop blur. The same logic extends to small anchored surfaces summoned by interaction — tooltips, dropdowns, context menus, popovers. In every case the shadow is a response to state (the surface was invoked), never a resting decoration.

### Shadow Vocabulary

- **Sheet lift** (`box-shadow: 0 -8px 40px rgba(0,0,0,0.5)`): The rising compose / bottom-sheet overlay, anchored to the bottom edge.
- **Popover lift** (`box-shadow: 0 6px 24px rgba(0,0,0,0.45)`, nearby variants tolerated): Small anchored surfaces summoned by interaction — tooltips, dropdowns, context menus, anchored popovers. Invoked, not resting. The `rgba(0,0,0)` base is intentionally theme-static: it reads correctly on both themes, and being near-invisible on the dark ground is fine — tonal steps carry depth there.
- **Action inset glow** (`box-shadow: inset 0 0 18px -10px var(--color-amber)`): The amber primary/active button. An internal glow, not an outer drop.

### Named Rules

**The Flat Panel Rule.** Surfaces are flat and square at rest. Depth comes from tonal value and hairlines. A drop shadow on a resting panel is prohibited; if you reach for one, you are missing a tonal step.

**The Earned Shadow Rule.** Shadows appear only as a response to invocation (a sheet or modal rising over the terminal, or a popover/tooltip/menu summoned at its anchor). No shadow exists to make a static element look "lifted."

## 5. Components

### Buttons

- **Shape:** Gently squared (2px radius) — the default for a **standalone** button. Square enough to read as instrument hardware, never pill-shaped. Two softenings are sanctioned, neither reaching the forbidden full pill (999px): a _status chip_ steps to the 6px chip radius (see Status Chip below), and an interactive control that sits **inside a status/action chip row** may adopt that same 6px radius so the row reads as one cohesive chip set. A button standing on its own outside such a row stays 2px.
- **Default:** Outline ghost. Transparent fill, 1px Bright Hairline border, Phosphor Ink text, uppercase 11px label at +0.12em, padding 7px 14px.
- **Primary / Active:** Same ghost geometry, but border and text switch to Signal Amber with an inset amber glow (`inset 0 0 18px -10px`). The amber primary is never a solid amber fill; the glow does the emphasis. **Phone exception:** the floating New button over the phone list (`MobileFabs.svelte`, and the Android app's `HerdActions`) is a solid amber fill with `bg` text, because an outline would not stand out from the rows passing below it. It is the only one on the screen.
- **Hover:** Background lifts to `hover` (#0c1110); border brightens. No motion beyond the tonal shift.

### Status Chip

- **When:** A compact **functional-status** readout in a chip row — git / CI / PR / critic / ready state. It is a distinct control class from a structural **Panel** (square, 0 radius) and the inline **Badge** (the smallest 2px micro-label embedded in running text or a table cell). It differs from a **Button** by _role_ — a chip reports state, a button acts — but the two are no longer forced apart by _radius_: inside a status/action chip row an interactive control may take the chip's 6px radius (see Chip-row cohesion below). Reach for a chip when a row of machine-state values must read at a glance and stay thumb-reachable.
- **Shape:** The 6px chip radius (`rounded.chip`) — the one softer step in the system, between the 2px control and the forbidden 999px pill. Padding ~3px 9px, uppercase 11px label (`--fs-meta`) at +0.08em, 1px Hairline border, `panel-2` fill.
- **Semantic accent:** A chip may carry its status hue on **border + text + an optional leading dot**, chosen by meaning (blue = informational / PR, green = passing / ready, amber = in progress, slate = idle / parked). The hue is not decoration — it _is_ the status. Always pair it with a non-color cue: the label carries the meaning, the dot reinforces it; hue never stands alone.
- **Subordinate red:** A functional failure (e.g. CI failed) may go red on text + border + dot, but never takes a halo, pulse, or wash — that loudest red stays reserved for the blocked agent pip (see the Four-Light Rule).
- **Chip-row cohesion (interactive controls):** When a status/action chip row also carries interactive controls — the PR menu chip, the critic verdict chip, ⚙ AUTO, Redeploy, plan review — those controls may adopt the same 6px chip radius so the whole row reads as **one cohesive chip set**, rather than a 6px-chip + 2px-button mix. This is a deliberate relaxation of the shape-encodes-interactivity signal (a _standalone_ button is still 2px; see Buttons) — inside a chip row, row cohesion wins. Interactivity is then carried by the cues that already separate action from readout: the action label, the hover-lift (a resting status chip never lifts), and the amber primary treatment. The full pill (999px) stays forbidden here as everywhere.
- **Top-bar right cluster (cross-surface cohesion):** The header's four bordered right-cluster badges — held / update / what's-new (incl. the compact what's-new pip) — and the ⌘K search trigger share the same 6px chip radius rung so the header's boxed controls and the GitRail row read as one corner language, not two design systems. This is a **radius-only** alignment: each control keeps its own existing chrome (its fill — transparent, tinted, or inset — the fixed `--topbar-ctl-h` height, its sans-serif label font (vs the chip recipe's mono), and the update badge's amber attention pulse) and is **not** converted to the compact `panel-2` status-chip recipe. The borderless gear glyph and the square (0-radius) status tallies are outside this set — they already share the `--topbar-ctl-h` **height** token but not the radius rung, and are unchanged. Only the corner rung is newly shared.
- **Two scoped allowances beyond a literal chip row** (used by the Viewport identity row / task bar, where a control relates to the git chip strip it sits with but is not physically _in_ a chip row). Each is justified on its own footing, **not** by pretending the identity row is a contiguous chip cluster:
  - **Standalone ghost chip** — a read-only _identity label_ (the `TASK-XX` designation) may take the 6px chip radius as a **hue-less, dot-less** boxed label. It is distinct from both the inline 2px **Badge** (kept for status tokens) and the semantic **Status Chip** (which carries hue + dot): the ghost chip is shape-only, reserved for the primary identity label, and never borrows a status color.
  - **Chip-radius disclosure control** — the interactive control that _discloses_ a chip strip (the git-rail foldout) may adopt the 6px radius to rhyme with what it opens, and may retain a subordinate **inset glow** (`inset 0 0 18px -10px`) on its semantic states as the disclosure's emphasis. This is a scoped deviation from the no-halo rule for status chips; it stays subordinate (a tight −10px inner tint, never a broadcast halo) so the blocked-agent pip's pulse + oxblood wash remain the loudest red (Four-Light Rule).
  - **What stays a Badge:** read-only status pips that live among other 2px badges — the ready pip and the plan-gate / autopilot status badges in the identity row — remain the **2px Badge** primitive, so a lone 6px chip is never stranded between 2px siblings.

### Inputs / Fields

- **Style:** Recessed. `inset` (#070a09) background, 1px Hairline border, 2px radius, padding ~10px 12px, Body type.
- **Focus:** Border brightens to Bright Hairline. No outer glow ring; the system stays flat.
- **Compose sheet:** On mobile, text entry is a bottom sheet on `head` at 94% opacity, 12px top radius, rising with a 0.18s ease-out and a 3px backdrop blur over the dimmed terminal.

### Panels / Containers

- **Corner Style:** Square (0 radius). Structural surfaces do not round.
- **Background:** `panel` / `head` over the `bg` ground; nested regions step down to `panel-2` / `inset`.
- **Border:** 1px Hairline on all sides. Never a single colored side-stripe.
- **Shadow Strategy:** None at rest (see Elevation).
- **Internal Padding:** 10px 14px is the standard toolbar/panel inset; gaps of 8 to 10px between controls.

### Herd Row (ledger)

- **Structure:** rows are ledger lines split by a 1px Hairline above each row. No card borders, no per-row colour rule: the status pip carries state.
- **Activity edge:** a WORKING row carries a 2px activity fuse (`ActivityFuse.svelte`, `fuse.ts`) along its bottom edge, the full width of the row, and no pip: the moving edge is what says "working". Every activity refills it from the left. It burns down linearly over 8 minutes and is empty exactly when the server's stall check trips. The fill is amber, dimmed to half its intensity so the light reads over it; it goes Muted after about 6 quiet minutes and red when the newest tool call failed under a minute ago, and the 2px brighter tip then stands 7px tall as a notch across the track, so the error does not rest on hue alone. On a selected row its bare track takes the brightened hairline colour, so the cursor line's bottom frame stays intact. A 14px band of light sweeps back and forth over what is left of the fill (transform only): its run shrinks as the fuse burns, its tempo follows tool calls in the last minute (0.9s a pass when busy, 2.8s with none), it drifts at 4.2s once quiet, and it stops when the fuse is empty. It rests after 60s without operator input while Shepherd is in the foreground (visible and focused), and with every other endless animation after 15s once it is not (`motion-settle.ts`, `data-settle="long"`, #3035); its base style parks it at the tip, so a rested light reads as a brighter tip. Stillness alone therefore never means stalled: the empty fuse does. Tempo changes go through the animation's playback rate, so the light never jumps. Before the first activity it is a dashed track with a faint light running its full length, never read as stalled. Under reduced motion the light is off, the fill returns to full intensity and the refill jumps. Its legend lives in the row's status panel (hover the clock), and the status word plus its recency ride the row's accessible description.
- **Selection:** the terminal's cursor line. The row steps to the `sel` ground and its hairlines above and below brighten to Bright Hairline. Selection is not a status, so it never takes a status hue.
- **Nesting:** epic and experiment children nest by indentation (one 20px step, 12px in a compact sidebar), never by a rail.
- **Quiet rows:** an idle row's name steps down from Bright Phosphor to Phosphor Ink so working and blocked rows lead. A WAITING row stays bright: it is parked for the operator's next steer.

### Status Pip (signature)

- A 9px circle filled with the status color (amber / red / slate). A working herd row shows no pip: its activity edge carries the state. Elsewhere the "working" pip pulses via an expanding, fading halo (`pip-pulse`, 1.5s ease-out — a compositor-only transform/opacity pseudo-element, not an animated box-shadow). A ready-to-ship agent shows a bare green check glyph instead of a filled dot — green is reserved for that actionable-complete state. A WAITING (`done`) agent is parked, not complete, so it shares the idle slate hue but takes a hollow ring instead of idle's solid dot. Status never relies on hue alone: position, the pulse, the check glyph, the hollow-vs-solid ring, and the WORKING / WAITING / IDLE / BLOCKED label all carry meaning.

### Chat Working Indicator

- The Chat view's "working…" line leads with the same activity fuse as the herd row's bottom edge, shortened to a 40×3 track in the gutter that fills from the left, with its tip at the right end of the fill and the same sweeping light. It has the same states and colours, and the error notch stands 7px tall across the track. Beside it, the line reads the latest tool call verbatim, how long ago the agent last did anything and its tool calls per minute (`$ bun test · 12s ago · 3/min`). After a failed call it says the last tool call failed without naming a tool, since the summary skips bookkeeping tools and need not be the call that failed, ticking with the clock. That readout is `aria-hidden`; the `role="status"` line announces only "working…", never a clock. Once the fuse burns out while the agent still counts as working, the label says it has had no activity for 8 minutes. Without an activity signal (the Operator Assistant) it is the dashed starting track with its faint light.

### Chat Transcript (ledger)

- The Chat view (`chat/ChatView.svelte`, shared by a session's Chat tab and the Operator Assistant) is a mission log, not a chat app. Each row is a 40px time gutter plus a content column held to a 72ch reading measure. The gutter shows `HH:MM` in Berkeley Mono, `--fs-micro`, Faint Moss, tabular; a time repeats only when the minute changes or a turn opens. The working fuse sits in the gutter.
- **Turns:** the operator's message or a Shepherd steer opens a turn: a 1px Hairline across the full pane plus extra air above. Rows inside a turn sit tight.
- **Operator rows** are a prompt line, left-aligned like everything else: an `inset` band with a full 1px Hairline (2px radius, never a side stripe), an amber chevron caret, Bright Phosphor text. The composer carries the same caret.
- **Shepherd steers** are an uppercase label marker (`--fs-micro`, +0.08em) with a Cold Blue disclosure chevron (informational, not a status hue), still collapsible to the full steer text.
- **Tool runs** lead with an uppercase count; the latest call stays mono, amber while live. A failed count is subordinate red text only.
- Cards, notices and questions indent to the content column so the gutter stays a clean time rail.
- **Scroll edge:** once scrolled off the top, the thread's top 28px fade to transparent (a mask, no colour) so text never hard-clips against the chrome above. At the top of the log there is no fade.

### Live Terminal (signature)

- A full xterm.js pane on the `bg` ground, fed real PTY bytes. A single amber scanline (a 4%-opacity amber band) sweeps top to bottom over 8s (`scan`), the one piece of ambient motion in the system. It is texture, not noise: low enough opacity to never compete with the terminal text.

### Navigation / Tabs

- Uppercase 11px labels at +0.12em, Muted Sage at rest, brightening to Phosphor Ink or Signal Amber when active. The active tab is marked by amber text plus border, not by a filled tab background.

## 6. Do's and Don'ts

### Do:

- **Do** keep everything in Berkeley Mono. Build hierarchy from size, weight, case, and ink brightness (Faint Moss -> Muted Sage -> Phosphor Ink -> Bright Phosphor).
- **Do** reserve the four status colors (amber / green / red / slate) for _state_ — agent state and functional machine status (git / CI / PR / ready) alike — never for decoration. The Four-Light Rule is the most important rule in the system. Red is rationed by loudness: subordinate red (a CI-failure chip's text/border/dot, or the usage-limit gauge above `pct > 90` as bar-fill/text-only) is permitted, but the loudest red — pulsing haloed pip or oxblood wash — stays reserved for blocked agent state (see Four-Light Rule above).
- **Do** build depth with tonal layering and 1px hairlines (inset < panel-2 < panel < head). If a panel needs separation, step the value or brighten the hairline.
- **Do** keep structural panels square (0 radius), use the 2px radius for standalone buttons and controls and the 6px chip radius for status chips — and, for cohesion, a control **inside a status/action chip row** may take that same 6px chip radius — and reserve 12px for rising bottom sheets. The full pill (999px) stays forbidden.
- **Do** use tabular figures for any number that updates in place.
- **Do** keep the screen calm at rest and make the blocked (red) state the loudest thing on it. Subordinate reds — the usage-gauge fill and a CI-failure chip (text/border/dot, no halo/pulse/wash) — stay below it; a blocked pip remains the loudest red on screen. Spend attention only on what is actionable.
- **Do** pair every status color with a non-color cue (position, pulse, check glyph, or label), and keep touch targets thumb-reachable; phone steering is first-class.

### Don't:

- **Don't** make it a **generic SaaS dashboard**: no rounded-card grids, pastel gradients, hero-metric tiles, or Inter-on-white.
- **Don't** make it a **consumer chat app**: no bubbly, emoji-forward, soft-and-friendly Slack/Discord coziness.
- **Don't** make it an **enterprise admin panel**: no heavy gray chrome, Bootstrap-era toolbars, or density-without-elegance.
- **Don't** make it **crypto/gamer neon**: no glow-on-black spectacle, RGB accents, or glassmorphism. Style must never outrun signal.
- **Don't** put a drop shadow on a resting surface, or round a structural panel. Flat and square is the doctrine.
- **Don't** use a colored side-stripe (`border-left`/`border-right` > 1px) as an accent. Use a full hairline, a tonal tint, or a leading pip instead.
- **Don't** draw a vertical rule in a list to show status, selection or nesting. The pip, the cursor line and the indent carry them.
- **Don't** spend a status hue on decoration, or let visible chroma climb above ~10% of a screen at rest.
- **Don't** fill the primary button solid amber. It is an outline ghost with an inset glow.
