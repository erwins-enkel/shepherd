<script lang="ts" module>
  import { SvelteMap, SvelteSet } from "svelte/reactivity";

  // Each session's unsent composer text, for the page's lifetime: switching session remounts the
  // Chat, and the operator's half-written message must be there when they come back.
  const drafts = new SvelteMap<string, string>();
  // Sessions whose send failed after its Chat may have unmounted: the next one on screen says so.
  const failedSends = new SvelteSet<string>();
  const terminalDrafts = new SvelteSet<string>();

  /** Drop every kept draft (a test's fresh start). */
  export function forgetChatDrafts() {
    drafts.clear();
    failedSends.clear();
    terminalDrafts.clear();
  }
</script>

<script lang="ts">
  import { onMount, tick, untrack, type Snippet } from "svelte";
  import { desigIndex } from "#lib/desigLinks.js";
  import type {
    BlockReason,
    Session,
    PendingAsk,
    RawAnswer,
    SessionActivity,
    SessionMessages,
    SessionStatus,
    SlashCommand,
    FileTarget,
  } from "#lib/types.js";
  import { fuseState } from "#lib/fuse.js";
  import { formatAgo } from "#lib/format.js";
  import { m } from "#lib/paraglide/messages.js";
  import { answerAsk, ApiError, getCommands, getSessionMessages, uploadFile } from "#lib/api.js";
  import {
    askOutcomeText,
    classifyAskFailure,
    newAskRequestId,
    type AskOutcome,
  } from "#lib/ask-answer-outcome.js";
  import {
    applyCommandPick,
    applyMentionPick,
    commandInvocationName,
    commandProviders,
    filterCommands,
    matchChatTrigger,
  } from "#lib/slash.js";
  import { handleImagePaste } from "#lib/clipboard.js";
  import { copyOnSelect } from "#lib/copy-on-select.js";
  import { pollWhileVisible } from "#lib/visibility.js";
  import {
    assistantChatMessage,
    chatEntries,
    settle,
    yesNoQuestions,
    type PendingSend,
  } from "#lib/assistant-chat.js";
  import { blockCard, chatTimeline, ledger, waitingSlots } from "#lib/chat-timeline.js";
  import { steers } from "#lib/steers.svelte.js";
  import ChatConfirmation from "./ChatConfirmation.svelte";
  import ChatReplyStatus from "./ChatReplyStatus.svelte";
  import MarkdownBody from "../MarkdownBody.svelte";
  import AttachmentChips, { type Attachment } from "../assistant-chat/AttachmentChips.svelte";
  import AttachButton from "../assistant-chat/AttachButton.svelte";
  import BlockAnswer from "./BlockAnswer.svelte";
  import ChatCommandMenu from "./ChatCommandMenu.svelte";
  import ToolRun from "./ToolRun.svelte";
  import CompactionRow from "./CompactionRow.svelte";
  import NoteRow from "./NoteRow.svelte";
  import QuickReplies from "./QuickReplies.svelte";
  import ActivityFuse from "../ActivityFuse.svelte";
  import ArtifactAccess from "../ArtifactAccess.svelte";
  import { invokesDesign } from "#lib/artifact-access.js";

  // A session's conversation view, shared by the Operator Assistant and every session's Chat tab:
  // the transcript as a chat (with its tool calls, `tools`), and a composer. Prompt text goes
  // through `onsend` (the terminal socket); a blocked menu or (y/n) prompt is answered with raw
  // keys (`onkeys`). Structured questions use answerAsk so the server can type and verify them.
  let {
    sessionId,
    status,
    variant = "assistant",
    block = null,
    tools = false,
    active = true,
    herd = [],
    onnavigate,
    ask = null,
    notices,
    mobile = false,
    touch = false,
    prefill = null,
    onprefilled,
    consumeAutoFocus,
    repoPath,
    host,
    agentProvider = "claude",
    onsend,
    lastingAvailable = false,
    onkeys,
    oninterrupt,
    onterminal,
    composerLead,
    resolveLocalPath,
    onopenfile,
    activity,
    nowMs,
    artifactToolIds,
  }: {
    sessionId: string;
    status: SessionStatus;
    /** Whose conversation: the copy names the assistant or the session's agent. */
    variant?: "assistant" | "session";
    /** The session's block reason: a menu or (y/n) prompt gets answer buttons. */
    block?: BlockReason | null;
    /** Show the transcript's tool calls between the messages. */
    tools?: boolean;
    /** Poll the transcript only while the view is on screen. */
    active?: boolean;
    herd?: readonly Pick<Session, "id" | "desig">[];
    onnavigate?: (id: string) => void;
    ask?: PendingAsk | null;
    /** Extra cards under the conversation (the assistant's Action Requests). */
    notices?: Snippet;
    mobile?: boolean;
    touch?: boolean;
    /** An "Ask the assistant" prefill: put into the composer (not sent) for the operator to review. */
    prefill?: { text: string; tick: number } | null;
    onprefilled?: (tick: number) => void;
    /** One-shot: whether the composer may take the keyboard when it mounts. */
    consumeAutoFocus?: () => boolean;
    /** The repo whose commands the composer's menu offers; without one there is no menu. */
    repoPath?: string;
    /** The connected machine whose commands the menu offers — a mirrored session's repo path is
     *  that machine's. */
    host?: string;
    /** Whose commands the menu offers and how a pick is written. */
    agentProvider?: "claude" | "codex";
    /** Submit a message at the agent's prompt; false (now or once settled) when it could not be
     *  sent. */
    onsend: (text: string, opts?: { lasting?: boolean }) => boolean | Promise<boolean>;
    /** Offer the composer's "lasting" toggle (#4590): the steer is kept and re-injected after a
     *  compaction. Session variant only (Claude sessions). */
    lastingAvailable?: boolean;
    /** Type raw keys into the terminal (a blocked prompt's answer); false when not sent. */
    onkeys?: (seq: string) => boolean;
    /** Interrupt the agent's turn (Escape). */
    oninterrupt: () => void;
    /** Show the terminal: the agent waits on something only the terminal can answer. */
    onterminal: () => void;
    /** A control at the composer field's leading edge (the phone's steer toggle). */
    composerLead?: Snippet;
    /** Map a host-path link in a message to the Files tab (#3997); see MarkdownBody. */
    resolveLocalPath?: (path: string) => Promise<FileTarget | null>;
    /** Open a resolved host-path link in the Files tab. */
    onopenfile?: (target: FileTarget) => void;
    /** The session's live activity signal and a ticking clock: they drive the working line's
     *  fuse. Without both the fuse is a neutral, static track. */
    activity?: SessionActivity;
    nowMs?: number;
    /** Tool calls the artifact row came from (#3877): they carry the "in the bar" chip. */
    artifactToolIds?: ReadonlySet<string>;
  } = $props();

  /** The newest messages kept in view; older ones stay in the Terminal's scrollback. */
  const LIMIT = 50;
  const POLL_WORKING_MS = 2000;
  const POLL_RESTING_MS = 8000;

  let data = $state<SessionMessages | null>(null);
  let pending = $state<PendingSend[]>([]);
  let draft = $state(untrack(() => drafts.get(sessionId) ?? ""));
  let sending = $state(false);
  let sendFailed = $state(false);
  // The composer's lasting toggle (#4590): on for the next send only, off once one goes out.
  let lasting = $state(false);
  $effect(() => {
    if (draft) drafts.set(sessionId, draft);
    else drafts.delete(sessionId);
  });
  // A failed send's words come back through the map, so whichever Chat shows the session (this
  // one, or a remount after a switch) gets them and the failure notice.
  $effect(() => {
    const kept = drafts.get(sessionId);
    if (kept && !untrack(() => draft)) draft = kept;
    if (failedSends.has(sessionId)) {
      failedSends.delete(sessionId);
      sendFailed = true;
    }
  });
  let thread: HTMLDivElement | undefined = $state();
  let input: HTMLTextAreaElement | undefined = $state();

  // A finished selection in the thread lands on the clipboard on release, as in the terminal. The
  // composer sits outside the thread, so a draft's selection never copies.
  $effect(() => {
    const el = thread;
    if (!el) return;
    return copyOnSelect(el, () => {
      const sel = getSelection();
      if (!sel || sel.isCollapsed || !el.contains(sel.anchorNode) || !el.contains(sel.focusNode))
        return "";
      const text = sel.toString();
      return text.trim() ? text : "";
    });
  });

  // Images for the next message: each uploads into the assistant's dir at once; Send lists the
  // stored paths after the text (assistantChatMessage) so the assistant can Read them.
  let attachments = $state<Attachment[]>([]);
  let nextAttachmentId = 0;
  let dragging = $state(false);

  const herdDesigs = $derived(desigIndex(herd));
  const working = $derived(status === "running");
  // The working line's fuse (fuse.ts): refilled by every activity, empty at the 8-min stall.
  const fuse = $derived(fuseState(nowMs == null ? undefined : activity, nowMs ?? 0));
  // A burnt-out fuse while still "working": say how long it has been quiet instead.
  const workingLabel = $derived(
    fuse.tone === "empty" ? m.assistant_chat_working_silent() : m.assistant_chat_working(),
  );
  // While the fuse burns, the line shows the latest tool call, how long ago the agent last did
  // anything, and its tool calls per minute, ticking with the clock. Only `workingLabel` is
  // announced: the role="status" line must not read out a clock every second.
  const workingReadout = $derived.by(() => {
    const tool = activity?.summary;
    if (fuse.tone === "empty" || !tool || nowMs == null || !activity?.lastActivityTs) return null;
    const ago = formatAgo(nowMs - activity.lastActivityTs);
    // The error is the newest tool call of any kind, but `summary` skips bookkeeping tools
    // (TodoWrite, Task*): naming it on a failure could blame a call that passed.
    const head =
      fuse.tone === "error"
        ? m.assistant_chat_working_failed({ ago })
        : m.assistant_chat_working_tool({ tool, ago });
    return fuse.recent > 0
      ? `${head} · ${m.assistant_chat_working_rate({ rate: fuse.recent })}`
      : head;
  });
  const blocked = $derived(status === "blocked");
  let answer = $state<{
    sessionId: string;
    toolUseId: string;
    result: "sending" | AskOutcome;
    ref: string;
  } | null>(null);
  // Clearing a question is normal while its request verifies. Keep that result, but discard it
  // when another question or session takes over; late requests must not overwrite the new one.
  $effect(() => {
    const id = sessionId;
    const toolUseId = ask?.toolUseId;
    untrack(() => {
      if (answer && (answer.sessionId !== id || (toolUseId && answer.toolUseId !== toolUseId)))
        answer = null;
    });
  });
  const codexAssistant = $derived(variant === "assistant" && agentProvider === "codex");
  const rechecking = $derived(
    codexAssistant && !!ask && !!block?.recheckAsks?.some((q) => q.toolUseId === ask.toolUseId),
  );
  const composerLocked = $derived(
    sending || (!!ask && !rechecking) || answer?.result === "sending",
  );
  const terminalDraft = $derived(codexAssistant && terminalDrafts.has(sessionId));
  const uploadingAny = $derived(attachments.some((a) => a.path === null && !a.failed));
  const failedAny = $derived(attachments.some((a) => a.failed));
  const canSend = $derived(
    (!!draft.trim() || attachments.length > 0) &&
      !uploadingAny &&
      !failedAny &&
      !composerLocked &&
      !terminalDraft,
  );
  // Enter during an upload: the draft to send once uploads finish. A different draft by then means
  // the operator kept writing, and a failed upload is caught by submit()'s canSend.
  let queuedDraft = $state<string | null>(null);
  $effect(() => {
    if (queuedDraft === null || uploadingAny) return;
    const queued = queuedDraft;
    untrack(() => {
      queuedDraft = null;
      if (draft === queued) submit();
    });
  });
  const answerText = $derived(
    !answer
      ? null
      : answer.result === "sending"
        ? m.ask_result_sending()
        : askOutcomeText(answer.result, answer.ref),
  );
  const answerWarning = $derived(!!answer && !["sending", "verified"].includes(answer.result));

  async function submitAnswer(answers: RawAnswer[]) {
    if (
      !ask ||
      (answer?.sessionId === sessionId &&
        answer.toolUseId === ask.toolUseId &&
        !(codexAssistant && answer.result === "stale"))
    )
      return;
    answer = { sessionId, toolUseId: ask.toolUseId, result: "sending", ref: newAskRequestId() };
    const request = answer;
    try {
      const result = await answerAsk(request.sessionId, request.toolUseId, answers, request.ref);
      if (answer === request) request.result = result;
    } catch (e) {
      if (answer === request) {
        request.result = classifyAskFailure(e);
        if (codexAssistant && request.result === "stale" && ask?.toolUseId === request.toolUseId)
          return false;
      }
    }
  }

  const entries = $derived(chatEntries(data?.messages ?? []));
  // Settled sends stay settled: the window drops old rows, and their echoes must not come back.
  $effect(() => {
    const next = settle(pending, entries);
    if (next !== pending) pending = next;
  });
  const waiting = $derived(pending.filter((p) => p.echoTs === undefined));
  const rows = $derived(
    chatTimeline(entries, tools ? (data?.tools ?? []) : [], data?.answeredQuestions),
  );
  const marks = $derived(ledger(rows));
  // An unlogged send sits above what the agent wrote after it, even when its echo never matches.
  const slots = $derived(waitingSlots(rows, waiting));
  const lastRow = $derived(rows.at(-1));
  const latest = $derived(
    rows
      .filter(
        (row) =>
          row.kind === "assistant" || row.kind === "user" || row.kind === "answered-question",
      )
      .at(-1),
  );
  // The block card this prompt gets; an `ask` has its own form.
  const card = $derived(blocked && !ask ? blockCard(block) : null);
  const COPY = {
    assistant: {
      log: m.assistant_chat_log,
      empty: m.assistant_chat_empty,
      blocked: m.assistant_chat_blocked,
      input: m.assistant_chat_input_label,
      placeholder: m.assistant_chat_placeholder,
      sendFailed: m.assistant_chat_send_failed,
    },
    session: {
      log: m.session_chat_log,
      empty: m.session_chat_empty,
      blocked: m.session_chat_blocked,
      input: m.session_chat_input_label,
      placeholder: m.session_chat_placeholder,
      sendFailed: m.session_chat_send_failed,
    },
  };
  const copy = $derived(COPY[variant]);
  // A session's message that is one of the operator's saved steers names its chip.
  const steerByText = $derived(
    variant === "session"
      ? new Map(steers.list.filter((s) => s.inSteerBar).map((s) => [s.text.trim(), s]))
      : null,
  );
  function chipOf(text: string): string | null {
    const s = steerByText?.get(text.trim());
    return s ? [s.emoji, s.label].filter(Boolean).join(" ") : null;
  }
  // Key the local choices to the exact question, including session and streamed text changes.
  const questionKey = $derived(
    latest?.kind === "assistant" ? JSON.stringify([sessionId, latest.key, latest.text]) : "",
  );
  const questions = $derived(yesNoQuestions(latest?.kind === "assistant" ? latest.text : ""));
  let choices = $state<{ key: string; answers: Record<number, string> }>({ key: "", answers: {} });
  let answeredKey = $state("");
  const answers = $derived(choices.key === questionKey ? choices.answers : {});
  // A structured question (#3222) is answered through its own form, never these text replies.
  const showReplies = $derived(
    !working &&
      !blocked &&
      !composerLocked &&
      !terminalDraft &&
      !ask &&
      waiting.length === 0 &&
      questionKey !== answeredKey &&
      questions.length > 0,
  );

  $effect(() => {
    const key = questionKey;
    if (untrack(() => choices.key) !== key) choices = { key, answers: {} };
  });

  function quickReply(index: number, value: string) {
    if (!showReplies) return;
    if (questions.length === 1) {
      if (send(value)) answeredKey = questionKey;
    } else {
      choices = { key: questionKey, answers: { ...answers, [index]: value } };
    }
  }

  function sendAnswers() {
    if (!showReplies || !questions.every((_, i) => answers[i])) return;
    const text = questions.map((q, i) => `${q.number}. ${answers[i]}`).join("\n");
    if (send(text)) answeredKey = questionKey;
  }

  // Poll faster while the agent works; a status change re-runs this and loads at once.
  // Every load is numbered when it starts (#3877): a response applies only while its effect is
  // still alive and nothing newer applied, and `appliedSeq` tells a waiting reveal that a load
  // started after its request has landed — whichever effect ran it.
  let stick = true;
  let loadedFor = "";
  let loadSeq = 0;
  let appliedSeq = 0;
  let loadNow: (() => Promise<void>) | null = null;
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- wake-up callbacks, never rendered
  const loadWaiters = new Set<() => void>();
  $effect(() => {
    const id = sessionId;
    const ms = working ? POLL_WORKING_MS : POLL_RESTING_MS;
    const withTools = tools;
    if (!active) return;
    if (id !== loadedFor) {
      loadedFor = id;
      stick = true;
      data = null;
      pending = [];
      queuedDraft = null;
      if (variant !== "assistant") untrack(() => (attachments = []));
    }
    let alive = true;
    const load = () => {
      const seq = ++loadSeq;
      return (
        withTools ? getSessionMessages(id, LIMIT, { tools: true }) : getSessionMessages(id, LIMIT)
      )
        .then((r) => {
          if (!alive || seq <= appliedSeq) return;
          data = r;
          appliedSeq = seq;
          for (const wake of [...loadWaiters]) wake();
        })
        .catch(() => {});
    };
    loadNow = load;
    load();
    const stop = pollWhileVisible(load, ms);
    return () => {
      alive = false;
      if (loadNow === load) loadNow = null;
      stop();
    };
  });

  // "Show in Chat" (#3877): the call to reveal, handed to its tool run for one update. Each request
  // is numbered, so a later one supersedes one still waiting for its reload.
  const REVEAL_WAIT_MS = 10_000;
  let reveal = $state<string | null>(null);
  let revealGen = 0;
  let destroyed = false;
  $effect(() => () => {
    destroyed = true;
    for (const wake of [...loadWaiters]) wake();
  });

  const toolLoaded = (id: string) =>
    rows.some((r) => r.kind === "tools" && r.calls.some((c) => c.toolUseId === id));

  /** Resolves once a load numbered above `after` has applied, the view is gone, or `ms` passed. */
  function appliedAfter(after: number, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const check = () => {
        if (appliedSeq <= after && !destroyed) return;
        clearTimeout(timer);
        loadWaiters.delete(check);
        resolve();
      };
      const timer = setTimeout(() => {
        loadWaiters.delete(check);
        resolve();
      }, ms);
      loadWaiters.add(check);
      check();
    });
  }

  // Follow the conversation while the operator reads its end; leave them where they scrolled to.
  // Watches the content's size rather than the rows: a reply's Markdown renders after the row
  // mounts (lazy marked/DOMPurify), and only then is the end where it will stay.
  let stack: HTMLDivElement | undefined = $state();
  let scrollHeight = 0;
  let clientHeight = 0;
  // Fade the thread's top edge once text scrolls under the chrome above it, so a clipped line
  // never butts against that boundary. At the top there is nothing beneath, so no fade.
  let scrolledFromTop = $state(false);
  function onscroll() {
    if (!thread) return;
    scrolledFromTop = thread.scrollTop > 1;
    // Layout/scroll anchoring can emit a scroll before ResizeObserver follows the new end.
    // Only a scroll within the last measured geometry changes the operator's follow intent.
    if (thread.scrollHeight !== scrollHeight || thread.clientHeight !== clientHeight) return;
    stick = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 48;
  }
  $effect(() => {
    const el = thread;
    const content = stack;
    // A fresh observer per session: a replacement that reloads to the same height within one
    // frame would otherwise never fire, leaving the old scroll position. `observe()` always
    // reports once, so the new session starts at its end.
    // eslint-disable-next-line @typescript-eslint/no-unused-expressions -- reactive dep
    sessionId;
    if (!el || !content) return;
    const ro = new ResizeObserver(() => {
      if (stick) el.scrollTop = el.scrollHeight;
      scrolledFromTop = el.scrollTop > 1;
      scrollHeight = el.scrollHeight;
      clientHeight = el.clientHeight;
    });
    ro.observe(content);
    ro.observe(el);
    return () => ro.disconnect();
  });

  const MAX_INPUT_PX = 160;
  function autosize() {
    if (!input) return;
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, MAX_INPUT_PX)}px`;
  }

  // The composer's command menu. It reloads on every open: this view stays mounted for hours while
  // skills come and go. `/compact` only makes sense in a live session, so the server's list, built
  // for first prompts, leaves it out; a repo or user command of that name wins over this one.
  let commands = $state<SlashCommand[]>([]);
  let commandsLoaded = $state(false);
  let commandsRequest = 0;
  let slashOpen = $state(false);
  let slashQuery = $state("");
  let slashIndex = $state(0);
  let slashAnchor = $state({ top: 0, left: 0, width: 0 });
  let field: HTMLDivElement | undefined = $state();
  const menuCommands = $derived.by(() => {
    const own = commands.some(
      (c) => c.name === "compact" && commandProviders(c).includes("claude"),
    );
    if (agentProvider !== "claude" || own) return commands;
    const compact: SlashCommand = {
      id: "claude:builtin:compact",
      name: "compact",
      description: m.session_chat_cmd_compact(),
      scope: "builtin",
      kind: "command",
      invocationName: "compact",
      providers: ["claude"],
      invocations: { claude: "/compact" },
    };
    return [...commands, compact].sort((a, b) => a.name.localeCompare(b.name));
  });
  const slashMatches = $derived(
    slashOpen ? filterCommands(menuCommands, slashQuery, agentProvider) : [],
  );
  // A reload can shorten the list under the highlight.
  const slashActive = $derived(Math.min(slashIndex, Math.max(0, slashMatches.length - 1)));
  // `/clear` stays off the menu but still sends when typed in full, so a longer match like
  // `/clear-cache` only takes Enter once the operator has moved the highlight to it.
  const typedClear = $derived(agentProvider === "claude" && slashQuery === "clear" && !slashActive);
  // Nothing shows until the first load settles, so "no matching commands" can't flash.
  const slashShown = $derived(slashOpen && commandsLoaded);

  function loadCommands(repo: string) {
    const request = ++commandsRequest;
    getCommands(repo, { provider: agentProvider, host })
      .then((r) => {
        if (request === commandsRequest) commands = r.commands;
      })
      .catch(() => {})
      .finally(() => {
        if (request === commandsRequest) commandsLoaded = true;
      });
  }

  function placeSlashMenu() {
    if (!field) return;
    const { top, left, width } = field.getBoundingClientRect();
    slashAnchor = { top, left, width };
  }

  function refreshSlash() {
    const trigger = input && matchChatTrigger(draft, input.selectionStart, agentProvider);
    if (!repoPath || !trigger) {
      slashOpen = false;
      return;
    }
    if (!slashOpen) loadCommands(repoPath);
    placeSlashMenu();
    slashOpen = true;
    slashQuery = trigger.query;
    slashIndex = 0;
  }

  function pickCommand(cmd: SlashCommand) {
    const caret = input?.selectionStart ?? draft.length;
    const trigger = matchChatTrigger(draft, caret, agentProvider);
    slashOpen = false;
    if (!trigger) return;
    const apply = agentProvider === "codex" ? applyMentionPick : applyCommandPick;
    const next = apply(draft, trigger.start, caret, commandInvocationName(cmd));
    draft = next.value;
    queueMicrotask(() => {
      autosize();
      input?.focus();
      input?.setSelectionRange(next.caret, next.caret);
    });
  }

  /** The menu's keys; true when it took this one. With no match, Enter still sends. */
  function slashKey(e: KeyboardEvent): boolean {
    if (!slashShown) return false;
    const count = slashMatches.length;
    if (e.key === "Escape") {
      e.stopPropagation();
      slashOpen = false;
    } else if (count === 0) {
      return false;
    } else if (e.key === "ArrowDown") {
      slashIndex = (slashActive + 1) % count;
    } else if (e.key === "ArrowUp") {
      slashIndex = (slashActive - 1 + count) % count;
    } else if (e.key === "Enter" && typedClear) {
      return false;
    } else if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
      pickCommand(slashMatches[slashActive]!);
    } else {
      return false;
    }
    e.preventDefault();
    return true;
  }

  function send(text: string, match?: string): boolean {
    if (terminalDraft) return false;
    return track(text, onsend(text), match);
  }

  function keepTerminalDraft(error: unknown, id: string) {
    if (error instanceof ApiError && error.code === "reply_pasted_not_submitted")
      terminalDrafts.add(id);
  }

  /** Show `text` as sent until the transcript logs it; false when it was not sent. */
  function track(text: string, sent: boolean | Promise<boolean>, match?: string): boolean {
    if (sent === false) {
      sendFailed = true;
      return false;
    }
    sendFailed = false;
    const at = Date.now();
    const after = data ? Math.max(0, ...rows.map((r) => r.ts)) : undefined;
    pending = [...pending, { text, at, match, after }];
    stick = true;
    // A send that settles later (the reply fallback) takes its echo back when it fails.
    if (sent instanceof Promise) {
      const drop = () => {
        pending = pending.filter((p) => p.at !== at || p.text !== text);
        sendFailed = true;
      };
      const id = sessionId;
      sent.then(
        (ok) => ok || drop(),
        (error: unknown) => {
          keepTerminalDraft(error, id);
          drop();
        },
      );
    }
    return true;
  }

  /** A session send, marked lasting when the toggle is on (#4590). The toggle stays on while a
   *  send that might fail settles, so a refused lasting steer can be retried as one. */
  function sendSession(text: string): boolean | Promise<boolean> {
    if (!(lasting && lastingAvailable)) return onsend(text);
    const sent = onsend(text, { lasting: true });
    if (sent instanceof Promise)
      sent.then(
        (ok) => ok && (lasting = false),
        () => {},
      );
    else if (sent) lasting = false;
    return sent;
  }

  async function submit() {
    if (!canSend) return;
    slashOpen = false;
    const originalDraft = draft;
    const sentAttachments = attachments.map((a) => a.id);
    const typed = draft.trim();
    const paths = attachments.map((a) => a.path!);
    const text = assistantChatMessage(typed, paths);
    const match = paths.length > 0 ? typed : undefined;
    if (variant === "assistant") {
      const id = sessionId;
      sending = true;
      let delivered = false;
      try {
        delivered = await onsend(text);
      } catch (error) {
        keepTerminalDraft(error, id);
      } finally {
        sending = false;
      }
      if (!track(text, delivered, match)) return;
    } else {
      const sent = sendSession(text);
      if (!track(text, sent, match)) return;
      // A send that fails later gives its words back, even once the operator switched away.
      if (sent instanceof Promise) {
        const id = sessionId;
        const restore = () => {
          if (!drafts.get(id)) drafts.set(id, typed);
          failedSends.add(id);
        };
        sent.then((ok) => ok || restore(), restore);
      }
    }
    if (draft === originalDraft) draft = "";
    attachments = attachments.filter((a) => !sentAttachments.includes(a.id));
    queueMicrotask(autosize);
  }

  function attach(files: Iterable<File>) {
    const id = sessionId;
    let accepted = false;
    for (const file of files) {
      if (!file.type.startsWith("image/")) continue;
      accepted = true;
      const a: Attachment = { id: nextAttachmentId++, file, path: null, failed: false };
      attachments = [...attachments, a];
      uploadFile(file, id).then(
        (path) => setAttachment(a.id, { path }),
        () => setAttachment(a.id, { failed: true }),
      );
    }
    // A drop or the paperclip leaves focus elsewhere, where Enter would never reach the composer.
    if (accepted && !mobile && !touch) input?.focus();
  }

  // Matched by id: a chip removed (or a session switched) while uploading is not brought back.
  function setAttachment(id: number, patch: Partial<Attachment>) {
    attachments = attachments.map((a) => (a.id === id ? { ...a, ...patch } : a));
  }

  function removeAttachment(id: number) {
    queuedDraft = null;
    attachments = attachments.filter((a) => a.id !== id);
  }

  function ondrop(e: DragEvent) {
    if (!e.dataTransfer?.files.length) return;
    e.preventDefault();
    dragging = false;
    if (!composerLocked) attach(e.dataTransfer.files);
  }

  function onkeydown(e: KeyboardEvent) {
    if (e.isComposing || slashKey(e)) return;
    // Desktop: Enter sends, Shift+Enter breaks the line. Touch keyboards keep Enter for the
    // newline; the Send button sends there.
    if (e.key === "Enter" && !e.shiftKey && !mobile && !touch) {
      e.preventDefault();
      if (uploadingAny && !failedAny && !composerLocked && !terminalDraft) queuedDraft = draft;
      else submit();
    } else if (e.key === "Escape" && working) {
      e.preventDefault();
      e.stopPropagation();
      oninterrupt();
    }
  }

  let prefilledTick = -1;
  $effect(() => {
    const req = prefill;
    if (!req || req.tick === prefilledTick) return;
    prefilledTick = req.tick;
    untrack(() => {
      draft = req.text;
      queueMicrotask(autosize);
      if (!mobile && !touch) input?.focus();
      onprefilled?.(req.tick);
    });
  });

  onMount(() => {
    if (consumeAutoFocus?.()) input?.focus();
  });

  /** Echo a message sent elsewhere (a steer chip) as sent, dropped again if `sent` fails. */
  export function echo(text: string, sent: Promise<boolean>) {
    track(text, sent);
  }

  /** Hand the keyboard to the composer. */
  export function focus() {
    input?.focus();
  }

  /**
   * Scroll to the tool call `toolUseId` and highlight it (#3877). A call not in the loaded window
   * gets one fresh load first: any load started after this request counts, also the one a status
   * change's new poll starts. "missing" when it is still not loaded, there is no id, the view shows
   * no tool calls, or the session changed meanwhile; "superseded" when a later request came while
   * this one waited — it then neither scrolls nor moves focus.
   */
  export async function revealTool(
    toolUseId: string | null,
  ): Promise<"shown" | "missing" | "superseded"> {
    const gen = ++revealGen;
    if (!tools || !toolUseId) return "missing";
    const at = sessionId;
    if (!toolLoaded(toolUseId)) {
      const after = loadSeq;
      void loadNow?.();
      await appliedAfter(after, REVEAL_WAIT_MS);
      await tick();
      if (gen !== revealGen) return "superseded";
      if (destroyed || sessionId !== at || !toolLoaded(toolUseId)) return "missing";
    }
    stick = false;
    reveal = toolUseId;
    await tick();
    reveal = null;
    return "shown";
  }
</script>

<svelte:window onresize={() => slashOpen && placeSlashMenu()} />

{#snippet caret()}
  <!-- The prompt caret: the operator's words, as typed into the live pane. -->
  <svg
    class="ac-caret"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="m9 18 6-6-6-6" />
  </svg>
{/snippet}

{#snippet sent(p: PendingSend, turn: boolean)}
  <div class={["ac-row ac-full", { "ac-turn": turn }]}>
    <span class="ac-gutter"></span>
    <div class="ac-msg ac-mine ac-waiting">
      <span class="ac-meta">{m.assistant_chat_sent()}</span>
      <div class="ac-bubble">
        {@render caret()}
        <p>{p.text}</p>
      </div>
    </div>
  </div>
{/snippet}

{#snippet confirmation(following?: Snippet)}
  <ChatConfirmation
    {sessionId}
    {ask}
    {rechecking}
    fixed={codexAssistant}
    {answerText}
    {answerWarning}
    onanswer={submitAnswer}
    {onterminal}
    notices={following}
  />
{/snippet}

<!-- The whole panel takes a dropped image, thread included, not just the composer. -->
<div
  class={["ac", { "ac-dragging": dragging }]}
  role="presentation"
  ondragover={(e) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    dragging = true;
  }}
  ondragleave={(e) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) dragging = false;
  }}
  {ondrop}
>
  <div
    class={["ac-thread", { "ac-faded": scrolledFromTop }]}
    bind:this={thread}
    {onscroll}
    role="log"
    aria-label={copy.log()}
  >
    <div class={["ac-stack", { "ac-narrow": mobile }]} bind:this={stack}>
      {#if rows.length === 0 && waiting.length === 0 && !working && !ask}
        <p class="ac-empty">{copy.empty()}</p>
      {/if}
      {#each rows as e, i (e.key)}
        <!-- The operator, Shepherd and a compaction are set apart from the agent's column, their time by their name. -->
        {const aside = $derived(e.kind === "user" || e.kind === "steer" || e.kind === "compaction")}
        {#each slots.before[i] as p, j (p.at)}
          {@render sent(p, i + j > 0)}
        {/each}
        <div
          class={[
            "ac-row",
            { "ac-turn": marks[i].turn, "ac-wide": e.kind === "assistant", "ac-full": aside },
          ]}
        >
          <span class="ac-gutter">
            {#if !aside}<time class="ac-time">{marks[i].time}</time>{/if}
          </span>
          {#if e.kind === "assistant"}
            <div class="ac-msg">
              <MarkdownBody
                source={e.text}
                sessionDesigs={herdDesigs}
                onSessionLink={onnavigate}
                copyCode
                {resolveLocalPath}
                onOpenFile={onopenfile}
              />
              {#if showReplies && e.key === latest?.key}
                <QuickReplies {questions} {answers} onreply={quickReply} onsendall={sendAnswers} />
              {/if}
            </div>
          {:else if e.kind === "user"}
            <div class="ac-msg ac-mine">
              <span class="ac-meta">
                {#if marks[i].time}<time class="ac-time">{marks[i].time}</time>{/if}
                <span>{[m.assistant_chat_you(), chipOf(e.text)].filter(Boolean).join(" · ")}</span>
              </span>
              <div class="ac-bubble">
                {@render caret()}
                {#if e.initial}
                  <!-- The session's initial prompt (often a composed issue body) reads as Markdown. -->
                  <MarkdownBody
                    source={e.text}
                    breaks
                    sessionDesigs={herdDesigs}
                    onSessionLink={onnavigate}
                    copyCode
                    {resolveLocalPath}
                    onOpenFile={onopenfile}
                  />
                {:else}
                  <p>{e.text}</p>
                {/if}
              </div>
            </div>
          {:else if e.kind === "compaction"}
            <CompactionRow time={marks[i].time} onopen={() => (stick = false)}>
              <MarkdownBody
                source={e.text}
                sessionDesigs={herdDesigs}
                onSessionLink={onnavigate}
                copyCode
                {resolveLocalPath}
                onOpenFile={onopenfile}
              />
            </CompactionRow>
          {:else if e.kind === "answered-question"}
            <div class="ac-msg ac-recorded-answer">
              <strong>{e.question}</strong>
              <p>{m.assistant_chat_recorded_answer({ answer: e.answer.join(", ") })}</p>
            </div>
          {:else if e.kind === "tools"}
            <ToolRun
              calls={e.calls}
              live={working && e === lastRow}
              marked={artifactToolIds}
              {reveal}
            />
          {:else}
            <NoteRow entry={e} time={marks[i].time} />
          {/if}
        </div>
      {/each}
      {#each slots.tail as p, i (p.at)}
        {@render sent(p, rows.length + i > 0)}
      {/each}
      {#if working}
        <p class="ac-row ac-working" role="status">
          <span class="ac-gutter"><span class="ac-fuse"><ActivityFuse {fuse} /></span></span>
          {#if workingReadout}
            <span class="ac-working-readout" aria-hidden="true">{workingReadout}</span>
            <span class="sr-only">{workingLabel}</span>
          {:else}
            <span>{workingLabel}</span>
          {/if}
        </p>
      {/if}
      {#if card && block}
        <BlockAnswer {block} {card} {sessionId} {onkeys} {onterminal} />
      {/if}
      {#if codexAssistant}
        {@render notices?.()}
      {:else}
        {@render confirmation(notices)}
      {/if}
      {#if blocked && !ask && !card && !answerWarning && answer?.result !== "sending"}
        <div class="ac-notice" role="status">
          <p>{copy.blocked()}</p>
          <button type="button" class="gbtn primary" onclick={onterminal}>
            {m.assistant_chat_open_terminal()}
          </button>
        </div>
      {/if}
    </div>
  </div>

  {#if codexAssistant}
    {@render confirmation()}
  {/if}

  <form
    class="ac-composer"
    aria-label={m.assistant_chat_composer()}
    onsubmit={(e) => {
      e.preventDefault();
      submit();
    }}
  >
    {#if variant === "session" && agentProvider === "claude" && invokesDesign(draft)}
      <!-- #4293: `/design` typed into a session the trim keeps Artifact from — say why, offer it -->
      <ArtifactAccess {sessionId} />
    {/if}
    {#if attachments.length > 0}
      <AttachmentChips {attachments} coarse={touch || mobile} onremove={removeAttachment} />
    {/if}
    <div class="ac-field" bind:this={field}>
      {@render composerLead?.()}
      {@render caret()}
      <textarea
        bind:this={input}
        bind:value={draft}
        rows="1"
        aria-label={copy.input()}
        placeholder={copy.placeholder()}
        oninput={() => {
          sendFailed = false;
          autosize();
          refreshSlash();
        }}
        onpaste={(e) => {
          if (!composerLocked) handleImagePaste(e, attach);
        }}
        onblur={() => (slashOpen = false)}
        {onkeydown}></textarea>
      {#if variant === "session" && lastingAvailable}
        <button
          type="button"
          class={["gbtn lasting-toggle", { icon: mobile }]}
          aria-pressed={lasting}
          aria-label={m.chat_lasting_toggle()}
          title={m.chat_lasting_title()}
          onclick={() => (lasting = !lasting)}
        >
          {#if mobile}
            <!-- A phone's composer row has no room for the word: the pin, the paperclip's size. -->
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M12 17v5" />
              <path
                d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"
              />
            </svg>
          {:else}
            {m.chat_lasting_toggle()}
          {/if}
        </button>
      {/if}
      <AttachButton disabled={composerLocked} onfiles={attach} />
      {#if working}
        <button type="button" class="gbtn" onclick={oninterrupt}>{m.assistant_chat_stop()}</button>
      {/if}
      <button type="submit" class="gbtn primary" disabled={!canSend}>
        {m.assistant_chat_send()}
      </button>
    </div>
    <ChatCommandMenu
      open={slashShown}
      anchor={slashAnchor}
      commands={slashMatches}
      activeIndex={slashActive}
      provider={agentProvider}
      onpick={pickCommand}
      onhover={(i) => (slashIndex = i)}
    />
    <ChatReplyStatus
      {terminalDraft}
      {composerLocked}
      {failedAny}
      sendError={sendFailed ? copy.sendFailed() : null}
      queued={queuedDraft === draft}
      showKeys={!mobile && !touch}
      {onterminal}
      onresolve={() => terminalDrafts.delete(sessionId)}
    />
  </form>
</div>

<style>
  .ac {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .ac-thread {
    /* The containing block for absolute content in the thread (MarkdownBody's sr-only copy
       status), so it is clipped and scrolls with the thread instead of anchoring to an outer
       positioned column and stretching the desktop page far below the shell. */
    position: relative;
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    padding: 16px 18px;
  }
  /* Scroll-edge fade: #000/transparent are mask alpha, not theme colors. */
  .ac-thread.ac-faded {
    -webkit-mask-image: linear-gradient(to bottom, transparent 0, #000 28px);
    mask-image: linear-gradient(to bottom, transparent 0, #000 28px);
  }
  /* Pinned to the composer, like a chat, without clipping a long conversation. A ledger: each row
     is a time gutter plus a content column held to a reading measure. */
  .ac-stack {
    --ac-gutter: 40px;
    --ac-gap: 12px;
    --ac-measure: 72ch;
    margin-top: auto;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .ac-row {
    display: grid;
    grid-template-columns: var(--ac-gutter) minmax(0, var(--ac-measure));
    column-gap: var(--ac-gap);
    align-items: baseline;
  }
  /* An assistant reply spans the thread so code and tables scroll less; its prose keeps the
     measure. The operator's message and a Shepherd steer span it too: one sits at its right
     edge, the other centered across it. */
  .ac-wide,
  .ac-full {
    grid-template-columns: var(--ac-gutter) minmax(0, 1fr);
  }
  /* Phone: the time gutter would cost a sixth of the width, so a row's time sits on its own line
     above the message and the content spans the thread. */
  .ac-stack.ac-narrow {
    --ac-gutter: 0px;
    --ac-gap: 0px;
  }
  .ac-narrow .ac-row {
    grid-template-columns: minmax(0, 1fr);
  }
  .ac-narrow .ac-row.ac-working {
    grid-template-columns: auto minmax(0, 1fr);
    column-gap: 10px;
  }
  .ac-wide .ac-msg > :global(:not(.md-body)),
  .ac-wide :global(.md-plain),
  .ac-wide :global(.md-body > :not(pre):not(table):not(.md-code)) {
    max-width: var(--ac-measure);
  }
  /* The operator's message or a Shepherd steer opens a turn: room above it, and its position says
     who wrote it. */
  .ac-turn {
    margin-top: 12px;
  }
  .ac-gutter {
    min-width: 0;
  }
  .ac-time {
    color: var(--color-muted);
    font-family: var(--font-mono);
    font-size: var(--fs-micro);
    font-variant-numeric: tabular-nums;
    letter-spacing: 0.04em;
  }
  /* Cards, notices and the empty line sit in the content column. */
  .ac-stack > :global(:not(.ac-row)) {
    margin-left: calc(var(--ac-gutter) + var(--ac-gap));
    max-width: var(--ac-measure);
  }
  .ac-empty {
    margin: 0;
    color: var(--color-muted);
    font-size: var(--fs-base);
    line-height: 1.55;
  }
  .ac-msg {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .ac-msg :global(.md-body) {
    line-height: 1.65;
  }
  /* The operator's words across from the agent's: at the thread's right edge, named above. */
  .ac-mine {
    align-items: flex-end;
    gap: 6px;
  }
  /* A step off the surface, behind the prompt caret of what they typed into the live pane; the
     square corner points at the speaker's side. */
  .ac-bubble {
    display: flex;
    gap: 8px;
    max-width: min(64ch, 78%);
    padding: 10px 14px;
    border: 1px solid var(--wash-assistant-edge);
    border-radius: var(--radius-chip) var(--radius-chip) 2px var(--radius-chip);
    background: var(--wash-assistant-bubble);
  }
  .ac-narrow .ac-bubble {
    max-width: 85%;
  }
  .ac-bubble p {
    margin: 0;
    min-width: 0;
    color: var(--color-ink-bright);
    font-size: var(--fs-base);
    line-height: 1.55;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .ac-bubble :global(.md-body) {
    flex: 1;
    color: var(--color-ink-bright);
  }
  .ac-caret {
    flex: none;
    width: 12px;
    height: 12px;
    margin-top: 4px;
    color: var(--color-amber);
  }
  .ac-waiting .ac-bubble {
    opacity: 0.7;
  }
  /* Who wrote it, read before the words: its time, then the speaker. */
  .ac-meta {
    display: flex;
    align-items: baseline;
    gap: 8px;
    color: var(--color-ink-bright);
    font-size: var(--fs-micro);
    font-weight: 600;
    letter-spacing: 0.1em;
    text-transform: uppercase;
  }
  .ac-meta .ac-time {
    font-weight: 400;
  }
  .ac-waiting .ac-meta {
    color: var(--color-muted);
    font-weight: 400;
  }
  .ac-working {
    margin: 0;
    color: var(--color-amber);
    font-size: var(--fs-meta);
    align-items: center;
  }
  /* the activity fuse lies flat in the gutter: a 40×3 track */
  .ac-fuse {
    display: inline-block;
    width: 40px;
    height: 3px;
    vertical-align: middle;
  }
  /* tool summaries are verbatim and can run long: one line, cut at the measure */
  .ac-working-readout {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .ac-recorded-answer {
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  .ac :global(.ac-notice) {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 12px;
    padding: 10px 12px;
    border: 1px solid var(--wash-assistant-edge);
    border-radius: var(--radius-chip);
    color: var(--color-ink-bright);
    font-size: var(--fs-base);
  }
  .ac :global(.ac-args) {
    flex-basis: 100%;
    overflow-wrap: anywhere;
    color: var(--color-ink);
    font-size: var(--fs-meta);
  }
  .ac :global(.ac-actions) {
    display: flex;
    gap: 8px;
    margin-left: auto;
  }
  .ac :global(.ac-notice p) {
    flex: 1;
    min-width: 12em;
    margin: 0;
  }
  .ac-composer {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px 14px;
    border-top: 1px solid var(--color-line);
  }
  .ac-dragging .ac-field {
    border-color: var(--color-amber);
    border-style: dashed;
  }
  .ac-field {
    display: flex;
    align-items: flex-end;
    gap: 6px;
    padding: 6px 6px 6px 12px;
    border: 1px solid var(--color-line-bright);
    border-radius: var(--radius-chip);
    background: var(--color-inset);
  }
  .ac-field:focus-within {
    border-color: var(--color-amber);
  }
  .ac-field .ac-caret {
    align-self: center;
    margin-top: 0;
  }
  .ac-field textarea {
    flex: 1;
    min-width: 0;
    align-self: center;
    padding: 4px 0;
    border: 0;
    outline: none;
    resize: none;
    background: none;
    color: var(--color-ink-bright);
    font: inherit;
    font-size: var(--fs-base);
    line-height: 1.5;
  }
  .ac-field textarea::placeholder {
    color: var(--color-muted);
  }

  /* Button + notice recipes (/design-system .gbtn), shared with the cards rendered inside. */
  .ac :global(.gbtn) {
    flex: none;
    min-height: 30px;
    background: transparent;
    border: 1px solid var(--color-line-bright);
    border-radius: 2px;
    color: var(--color-muted);
    font: inherit;
    font-size: var(--fs-meta);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    padding: 4px 10px;
    cursor: pointer;
  }
  .ac :global(.gbtn:hover:not(:disabled)) {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }
  .ac :global(.gbtn:focus-visible) {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--color-amber);
  }
  .ac :global(.gbtn:disabled) {
    opacity: 0.4;
    cursor: not-allowed;
  }
  .ac :global(.gbtn.primary) {
    border-color: var(--color-amber);
    color: var(--color-amber);
    box-shadow: inset 0 0 18px -10px var(--color-amber);
  }
  .ac .lasting-toggle.icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 4px 6px;
  }
  .ac .lasting-toggle.icon svg {
    width: 14px;
    height: 14px;
  }
  .ac .lasting-toggle[aria-pressed="true"] {
    border-color: var(--color-amber);
    color: var(--color-amber);
  }
  @media (pointer: coarse) {
    .ac :global(.gbtn) {
      min-height: 44px;
    }
  }
</style>
