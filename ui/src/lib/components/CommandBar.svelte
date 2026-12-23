<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import type { Session } from "#lib/types.js";
  import type { HerdFilter } from "#lib/components/herd-partition.js";
  import { repos } from "#lib/repos.svelte.js";
  import { projectIcons } from "#lib/projectIcons.svelte.js";
  import { displayStatus } from "#lib/display-status.js";
  import { statusLabel } from "#lib/format.js";
  import { dialog } from "#lib/a11yDialog.js";
  import { lensGlyph } from "#lib/components/herd/lens-glyphs.js";
  import { DOCS_URL } from "#lib/build-info.js";
  import { DOCS_PAGES } from "#lib/docs-manifest.js";
  import type { Command } from "#lib/command-registry.js";
  import { fuzzyScore } from "#lib/fuzzy.js";
  import { isPinChord, jumpDigitIndex } from "#lib/components/herd-keynav.js";
  import { COMMAND_IDS } from "#lib/command-registry.js";
  import { commandBarPins, MAX_PINS } from "#lib/command-bar-pins.svelte.js";
  import { sortBlocked, type BlockState } from "#lib/triage.js";
  import { m } from "#lib/paraglide/messages.js";
  import { isMacPlatform } from "#lib/platform.js";
  import { tick, untrack } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import { swipeBack } from "./swipe-back";
  import type { RepoChip } from "./queue-strip";
  import { longPress } from "./longpress";
  import {
    arrangeGroups,
    pinKeep,
    rowLabel,
    stableKey,
    type PinSources,
    type Row,
  } from "./command-bar-groups";

  let {
    sessions,
    sessionsLoaded = false,
    chips,
    workingBlocked,
    backgroundBusy = {},
    blocks = {},
    commands,
    onselectsession,
    onselectrepo,
    onfilterrepo,
    onselectlens,
    onclose,
    // Demo-only seed for the scripted showcase (see #lib/demo/showcase.ts) — the
    // real ⌘K path never passes this, so `filter` seeds to "" exactly as before.
    initialFilter = undefined,
  }: {
    sessions: Session[];
    /** A session list has landed (store.sessionsLoaded): only then are pins for sessions that
     *  are gone dropped, so a pre-bootstrap empty list can't wipe them. */
    sessionsLoaded?: boolean;
    /** The page's repo chips (`repoChipRows`): a repo with one — a live session here or on another
     *  machine (#2762), in any of the chip's checkouts — is filterable. */
    chips: readonly RepoChip[];
    workingBlocked: Record<string, boolean>;
    backgroundBusy?: Record<string, boolean>;
    blocks?: Record<string, BlockState>;
    commands: Command[];
    onselectsession: (id: string) => void;
    onselectrepo: (path: string) => void;
    onfilterrepo: (path: string) => void;
    onselectlens: (lens: HerdFilter) => void;
    onclose: () => void;
    initialFilter?: string;
  } = $props();

  // Docs open externally (docs.shepherd.run) in a new tab. DOCS_URL carries a trailing
  // slash and manifest paths a leading one — strip one so the join never doubles up.
  const docUrl = (path: string) => DOCS_URL.replace(/\/$/, "") + path;
  const isMac = isMacPlatform();

  // `oid` (assigned only after groups are arranged) is the row's index within the
  // SELECTABLE-only sequence, so roving navigation skips group headers.
  type OptRow = Row & { oid: number };

  type MatchSource = "title" | "designation" | "session-repo" | "repo-name" | "repo-display";
  type FieldMatch = { source: MatchSource; rank: number; positions: number[] };

  function bestFieldMatch(
    query: string,
    fields: { source: MatchSource; text: string; penalty?: number }[],
  ): FieldMatch | null {
    let best: FieldMatch | null = null;
    for (const field of fields) {
      const result = fuzzyScore(query, field.text);
      if (result === null) continue;
      const match = {
        source: field.source,
        rank: result.score - (field.penalty ?? 0),
        positions: result.positions,
      };
      if (best === null || match.rank > best.rank) best = match;
    }
    return best;
  }

  function isPresent<T>(value: T | null): value is T {
    return value !== null;
  }

  let filter = $state(untrack(() => initialFilter) ?? "");
  let activeIdx = $state(0);
  let inputEl = $state<HTMLInputElement | null>(null);
  let listEl = $state<HTMLUListElement | null>(null);
  // True while Alt is held — reveals the digit jump-hints on the first ten rows. Alt is the
  // browser-viable substitute for the requested Cmd/Ctrl+digit (which the browser reserves for
  // tab-switch / reset-zoom). Tracked off keyboard/blur events since the DOM can't be polled
  // for modifier state; window blur resets it so a held Alt can't get stuck when the user
  // switches apps mid-hold. Only the first ten rows (oid 0–9) get a hint.
  let altHeld = $state(false);
  const HINT_LABELS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"];

  const q = $derived(filter.trim().toLowerCase());

  // The five herd lenses, "all" included (the default all-sessions view). Labels reuse the
  // `herd_seg_*` keys and glyphs come from the shared lensGlyph map, so both dimensions stay
  // single-sourced with the HerdLensStrip and can't drift.
  const LENSES: { id: HerdFilter; label: () => string }[] = [
    { id: "all", label: () => m.herd_seg_all() },
    { id: "next", label: () => m.herd_seg_next() },
    { id: "ready", label: () => m.herd_seg_ready() },
    { id: "done", label: () => m.herd_seg_done() },
    { id: "owed", label: () => m.herd_seg_owed() },
  ];

  const needsInputIds = $derived(
    new Set([
      ...sortBlocked(sessions, blocks)
        .filter((e) => !workingBlocked[e.session.id])
        .map((e) => e.session.id),
      ...sessions.filter((s) => s.autopilotPaused && !workingBlocked[s.id]).map((s) => s.id),
    ]),
  );

  const autopilotPausedLabel = $derived(m.session_autopilot_paused_label().toLocaleUpperCase());

  // Match each short visible field independently: a query can never start in a title and
  // finish in a designation/repository. Long prompt text remains substring-only and ranks
  // below every visible compact fuzzy match. A blank query gives every primary field rank 0,
  // preserving needs-input + recency as the session ordering signals.
  const sessionRows = $derived<Row[]>(
    sessions
      .map((s) => {
        const title = s.name || s.desig;
        const repoName = repos.nameFor(s.repoPath);
        const match = bestFieldMatch(q, [
          { source: "title", text: title },
          { source: "designation", text: s.desig, penalty: 100 },
          { source: "session-repo", text: repoName ?? "", penalty: 100 },
        ]);
        const promptMatch = match === null && q !== "" && s.prompt.toLowerCase().includes(q);
        if (match === null && !promptMatch) return null;
        return {
          s,
          title,
          repoName,
          match,
          promptMatch,
          rank: match?.rank ?? 500,
        };
      })
      .filter(isPresent)
      .sort(
        (a, b) =>
          b.rank - a.rank ||
          Number(needsInputIds.has(b.s.id)) - Number(needsInputIds.has(a.s.id)) ||
          b.s.updatedAt - a.s.updatedAt,
      )
      .map(({ s, title, repoName, match, promptMatch, rank }): Row => ({
        kind: "session",
        id: s.id,
        title,
        designation: s.desig,
        repoPath: s.repoPath,
        repoName,
        status: s.autopilotPaused
          ? autopilotPausedLabel
          : statusLabel(displayStatus(s, workingBlocked, backgroundBusy)),
        hl: match?.source === "title" ? match.positions : [],
        designationHl: match?.source === "designation" ? match.positions : [],
        repoHl: match?.source === "session-repo" ? match.positions : [],
        promptMatch,
        rank,
      })),
  );

  // A repo can be filtered onto the session list only if a chip covers it — a live (non-archived)
  // session on this machine or another, in that checkout or another of the same repository (the
  // page's own chips, so the two can't drift; the page filters to the covering chip's key).
  // Filtering a chip-less repo would be pruned by the page (staleFilterRepos) and strand an
  // empty herd, so the secondary action + its hint are gated on this. Keyed on
  // session.repoPath (the realpath'd form), so the repo lookup below must compare r.realPath,
  // not r.path.
  const liveRepoPaths = $derived(new Set(chips.flatMap((c) => [c.repoPath, ...c.paths])));
  const repoRows = $derived<Row[]>(
    repos.entries
      .map((r) => {
        const match = bestFieldMatch(q, [
          { source: "repo-name", text: r.name },
          { source: "repo-display", text: r.display, penalty: 100 },
        ]);
        return match === null ? null : { r, match };
      })
      .filter(isPresent)
      .sort((a, b) => b.match.rank - a.match.rank || (b.r.lastUsedAt ?? 0) - (a.r.lastUsedAt ?? 0))
      .map(({ r, match }): Row => ({
        kind: "repo",
        path: r.path,
        realPath: r.realPath,
        name: r.name,
        display: r.display,
        hl: match.source === "repo-name" ? match.positions : [],
        displayHl: match.source === "repo-display" ? match.positions : [],
        hasLiveSession: liveRepoPaths.has(r.realPath),
        rank: match.rank,
      })),
  );

  const lensRows = $derived<Row[]>(
    LENSES.map((l, i) => ({ l, i, label: l.label(), res: fuzzyScore(q, l.label()) }))
      .filter((e) => e.res !== null)
      .sort((a, b) => b.res!.score - a.res!.score || a.i - b.i)
      .map(({ l, label, res }): Row => ({
        kind: "lens",
        lens: l.id,
        label,
        icon: lensGlyph[l.id],
        hl: res!.positions, // the whole label is the primary text
        rank: res!.score,
      })),
  );

  // Commands + Docs are search-driven: with an empty query every command and doc matches, and
  // arrangeGroups shows only the PINNED ones, so they can't flood the bar on open and bury the
  // recency-ordered sessions/repos/lenses that make it a quick-switcher.
  // Labels/titles use the same compact scorer as navigation rows. Long keyword haystacks stay
  // substring-only at rank 500, so synonyms remain discoverable without outranking visible text.
  const commandRows = $derived<Row[]>(
    commands
      .map((c, order) => {
        const label = c.label();
        const result = fuzzyScore(q, label);
        const keywordMatch = result === null && (c.keywords?.() ?? "").toLowerCase().includes(q);
        if (result === null && !keywordMatch) return null;
        return { c, order, label, result, rank: result?.score ?? 500 };
      })
      .filter(isPresent)
      .sort((a, b) => b.rank - a.rank || a.order - b.order)
      .map(({ c, label, result, rank }): Row => ({
        kind: "command",
        id: c.id,
        label,
        run: c.run,
        confirmLabel: c.confirmLabel ?? null,
        confirmAria: c.confirmAria ?? null,
        shortcut: c.shortcut?.(isMac) ?? null,
        hl: result?.positions ?? [],
        rank,
      })),
  );

  const docRows = $derived<Row[]>(
    DOCS_PAGES.map((d, order) => {
      const result = fuzzyScore(q, d.title);
      const keywordMatch = result === null && d.keywords.includes(q);
      if (result === null && !keywordMatch) return null;
      return { d, order, result, rank: result?.score ?? 500 };
    })
      .filter(isPresent)
      .sort((a, b) => b.rank - a.rank || a.order - b.order)
      .map(({ d, result, rank }): Row => ({
        kind: "doc",
        title: d.title,
        url: docUrl(d.path),
        hl: result?.positions ?? [],
        rank,
      })),
  );

  // Pinned first, then (blank query) Needs you → Sessions → Repositories → Lenses, or (typed)
  // groups by their strongest row — see arrangeGroups. Global option ids are assigned only after
  // that final order, so Arrow/Enter/Alt+digit always target the rendered sequence.
  const groups = $derived.by(() => {
    let oid = 0;
    return arrangeGroups({
      q,
      pins: commandBarPins.keys,
      rows: {
        sessions: sessionRows,
        repos: repoRows,
        lenses: lensRows,
        commands: commandRows,
        docs: docRows,
      },
      needsInputIds,
      labels: {
        pinned: m.commandbar_group_pinned(),
        needsYou: (count) => m.common_needs_you({ count }),
        sessions: m.commandbar_group_sessions(),
        repos: m.commandbar_group_repos(),
        lenses: m.commandbar_group_lenses(),
        commands: m.commandbar_group_commands(),
        docs: m.commandbar_group_docs(),
      },
    }).map(({ key, label, rows }) => ({
      key,
      label,
      rows: rows.map((row): OptRow => ({ ...row, oid: oid++ })),
    }));
  });

  const pinnedKeys = $derived(new Set(commandBarPins.keys));

  const options = $derived<OptRow[]>(groups.flatMap((g) => g.rows));

  // Focus the search field on open (the a11yDialog action would otherwise land on the
  // header ✕, which precedes the input in the DOM). Mirrors RepoSelect's focus effect.
  $effect(() => {
    inputEl?.focus({ preventScroll: true });
  });

  // Keep the cursor in range if an async update (WS poll) shrinks the option list — and keep it
  // ANCHORED to an armed row. `oid` is re-assigned on every re-derive of `groups`, so a session
  // arriving/leaving while a row is armed shifts every oid: the red "Confirm decommission?" row
  // would stay armed while Enter fired whatever now sat at the stale activeIdx. Re-anchoring (or
  // disarming, when the armed row is gone from the list entirely) keeps the armed row, the cursor
  // and the next Enter on the same option. Both branches are guarded, so they converge.
  $effect(() => {
    if (activeIdx > options.length - 1) activeIdx = Math.max(0, options.length - 1);
    if (armedRow) {
      if (armedRow.oid !== activeIdx) activeIdx = armedRow.oid;
    } else if (armedId !== null) disarm();
  });

  // Split text into on/off runs at the matched positions, so matched chars can be wrapped
  // in <mark> for highlighting. The rendered text is unchanged (runs concatenate back to the
  // original), so a row's accessible name is preserved.
  function segs(text: string, hl: number[]): { t: string; on: boolean }[] {
    if (hl.length === 0) return [{ t: text, on: false }];
    const on = new Set(hl);
    const out: { t: string; on: boolean }[] = [];
    let cur = "";
    let curOn = on.has(0);
    for (let i = 0; i < text.length; i++) {
      const isOn = on.has(i);
      if (isOn === curOn) cur += text[i];
      else {
        out.push({ t: cur, on: curOn });
        cur = text[i];
        curOn = isOn;
      }
    }
    out.push({ t: cur, on: curOn });
    return out;
  }

  // ── two-step arm for destructive commands (rows carrying a `confirmLabel`) ──
  // The first activation arms the row; only a second one runs it. Three things make this hold:
  //  1. `repeat` — forwarded from every keyboard activation path. A held Enter/Alt+digit would
  //     otherwise arm and fire within ~30ms (OS repeat interval), defeating the guard entirely.
  //     Rejecting inside selectOption covers all paths (input, row Enter, row Space, Alt+digit)
  //     by construction rather than by three remembered guards at the call sites.
  //  2. ARM_DWELL_MS — a confirm arriving implausibly fast is dropped. NOT a key-repeat defense
  //     (the OS repeat delay is ~500ms, well past it): this is the double-click/double-fire guard.
  //  3. arming moves the cursor onto the armed row — rows have no hover handler, so a click never
  //     touches activeIdx, and a following Enter would otherwise fire options[activeIdx]: a
  //     DIFFERENT, unarmed command.
  const ARM_MS = 3000;
  const ARM_DWELL_MS = 300;
  let armedId = $state<string | null>(null);
  let armedAt = 0;
  let armTimer: ReturnType<typeof setTimeout> | undefined;
  // The armed row, for the sighted label swap + the live region's spoken sentence.
  const armedRow = $derived(options.find((o) => o.kind === "command" && o.id === armedId) ?? null);

  // Imperative, never an $effect: arming WRITES activeIdx, so an effect watching activeIdx to
  // disarm would re-run on the arm itself and clear it on the spot. Called from exactly the three
  // things that invalidate an arm — query change, cursor move, and the timeout.
  function disarm() {
    clearTimeout(armTimer);
    armedId = null;
  }
  $effect(() => () => clearTimeout(armTimer));

  /** Runs an activation past the arm gate. True ⇒ the activation was CONSUMED (the row armed, or a
   *  confirm landed inside the dwell) and the caller must not run the verb. False ⇒ carry on:
   *  either the row isn't destructive, or this is a legitimate confirm (and the arm is cleared). */
  function armGate(row: OptRow): boolean {
    if (row.kind !== "command" || !row.confirmLabel) return false;
    if (armedId !== row.id) {
      armedId = row.id;
      armedAt = Date.now();
      activeIdx = row.oid; // keep cursor, armed row and the next Enter on the same row
      // Pull focus back to the combobox. Arming by CLICK leaves focus on the row (a tabindex="-1"
      // div), which both breaks the aria-activedescendant pattern the bar follows — focus belongs
      // on the input, the cursor is virtual — and strands the operator: keystrokes would go to the
      // row, so neither `oninput` (disarm-on-type) nor onKey's arrows (disarm-on-move) could fire,
      // leaving Esc or the 3s timeout as the only ways out. The cursor is already pinned to the
      // armed row, so the next Enter still confirms it.
      inputEl?.focus({ preventScroll: true });
      clearTimeout(armTimer);
      armTimer = setTimeout(disarm, ARM_MS);
      return true;
    }
    if (Date.now() - armedAt < ARM_DWELL_MS) return true; // too fast to be a deliberate confirm
    disarm();
    return false;
  }

  // `secondary` (a modifier held with Enter/click) picks a row's secondary verb. Today
  // only repo rows have one — filter the session list to that repo — and only when it has
  // a live session; every other row (and a session-less repo) ignores the modifier and
  // runs its primary action.
  function selectOption(row: OptRow, secondary = false, repeat = false) {
    // A held key can neither arm nor confirm (and can't run a non-destructive verb twice either).
    if (repeat || armGate(row)) return;
    if (row.kind === "session") onselectsession(row.id);
    else if (row.kind === "repo") {
      // Filter keys on realPath (matches session.repoPath / herd repoFilter); backlog
      // keys on the raw path.
      if (secondary && row.hasLiveSession) onfilterrepo(row.realPath);
      else onselectrepo(row.path);
    } else if (row.kind === "lens") onselectlens(row.lens);
    else if (row.kind === "command") {
      // run() mutates page state (opens an overlay / jumps); the bar closes itself since
      // firing the verb doesn't flip showCommandBar the way the navigation callbacks do.
      row.run();
      onclose();
    } else {
      window.open(row.url, "_blank", "noopener,noreferrer");
      onclose();
    }
  }

  // ── pins (#3052) ──
  // Drop pins whose target is gone. Sessions/repos count as gone only once their list is known
  // to be real (a pre-bootstrap or failed fetch leaves `[]`); an unavailable-but-known command
  // stays pinned (hidden until it is offered again).
  const COMMAND_ID_SET = new Set(COMMAND_IDS);
  const DOC_URL_SET = new Set(DOCS_PAGES.map((d) => docUrl(d.path)));
  const LENS_ID_SET = new Set<string>(LENSES.map((l) => l.id));
  $effect(() => {
    const reposTrusted = repos.loaded && repos.error === null && repos.entries.length > 0;
    const src: PinSources = {
      sessionIds: sessionsLoaded ? new Set(sessions.map((s) => s.id)) : null,
      repoPaths: reposTrusted ? new Set(repos.entries.map((r) => r.path)) : null,
      commandIds: COMMAND_ID_SET,
      docUrls: DOC_URL_SET,
      lensIds: LENS_ID_SET,
    };
    untrack(() => commandBarPins.prune((key) => pinKeep(key, src)));
  });

  // Footer status after a pin/unpin, also spoken (the span is a polite live region). Clears itself.
  const STATUS_MS = 3000;
  let pinStatus = $state("");
  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => () => clearTimeout(statusTimer));

  function togglePin(row: OptRow) {
    const key = stableKey(row);
    const label = rowLabel(row);
    const result = commandBarPins.toggle(key);
    if (result === "full") pinStatus = m.commandbar_status_pin_limit({ max: MAX_PINS });
    else if (result === "pinned") pinStatus = m.commandbar_status_pinned({ label });
    else pinStatus = m.commandbar_status_unpinned({ label });
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => (pinStatus = ""), STATUS_MS);
    // The row moved (into or out of Pinned): keep the cursor on it while it is still listed.
    const idx = options.findIndex((o) => stableKey(o) === key);
    if (idx !== -1) activeIdx = idx;
    void tick().then(scrollActiveIntoView);
  }

  // Alt+P / Option+P. Always preventDefault-ed (macOS Option+P would type "π" into the search),
  // and a held key toggles once — the same repeat rule as the destructive-verb arm.
  function onPinChord(e: KeyboardEvent) {
    e.preventDefault();
    const row = options[activeIdx];
    if (row && !e.repeat) togglePin(row);
  }

  // A long-press moves its row (into or out of Pinned), so the row under the finger is re-created
  // and longPress can no longer cancel the trailing tap on it — which may then land on whichever
  // row now sits there. No timer can know when the finger lifts, and the original node is detached
  // so its touchend never reaches a document listener. So the guard lives for the rest of THIS
  // gesture: the next row click is swallowed until a new touch begins (every fresh tap starts with
  // a touchstart, which clears it in the window capture handler below).
  let swallowTap = false;

  const altLabel = isMac ? "⌥" : "Alt+";
  const activePinned = $derived.by(() => {
    const row = options[activeIdx];
    return row !== undefined && pinnedKeys.has(stableKey(row));
  });

  function scrollActiveIntoView() {
    const el = listEl?.querySelector(`#cb-opt-${activeIdx}`) as HTMLElement | null;
    el?.scrollIntoView({ block: "nearest" });
  }

  function onKey(e: KeyboardEvent) {
    if (options.length === 0) return;
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        disarm(); // moving off the armed row abandons the arm
        activeIdx = Math.min(activeIdx + 1, options.length - 1);
        scrollActiveIntoView();
        break;
      case "ArrowUp":
        e.preventDefault();
        disarm();
        activeIdx = Math.max(activeIdx - 1, 0);
        scrollActiveIntoView();
        break;
      case "Enter": {
        e.preventDefault();
        const row = options[activeIdx];
        // Shift / Cmd / Ctrl + Enter fires the row's secondary action (repo → filter).
        if (row) selectOption(row, e.shiftKey || e.metaKey || e.ctrlKey, e.repeat);
        break;
      }
      // Escape is handled by use:dialog (focus-trap + onclose).
    }
  }

  // Reveal/hide the digit hints as Alt is pressed/released, AND run the Alt+digit jump — both
  // at window scope so reveal and action cover the same focus states: the jump fires no matter
  // which element inside the focus-trapped dialog holds focus (search field, a row, or the ✕
  // button), matching the window-scoped hint reveal. The combo is always preventDefault-ed
  // (suppressing the macOS Option-glyph) even with no row to jump to; activation is
  // Enter-equivalent only when options[jump] exists. Safe globally while the bar is open:
  // +page's own Alt+1-9 session-switch bails on anyOverlayOpen() (which includes the command
  // bar), so there is no double action. keydown/keyup both carry the live modifier via
  // getModifierState; window blur resets it so a held Alt can't stick when focus leaves the tab.
  // The `altHeld` refresh and the preventDefault stay UNCONDITIONAL on an auto-repeat: bailing
  // early would let a held Alt+1 type the macOS Option-glyph (¡) into the search field. Only the
  // activation is repeat-guarded (inside selectOption).
  function onWindowKeydown(e: KeyboardEvent) {
    altHeld = e.getModifierState("Alt");
    if (isPinChord(e)) return onPinChord(e);
    const jump = jumpDigitIndex(e);
    if (jump !== null) {
      e.preventDefault();
      const row = options[jump];
      if (row) selectOption(row, false, e.repeat);
    }
  }
  function onWindowKeyup(e: KeyboardEvent) {
    altHeld = e.getModifierState("Alt");
  }

  // Phone (the full-screen layout below): a rightward swipe closes the bar, like Backlog's
  // swipe-back. Touches from the input stay native (see swipeBack).
  const phone = new MediaQuery("(max-width: 768px)");
  // Touch-first: no key legend, a long-press on a row toggles its pin instead.
  const coarse = new MediaQuery("(pointer: coarse)");
  let cardX = $state(0); // rubber-banded display offset (px, ≥ 0)
  const cardSwipe = swipeBack({ onback: () => onclose(), onoffset: (px) => (cardX = px) });
</script>

<svelte:window
  onkeydown={onWindowKeydown}
  onkeyup={onWindowKeyup}
  onblur={() => (altHeld = false)}
  ontouchstartcapture={() => (swallowTap = false)}
/>

<!-- Primary text with fuzzy-matched chars wrapped in <mark> for highlighting. Shared by the
     fuzzy-matched navigation rows (session / repo / lens); the split runs concatenate back to
     the original, so the accessible name is preserved. -->
{#snippet primary(text: string, hl: number[])}{#each segs(text, hl) as seg, i (i)}{#if seg.on}<mark
        class="cb-hl"
      >
        {seg.t}
      </mark>{:else}{seg.t}{/if}{/each}{/snippet}

<div
  class="overlay"
  role="presentation"
  onclick={(e) => {
    if (e.target === e.currentTarget) onclose();
  }}
>
  <div
    class={["card", { swiping: cardX > 0 }]}
    style:transform={cardX > 0 ? `translateX(${cardX}px)` : undefined}
    role="dialog"
    aria-modal="true"
    aria-label={m.commandbar_title()}
    {@attach fromAction(dialog, () => ({ onclose }))}
    {@attach phone.current ? cardSwipe : undefined}
  >
    <div class="chead">
      <span class="micro">{m.commandbar_title()}</span>
      <button type="button" class="x" onclick={onclose} aria-label={m.common_close()}>✕</button>
    </div>

    <input
      bind:this={inputEl}
      bind:value={filter}
      class="cb-input"
      placeholder={m.commandbar_placeholder()}
      aria-label={m.commandbar_placeholder()}
      type="text"
      autocomplete="off"
      spellcheck="false"
      role="combobox"
      aria-expanded="true"
      aria-controls="cb-listbox"
      aria-autocomplete="list"
      aria-activedescendant={options.length ? `cb-opt-${activeIdx}` : undefined}
      oninput={() => {
        disarm(); // a changed query re-ranks the list — the armed row may not even survive it
        activeIdx = 0;
      }}
      onkeydown={onKey}
    />

    <ul
      class="cb-list"
      id="cb-listbox"
      role="listbox"
      aria-label={m.commandbar_title()}
      bind:this={listEl}
    >
      {#each groups as g (g.key)}
        <li class="cb-group" role="presentation">{g.label}</li>
        {#each g.rows as row (stableKey(row))}
          <li
            id={`cb-opt-${row.oid}`}
            class={[
              "cb-row",
              {
                "kbd-active": row.oid === activeIdx,
                armed: row.kind === "command" && row.id === armedId,
              },
            ]}
            role="option"
            aria-selected={row.oid === activeIdx}
            aria-keyshortcuts={row.oid < 10 ? `Alt+${HINT_LABELS[row.oid]}` : undefined}
            tabindex="-1"
            onclick={(e) => {
              if (swallowTap) {
                swallowTap = false; // the tap that ends a pinning long-press
                return;
              }
              selectOption(row, e.shiftKey || e.metaKey || e.ctrlKey);
            }}
            oncontextmenu={(e) => {
              // Android fires a native contextmenu on a long-press; the long-press pins instead.
              if (coarse.current) e.preventDefault();
            }}
            {@attach fromAction(longPress, () => ({
              onTrigger: () => {
                swallowTap = true;
                togglePin(row);
                return true; // suppress the trailing tap so the row doesn't also open
              },
            }))}
            onkeydown={(e) => {
              // Clicking a tabindex="-1" row focuses it, so keys can land HERE rather than on the
              // input's onKey. armGate now pulls focus back on arm, so the armed row's next key
              // goes to the input — but a row can hold focus from any other click, and Space only
              // ever activates here. The repeat forwarding therefore stays on both keys: it's the
              // guard that makes a held key unable to arm or confirm from whichever path it takes.
              if (e.key === "Enter")
                selectOption(row, e.shiftKey || e.metaKey || e.ctrlKey, e.repeat);
              else if (e.key === " ") selectOption(row, false, e.repeat);
            }}
          >
            {#if row.kind === "session"}
              <span class="cb-ic" aria-hidden="true">
                {projectIcons.iconFor(row.repoPath) ?? "▣"}
              </span>
              <b class="cb-primary">{@render primary(row.title, row.hl)}</b>
              <span class="cb-sub">
                {#if row.designationHl.length > 0}{@render primary(
                    row.designation,
                    row.designationHl,
                  )} ·
                {/if}{#if row.repoName}{@render primary(row.repoName, row.repoHl)} ·
                {/if}{row.status}{#if row.promptMatch && row.hl.length === 0}
                  · {m.commandbar_prompt_match()}{/if}
              </span>
            {:else if row.kind === "repo"}
              <span class="cb-ic" aria-hidden="true">{projectIcons.iconFor(row.path) ?? "▣"}</span>
              <b class="cb-primary">{@render primary(row.name, row.hl)}</b>
              <span class="cb-sub">
                {@render primary(row.display, row.displayHl)} · {m.commandbar_repo_affordance()}
              </span>
              {#if row.hasLiveSession}
                <!-- Secondary-action hint. Separate non-shrinking element so a long
                     display path truncates .cb-sub, never this discoverability cue. -->
                <span class="cb-hint">{m.commandbar_repo_filter_affordance()}</span>
              {/if}
            {:else if row.kind === "lens"}
              <span class="cb-ic" aria-hidden="true">{row.icon}</span>
              <b class="cb-primary">{@render primary(row.label, row.hl)}</b>
            {:else if row.kind === "command"}
              <span class="cb-ic" aria-hidden="true">{row.id === armedId ? "✕" : "⌘"}</span>
              {#if row.id === armedId && row.confirmLabel}
                <!-- Armed: the confirm string replaces the label. Rendered plain — the fuzzy
                     positions index the LABEL, so highlighting them here would mark the wrong
                     characters. The announcement rides the live region below, not this swap. -->
                <b class="cb-primary">{row.confirmLabel()}</b>
              {:else}
                <b class="cb-primary">{@render primary(row.label, row.hl)}</b>
              {/if}
              {#if row.shortcut}
                <!-- Decorative: the chord itself is announced on the top-bar Assist toggle. -->
                <span class="cb-hint" aria-hidden="true">{row.shortcut}</span>
              {/if}
            {:else}
              <span class="cb-ic" aria-hidden="true">📄</span>
              <b class="cb-primary">{@render primary(row.title, row.hl)}</b>
              <span class="cb-sub">{m.commandbar_docs_affordance()}</span>
            {/if}
            {#if pinnedKeys.has(stableKey(row))}
              <!-- Pin glyph is decorative; the pinned state joins the row's accessible name via
                   the visually-hidden text. -->
              <span class="cb-pin" aria-hidden="true">
                <svg
                  viewBox="0 0 24 24"
                  width="1em"
                  height="1em"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                >
                  <path d="M12 17v5" /><path
                    d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"
                  />
                </svg>
              </span>
              <span class="sr-only">{m.commandbar_pinned_sr()}</span>
            {/if}
            <!-- Digit jump-hint, first ten rows only, revealed while Alt is held. Decorative
                 (aria-hidden) — the shortcut is exposed to AT via the row's aria-keyshortcuts. -->
            {#if row.oid < 10 && altHeld}
              <kbd class="cb-kbd" aria-hidden="true">{HINT_LABELS[row.oid]}</kbd>
            {/if}
          </li>
        {/each}
      {/each}
    </ul>

    <!-- Key legend (fine pointers) or the long-press hint (touch), plus the pin/unpin status on
         the right — that span is the polite live region announcing it. -->
    <div class="cb-foot">
      {#if coarse.current}
        <span class="cb-foot-keys">{m.commandbar_foot_longpress_hint()}</span>
      {:else}
        <span class="cb-foot-keys">
          <span><kbd>↑↓</kbd> {m.commandbar_foot_move()}</span>
          <span><kbd>↵</kbd> {m.commandbar_foot_open()}</span>
          <span><kbd>{altLabel}1–9</kbd> {m.commandbar_foot_jump()}</span>
          <span>
            <kbd>{altLabel}P</kbd>
            {activePinned ? m.commandbar_foot_unpin() : m.commandbar_foot_pin()}
          </span>
          <span><kbd>esc</kbd> {m.commandbar_foot_close()}</span>
        </span>
      {/if}
      <span class="cb-status" role="status" aria-live="polite">{pinStatus}</span>
    </div>

    <!-- Live region so screen readers hear an empty result set; .filled gives it a
         footprint only when shown (mirrors RepoSelect's .rs-empty). -->
    <div class={["cb-empty", { filled: options.length === 0 }]} role="status" aria-live="polite">
      {options.length === 0 ? m.commandbar_no_matches() : ""}
    </div>

    <!-- Armed-state announcement. Its own VISUALLY-HIDDEN region, deliberately: rows are
         aria-activedescendant options that never take focus, so mutating the active row's text is
         not reliably announced — while routing it through the visible .cb-empty above would
         duplicate copy already on the row and shift the list. The spoken sentence names the target
         (the short visible confirm label drops it). Same sr-only + polite-status pattern as
         TaskIdButton / RepoSwitcher (there is no .sr-only util in app.css). -->
    <span class="sr-only" role="status" aria-live="polite">
      {armedRow?.kind === "command" ? (armedRow.confirmAria?.() ?? "") : ""}
    </span>
  </div>
</div>

<style>
  /* Component-scoped backdrop; the global `.overlay` (app.css) layers the canonical
     blur on top of this dim, satisfying the modal blur+dim rule. */
  .overlay {
    position: fixed;
    inset: 0;
    background: var(--color-scrim);
    display: flex;
    align-items: flex-start;
    justify-content: center;
    z-index: 20;
    padding: 10vh 16px 16px;
  }
  .card {
    width: min(560px, 94vw);
    max-height: 70vh;
    border: 1px solid var(--color-line-bright);
    background: var(--color-panel);
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    overflow: hidden;
  }
  .chead {
    display: flex;
    align-items: center;
  }
  .micro {
    font-size: var(--fs-meta);
    letter-spacing: 0.18em;
    text-transform: uppercase;
    color: var(--color-muted);
  }
  .x {
    margin-left: auto;
    background: transparent;
    border: 0;
    color: var(--color-muted);
    cursor: pointer;
    font: inherit;
  }

  /* Search well — bare input on the inset surface. --fs-lg (16px) meets the body-text
     a11y floor (--fs-base is 13px) and avoids iOS focus-zoom. */
  .cb-input {
    background: var(--color-inset);
    border: 1px solid var(--color-line);
    color: var(--color-ink-bright);
    font: inherit;
    font-size: var(--fs-lg);
    padding: 10px 12px;
    border-radius: 2px;
    flex-shrink: 0;
  }
  .cb-input:focus {
    outline: none;
    border-color: var(--color-line-bright);
  }

  .cb-list {
    list-style: none;
    margin: 0;
    padding: 0;
    overflow-y: auto;
    overflow-x: hidden;
  }

  /* Group header — presentational, never a roving target. */
  .cb-group {
    padding: 8px 10px 4px;
    font-size: var(--fs-meta);
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--color-muted);
    border-bottom: 1px solid var(--color-line);
  }

  .cb-row {
    position: relative; /* anchors the row's visually-hidden "pinned" text */
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 44px;
    padding: 8px 10px;
    cursor: pointer;
    border-bottom: 1px solid var(--color-line);
    color: var(--color-ink-bright);
    overflow: hidden;
    -webkit-touch-callout: none; /* the long-press pins; no iOS link/selection callout */
  }
  .cb-row:last-child {
    border-bottom: 0;
  }
  .cb-row:hover {
    background: var(--color-hover);
  }
  /* Virtual keyboard cursor — same amber inset ring RepoSelect + EmojiPicker use. */
  .cb-row.kbd-active {
    background: var(--color-sel);
    outline: 1.5px solid var(--color-amber);
    outline-offset: -1.5px;
  }
  /* Armed destructive row — the same red arm treatment Viewport's .decom.armed uses. Declares the
     WHOLE ring, not just its color: the outline otherwise comes from .kbd-active, and the arm must
     stay legible even in the transient frame where a live list re-derive has moved the cursor off
     this row (the effect above re-anchors it, but the affordance can't depend on that). */
  .cb-row.armed {
    color: var(--color-red);
    outline: 1.5px solid var(--color-red);
    outline-offset: -1.5px;
    background: color-mix(in srgb, var(--color-red) 12%, transparent);
  }

  .cb-ic {
    flex-shrink: 0;
    font-size: var(--fs-lg);
    line-height: 1;
  }
  /* Primary text at --fs-lg (16px) to meet the body-text floor. */
  .cb-primary {
    font-weight: 600;
    font-size: var(--fs-lg);
    flex-shrink: 0;
    max-width: 55%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* Matched-character highlight. Reset the UA <mark> yellow fill; emphasize with the amber
     accent (the same attention hue as the keyboard cursor) — token-only per the design system. */
  .cb-hl {
    background: transparent;
    color: var(--color-amber);
    font-weight: 700;
  }
  /* Secondary detail — meta size is a precedented exception for dim sub-text. */
  .cb-sub {
    color: var(--color-muted);
    font-size: var(--fs-meta);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }

  /* Secondary-action cue, pinned to the row's right edge and never clipped —
     margin-left:auto pushes it right, flex-shrink:0 protects it when .cb-sub truncates. */
  .cb-hint {
    flex-shrink: 0;
    margin-left: auto;
    color: var(--color-muted);
    font-size: var(--fs-meta);
    white-space: nowrap;
  }

  /* Digit jump-hint badge — pinned to the row's trailing edge, after the .cb-hint cue when
     both are present. --fs-meta is below the 16px body floor, the same precedented exception as
     .cb-sub: this is a keyboard-shortcut affordance (and aria-hidden), not body copy. Uses the
     :last-child margin-left:auto so a row with BOTH a .cb-hint and a badge doesn't split the
     free space across two auto margins. Token-only per the design system. */
  .cb-kbd {
    flex-shrink: 0;
    font: inherit;
    font-size: var(--fs-meta);
    line-height: 1;
    color: var(--color-muted);
    background: var(--color-inset);
    border: 1px solid var(--color-line);
    border-radius: 2px;
    padding: 3px 7px;
    min-width: 1.5em;
    text-align: center;
  }
  /* Only push off free space when the badge is the first trailing element — i.e. no .cb-hint
     already claimed the auto-margin (session / lens / doc rows). On a repo row the .cb-hint
     owns margin-left:auto and the badge just follows it flush. */
  .cb-kbd:not(.cb-hint + .cb-kbd) {
    margin-left: auto;
  }

  /* Pin glyph — trailing edge, amber like the cursor accent. Owns the auto-margin unless a
     .cb-hint already did; a following digit badge then sits flush. */
  .cb-pin {
    flex-shrink: 0;
    display: inline-flex;
    margin-left: auto;
    color: var(--color-amber);
    font-size: var(--fs-base);
  }
  .cb-hint + .cb-pin,
  .cb-pin + .sr-only + .cb-kbd {
    margin-left: 0;
  }

  /* Key legend + status. Meta size, the same precedented exception as .cb-sub (affordance copy). */
  .cb-foot {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px 12px;
    flex-shrink: 0;
    padding-top: 8px;
    border-top: 1px solid var(--color-line);
    color: var(--color-muted);
    font-size: var(--fs-meta);
  }
  .cb-foot-keys {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 12px;
  }
  .cb-foot kbd {
    font: inherit;
    font-family: var(--font-mono);
    color: var(--color-ink);
  }
  .cb-status {
    margin-left: auto;
    color: var(--color-amber);
  }

  /* visually-hidden live region (no .sr-only util in app.css) */
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }

  .cb-empty {
    color: var(--color-muted);
    font-size: var(--fs-base);
    font-style: italic;
    text-align: center;
  }
  .cb-empty.filled {
    padding: 14px 10px;
  }

  @media (max-width: 768px) {
    .overlay {
      align-items: stretch;
      justify-content: stretch;
      padding: 0;
    }
    .card {
      width: 100%;
      max-height: none;
      height: 100dvh;
      /* clear the status bar / Dynamic Island in a standalone PWA (#3795) */
      padding-top: calc(12px + env(safe-area-inset-top));
      /* clear the home indicator / landscape notch in a standalone PWA (#3798) */
      padding-right: calc(12px + env(safe-area-inset-right));
      padding-bottom: calc(12px + env(safe-area-inset-bottom));
      padding-left: calc(12px + env(safe-area-inset-left));
      border: 0;
      transition: transform 0.18s ease-out;
    }
    /* Mid swipe-back: follows the finger 1:1, edge shadow over the uncovered herd. */
    .card.swiping {
      transition: none;
      box-shadow: var(--shadow-popover);
    }
  }
</style>
