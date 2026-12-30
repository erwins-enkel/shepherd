import { CodexQuestionState, type CodexRecordedAnswer } from "./codex-question-state";
import { normalizeAskAnswers } from "./ask-user-question";
/**
 * An agent's last text messages, and whether its turn ended on a question (issue #2585).
 *
 * An orchestrator steering Shepherd sessions from the CLI saw only metadata (`status: done`) and
 * had to SSH into the server to read the transcript for the question the agent was waiting on.
 * This module reads the transcript tail — Claude's JSONL or Codex's rollout — and answers both.
 *
 * Detection is deterministic (no model): a session is awaiting input when it is at rest AND either
 * a Claude `AskUserQuestion` call is still unanswered, or the turn ended on agent text whose closing
 * paragraphs ask something ({@link looksLikeQuestion}). The transcript text is untrusted agent
 * output; it is only ever returned verbatim, never interpreted.
 */
import { parseActivityObjects, readTranscriptTailAsync, type ActivityEntry } from "./activity";
import { parseCodexActivityObjects } from "./codex-activity";
import { stripCodexLaunchMarker } from "./codex-session-id";
import { stripAssistantView } from "./operator-assistant-view";
import { open, stat } from "node:fs/promises";
import { eachJsonlObject } from "./jsonl";
import { transcriptSteer, unwrapPasted, type SteerKind } from "./steer-log";
import type { PendingAsk } from "./ask-user-question";
import type { AgentProvider, SessionStatus } from "./types";

export interface AgentMessage {
  /** Native question identity when this row is evidence of a recorded answer. */
  sourceId?: string;
  role: "assistant" | "user";
  text: string;
  /** ms epoch of the record; 0 when it carries no parseable timestamp. */
  ts: number;
  /** On a user message Shepherd typed: which steer it is (src/steer-log.ts). Absent otherwise. */
  steer?: SteerKind;
  /** On the transcript's first message, when it is the operator's (the session's initial prompt)
   *  and the read window reached the file's start. Absent otherwise. */
  initial?: true;
  /** On the summary Claude Code logs as a user record when it compacts the conversation: nobody
   *  typed it, so it never carries `steer` or `initial`. Absent otherwise. */
  compaction?: true;
}

/** Why no transcript could be read. `no-transcript`: nothing to resolve (no pinned agent session
 *  id, a Codex session whose native id isn't captured yet, or no rollout found). `file-missing`:
 *  resolved, but gone. */
export type MessagesUnavailable = "no-transcript" | "file-missing";

type AnsweredQuestion = Omit<CodexRecordedAnswer, "index">;

export interface SessionMessages {
  answeredQuestions?: AnsweredQuestion[];
  /** Bounds of the parsed source window; absent on legacy adapters. */
  coverage?: { complete: boolean; sourceBytes: number; readBytes: number; omittedMessages: number };
  /** Oldest first. */
  messages: AgentMessage[];
  awaitingInput: boolean;
  pendingQuestion: string | null;
  unavailable: MessagesUnavailable | null;
  /** With `includeTools`: the tool calls in the same window, oldest first (the session Chat). */
  tools?: ActivityEntry[];
}

export interface ParsedMessages {
  /** Every text message in the window, oldest first. */
  messages: AgentMessage[];
  /** The open question the transcript ends on, ignoring the session's status. */
  question: string | null;
}

/** Far more than the few turns this reads; bounds the parse on a multi-MB transcript. */
const TAIL_BYTES = 2 * 1024 * 1024;

/** How far back {@link sessionMessages} reads to fill its limit when large records (base64
 *  screenshots in tool results) crowd the messages out of {@link TAIL_BYTES}. */
const MESSAGES_TAIL_MAX_BYTES = 16 * 1024 * 1024;

/** How many trailing paragraphs may hold the question — enough for "Which one?" plus an option
 *  list and a closing line. */
const QUESTION_PARAGRAPHS = 3;

/** A `?` that ends a sentence: followed by whitespace, closing punctuation/markdown, or the end.
 *  A URL query (`?x=1`) is followed by a word char and does not match. */
const SENTENCE_QUESTION_RE = /\?(?=[\s*_`"'”“»)\]]|$)/;

/** Statuses at which the agent is waiting rather than working. */
export const AT_REST: ReadonlySet<SessionStatus> = new Set(["idle", "done", "blocked"]);

export function looksLikeQuestion(text: string): boolean {
  return text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .slice(-QUESTION_PARAGRAPHS)
    .some((p) => SENTENCE_QUESTION_RE.test(p));
}

function tsOf(o: { timestamp?: unknown }): number {
  return typeof o.timestamp === "string" ? Date.parse(o.timestamp) || 0 : 0;
}

// ── Claude JSONL ───────────────────────────────────────────────────────────────

interface ClaudeBlock {
  type?: unknown;
  text?: unknown;
  id?: unknown;
  name?: unknown;
  input?: unknown;
  tool_use_id?: unknown;
}

interface ClaudeRecord {
  type?: unknown;
  timestamp?: unknown;
  isMeta?: unknown;
  isSidechain?: unknown;
  isCompactSummary?: unknown;
  toolUseResult?: { answers?: unknown };
  isApiErrorMessage?: unknown;
  message?: { id?: unknown; content?: unknown };
}

/** The text of a user record: string content, or its `text` blocks. "" for tool_result-only. */
function userTextOf(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return (content as ClaudeBlock[])
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => (b.text as string).trim())
    .filter(Boolean)
    .join("\n\n");
}

/** The block `composeEpicSteer` (src/service.ts) appends to an operator reply, at the end of the
 *  text or before the closing tag of the paste Claude logs it in. */
const EPIC_NOTICE_RE =
  /\n\n<epic-authoring-notice>\n[\s\S]*?\n<\/epic-authoring-notice>(?=\n?(?:<\/pasted_content(?: id="[^"]*")?>\n?)?$)/;

/** A logged user turn without the epic-authoring notice Shepherd appended: what the operator
 *  typed, so the Chat matches the composer's text. The same tag inside the operator's words stays. */
export function stripEpicNotice(text: string): string {
  return text.replace(EPIC_NOTICE_RE, "");
}

/** `question (A / B)` per question of an AskUserQuestion input, one per line. */
function askUserQuestionText(input: unknown): string {
  const questions = (input as { questions?: unknown })?.questions;
  if (!Array.isArray(questions)) return "";
  return questions
    .map((q: { question?: unknown; options?: unknown }) => {
      const text = typeof q?.question === "string" ? q.question.trim() : "";
      const labels = Array.isArray(q?.options)
        ? q.options
            .map((o: { label?: unknown }) => (typeof o?.label === "string" ? o.label : ""))
            .filter(Boolean)
        : [];
      return labels.length ? `${text} (${labels.join(" / ")})` : text;
    })
    .filter(Boolean)
    .join("\n");
}

/** Mutable state of one Claude parse pass. */
interface ClaudeScan {
  messages: AgentMessage[];
  lastAssistantId: unknown;
  /** Did the last conversational record carry assistant text (vs. a tool call or user text)? */
  endsOnText: boolean;
  /** tool_use id → question text, for AskUserQuestion calls not yet answered. */
  pendingAsks: Map<string, string>;
}

function scanAssistant(scan: ClaudeScan, rec: ClaudeRecord, blocks: ClaudeBlock[]): void {
  for (const b of blocks) {
    if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) {
      const text = b.text.trim();
      const last = scan.messages.at(-1);
      const id = rec.message?.id;
      if (last?.role === "assistant" && id !== undefined && id === scan.lastAssistantId)
        last.text = `${last.text}\n\n${text}`;
      else scan.messages.push({ role: "assistant", text, ts: tsOf(rec) });
      scan.lastAssistantId = id;
      scan.endsOnText = true;
    } else if (b?.type === "tool_use") {
      scan.endsOnText = false;
      if (b.name === "AskUserQuestion" && typeof b.id === "string")
        scan.pendingAsks.set(b.id, askUserQuestionText(b.input));
    }
  }
}

function scanUser(scan: ClaudeScan, rec: ClaudeRecord): void {
  const content = rec.message?.content;
  if (Array.isArray(content))
    for (const b of content as ClaudeBlock[])
      if (b?.type === "tool_result" && typeof b.tool_use_id === "string")
        scan.pendingAsks.delete(b.tool_use_id);
  if (rec.isMeta === true) return;
  const text = stripEpicNotice(userTextOf(content));
  if (!text) return;
  scan.messages.push({
    role: "user",
    text,
    ts: tsOf(rec),
    ...(rec.isCompactSummary === true && { compaction: true }),
  });
  scan.lastAssistantId = undefined;
  scan.endsOnText = false;
}

export function parseClaudeMessages(text: string): ParsedMessages {
  return parseClaudeMessageObjects(eachJsonlObject(text));
}

function scanClaudeRecord(scan: ClaudeScan, o: unknown): void {
  const rec = o as ClaudeRecord | null;
  if (!rec || rec.isSidechain === true) return;
  if (rec.type === "assistant" && rec.isApiErrorMessage !== true) {
    const blocks = rec.message?.content;
    if (Array.isArray(blocks)) scanAssistant(scan, rec, blocks as ClaudeBlock[]);
  } else if (rec.type === "user") scanUser(scan, rec);
}

export function parseClaudeMessageObjects(objs: Iterable<unknown>): ParsedMessages {
  const scan: ClaudeScan = {
    messages: [],
    lastAssistantId: undefined,
    endsOnText: false,
    pendingAsks: new Map(),
  };
  for (const o of objs) scanClaudeRecord(scan, o);
  const asked = [...scan.pendingAsks.values()].filter(Boolean).at(-1);
  if (asked) return { messages: scan.messages, question: asked };
  const last = scan.messages.at(-1);
  const question =
    scan.endsOnText && last?.role === "assistant" && looksLikeQuestion(last.text)
      ? last.text
      : null;
  return { messages: scan.messages, question };
}

// ── Codex rollout ──────────────────────────────────────────────────────────────

interface CodexRecord {
  type?: unknown;
  timestamp?: unknown;
  payload?: {
    type?: unknown;
    role?: unknown;
    content?: unknown;
    message?: unknown;
    name?: unknown;
    call_id?: unknown;
    item?: { type?: unknown; content?: unknown; delivery?: unknown } | null;
  };
}

/** The `kind` text parts of a Codex content array (`output_text` for the agent, `text` in a
 *  UserMessage item); image parts are skipped. */
function codexContentText(content: unknown, kind: "output_text" | "text"): string {
  if (!Array.isArray(content)) return "";
  return (content as ClaudeBlock[])
    .filter((b) => b?.type === kind && typeof b.text === "string")
    .map((b) => (b.text as string).trim())
    .filter(Boolean)
    .join("\n\n");
}

/** How Codex delivers an answer given through Shepherd's question center (src/codex-question-state.ts). */
const QUESTION_REPLY_TAG = "<send_user_message_question_reply>";

/** A logged user turn as the operator's words: without the launch marker and ⟦VIEW⟧ block Shepherd
 *  sends ahead of them (#3709) or the epic notice after them, so the Chat matches the composer's
 *  text. No row for an empty turn or a native question's reply — like Claude's AskUserQuestion
 *  answer, a tool result. */
function codexUserMessage(raw: string, rec: CodexRecord): { message: AgentMessage } | null {
  const text = stripEpicNotice(stripAssistantView(stripCodexLaunchMarker(raw.trim()))).trim();
  if (!text || text.startsWith(QUESTION_REPLY_TAG)) return null;
  return { message: { role: "user", text, ts: tsOf(rec) } };
}

/** Turn-lifecycle events; the last one seen says whether the latest turn completed. */
const CODEX_TURN_EVENTS: ReadonlySet<unknown> = new Set([
  "task_started",
  "task_complete",
  "turn_aborted",
]);

/** Classify one rollout record as a text message, a turn-lifecycle event, or neither. */
function classifyCodexRecord(
  o: unknown,
): { message: AgentMessage } | { turnEvent: unknown } | null {
  const rec = o as CodexRecord | null;
  const p = rec?.payload;
  if (!rec || !p) return null;
  if (rec.type === "response_item" && p.type === "message" && p.role === "assistant") {
    const text = codexContentText(p.content, "output_text");
    return text ? { message: { role: "assistant", text, ts: tsOf(rec) } } : null;
  }
  if (rec.type !== "event_msg") return null;
  // The operator's turn: `user_message` up to Codex ~0.147, a completed UserMessage item since.
  // Never the `response_item` user messages, which also carry the harness's own context.
  if (p.type === "user_message")
    return codexUserMessage(typeof p.message === "string" ? p.message : "", rec);
  if (p.type === "item_completed" && p.item?.type === "UserMessage")
    return codexUserMessage(codexContentText(p.item.content, "text"), rec);
  return CODEX_TURN_EVENTS.has(p.type) ? { turnEvent: p.type } : null;
}

export function parseCodexMessages(text: string): ParsedMessages {
  return parseCodexMessageObjects(eachJsonlObject(text));
}

export function parseCodexMessageObjects(objs: Iterable<unknown>): ParsedMessages {
  const messages: AgentMessage[] = [];
  let lastTurnEvent: unknown = null;
  for (const o of objs) {
    const r = classifyCodexRecord(o);
    if (!r) continue;
    if ("message" in r) messages.push(r.message);
    else lastTurnEvent = r.turnEvent;
  }
  const last = messages.at(-1);
  const question =
    lastTurnEvent === "task_complete" && last?.role === "assistant" && looksLikeQuestion(last.text)
      ? last.text
      : null;
  return { messages, question };
}

// ── Per-session read ───────────────────────────────────────────────────────────

export interface MessagesQuery {
  /** How many messages to return (the newest); 0 returns only the flags. */
  limit: number;
  /** Keep the user's / steering messages alongside the agent's. */
  includeUser: boolean;
  /** Also return the window's tool calls (`tools`). */
  includeTools?: boolean;
  /** One bounded full window for provider handoff collection. */
  handoff?: boolean;
}

/** The newest tool calls `includeTools` returns. */
export const TOOLS_MAX = 200;

const isCodex = (provider?: AgentProvider | null) => (provider ?? "claude") === "codex";

function parseTranscript(text: string, provider?: AgentProvider | null): ParsedMessages {
  return isCodex(provider) ? parseCodexMessages(text) : parseClaudeMessages(text);
}

/** The tool calls no older than the oldest kept message (all of them when no message was cut),
 *  newest {@link TOOLS_MAX}. */
function windowTools(
  objs: unknown[],
  provider: AgentProvider | null | undefined,
  oldest: number | null,
): ActivityEntry[] {
  const all = isCodex(provider)
    ? parseCodexActivityObjects(objs, -1)
    : parseActivityObjects(objs, -1);
  return (oldest === null ? all : all.filter((t) => t.ts >= oldest)).slice(-TOOLS_MAX);
}

/** Whether the session waits on a question — {@link sessionMessages}' `awaitingInput`, read off
 *  the event loop and without the messages. Never throws: an unreadable transcript reads false. */
export async function awaitingInput(
  s: { status: SessionStatus; agentProvider?: AgentProvider | null },
  path: string | null,
): Promise<boolean> {
  if (!path || !AT_REST.has(s.status)) return false;
  try {
    return (
      parseTranscript(await readTranscriptTailAsync(path, TAIL_BYTES), s.agentProvider).question !==
      null
    );
  } catch {
    return false;
  }
}

function withSteer(m: AgentMessage): AgentMessage {
  const steer = m.role === "user" && !m.compaction ? transcriptSteer(m.text) : null;
  return steer ? { ...m, steer } : m;
}

function unavailable(reason: MessagesUnavailable): SessionMessages {
  return { messages: [], awaitingInput: false, pendingQuestion: null, unavailable: reason };
}

function keptMessages(parsed: ParsedMessages, q: MessagesQuery): AgentMessage[] {
  return q.includeUser ? parsed.messages : parsed.messages.filter((m) => m.role === "assistant");
}

/** The transcript tail parsed: {@link TAIL_BYTES}, doubled while it holds fewer than `q.limit`
 *  messages and more of the file is left, up to {@link MESSAGES_TAIL_MAX_BYTES}. Null when the
 *  file can't be read. */
async function readMessagesWindow(
  provider: AgentProvider | null | undefined,
  path: string,
  q: MessagesQuery,
): Promise<{
  objs: unknown[];
  parsed: ParsedMessages;
  whole: boolean;
  sourceBytes: number;
  readBytes: number;
} | null> {
  for (let bytes = q.handoff ? MESSAGES_TAIL_MAX_BYTES : TAIL_BYTES; ; bytes *= 2) {
    let text: string;
    let size: number;
    try {
      [text, { size }] = await Promise.all([readTranscriptTailAsync(path, bytes), stat(path)]);
    } catch {
      return null;
    }
    // One JSON pass serves both the messages and, with includeTools, the tool calls.
    const objs = [...eachJsonlObject(text)];
    const parsed = isCodex(provider)
      ? parseCodexMessageObjects(objs)
      : parseClaudeMessageObjects(objs);
    const full = keptMessages(parsed, q).length >= q.limit;
    const whole = size <= bytes;
    if (full || whole || bytes >= MESSAGES_TAIL_MAX_BYTES)
      return { objs, parsed, whole, sourceBytes: size, readBytes: Math.min(size, bytes) };
  }
}

export interface PlanClarification {
  question: string;
  answer: string;
  /** Timestamp of the actual user answer. */
  ts: number;
}

interface NativeDialog extends PlanClarification {
  askedAt: number;
  sourceId: string;
  originalQuestion: string;
}

function questionWithOptions(
  question: string,
  options?: { label?: unknown; description?: unknown }[],
): string {
  const labels = (Array.isArray(options) ? options : []).flatMap((opt) =>
    typeof opt?.label === "string"
      ? [
          typeof opt.description === "string" && opt.description
            ? `${opt.label} — ${opt.description}`
            : opt.label,
        ]
      : [],
  );
  return [question, ...labels].join("\n");
}

/** Provider-native call and result identity is shared by handoff and review. */
class NativeDialogs {
  private codex: CodexQuestionState | null;
  private asks = new Map<string, { ts: number; questions: Map<string, string> }>();
  private claudeAnswers: NativeDialog[] = [];

  constructor(provider?: AgentProvider | null) {
    this.codex = isCodex(provider) ? new CodexQuestionState() : null;
  }

  ingest(o: unknown): void {
    if (this.codex) return this.codex.ingest(o);
    const rec = o as ClaudeRecord | null;
    const blocks = rec?.message?.content;
    if (!rec || !Array.isArray(blocks) || rec.isSidechain || rec.isMeta) return;
    if (rec.type === "assistant" && !rec.isApiErrorMessage) {
      for (const block of blocks as ClaudeBlock[]) this.recordClaudeQuestion(block, tsOf(rec));
    } else if (rec.type === "user" && rec.toolUseResult) {
      this.recordClaudeAnswer(blocks, rec.toolUseResult.answers, tsOf(rec));
    }
  }

  private recordClaudeQuestion(block: ClaudeBlock, ts: number): void {
    if (
      block?.type !== "tool_use" ||
      block.name !== "AskUserQuestion" ||
      typeof block.id !== "string"
    )
      return;
    const input = (block.input as { questions?: unknown })?.questions;
    if (!Array.isArray(input)) return;
    const questions = new Map<string, string>();
    for (const q of input) {
      if (typeof q?.question === "string")
        questions.set(q.question, questionWithOptions(q.question, q.options));
    }
    this.asks.set(block.id, { ts, questions });
  }

  private recordClaudeAnswer(blocks: ClaudeBlock[], raw: unknown, ts: number): void {
    const results = blocks.filter((b) => b?.type === "tool_result");
    const id = results.length === 1 ? results[0]?.tool_use_id : null;
    if (typeof id !== "string") return;
    const ask = this.asks.get(id);
    if (!ask) return;
    this.asks.delete(id);
    for (const [key, answer] of Object.entries(normalizeAskAnswers(raw) ?? {})) {
      const question = ask.questions.get(key);
      if (question && answer.trim())
        this.claudeAnswers.push({
          question,
          answer,
          ts,
          askedAt: ask.ts,
          sourceId: `native:${id}`,
          originalQuestion: key,
        });
    }
  }

  isQuestionOutput(o: object): boolean {
    const p = (o as CodexRecord).payload;
    return (
      p?.type === "function_call_output" &&
      typeof p.call_id === "string" &&
      this.codex?.hasRequest(p.call_id) === true
    );
  }

  answered(): NativeDialog[] {
    return (
      this.codex
        ?.answeredDialogs()
        .filter((a) => a.answer.some((s) => s.trim()))
        .map((a) => ({
          question: questionWithOptions(a.question, a.options),
          answer: a.answer.join(", "),
          ts: a.ts,
          askedAt: a.askedAt,
          sourceId: `native:${a.id}:${a.index}`,
          originalQuestion: a.question,
        })) ?? this.claudeAnswers
    );
  }

  pending(): string | null {
    return (
      this.codex
        ?.candidates()
        .flatMap((a) => a.questions.map((q) => q.question))
        .join("\n") || null
    );
  }
}

function handoffNativeContext(
  objs: unknown[],
  provider?: AgentProvider | null,
): { answers: AgentMessage[]; question: string | null } {
  const native = new NativeDialogs(provider);
  for (const o of objs) native.ingest(o);
  // Handoff evidence ids hash (sourceId, ts, text). Keep that wire format stable across
  // upgrades, including Codex's synthetic zero; plan reviews use the native event times.
  const recorded = native.answered();
  const prefix =
    "Recorded native question and answer (conversation evidence, not an execution approval):\n";
  if (isCodex(provider))
    return {
      question: native.pending(),
      answers: recorded.map((a) => ({
        role: "user",
        sourceId: a.sourceId,
        ts: 0,
        text: `${prefix}${a.originalQuestion}\nAnswer: ${a.answer}`,
      })),
    };
  const calls = new Map<string, { ts: number; answers: Map<string, string> }>();
  for (const a of recorded) {
    const call = calls.get(a.sourceId) ?? { ts: a.ts, answers: new Map<string, string>() };
    call.answers.set(a.originalQuestion, a.answer);
    calls.set(a.sourceId, call);
  }
  return {
    question: null,
    answers: [...calls].map(([sourceId, { ts, answers }]) => ({
      role: "user",
      sourceId,
      ts,
      text: prefix + JSON.stringify(Object.fromEntries(answers)),
    })),
  };
}

/** Scan forward once: large tool results must neither displace earlier questions nor accumulate
 *  in memory. An incomplete or malformed JSONL record is never evidence. */
async function* transcriptObjects(path: string) {
  const file = await open(path, "r");
  try {
    for await (const line of file.readLines()) {
      for (const obj of eachJsonlObject(line)) if (obj && typeof obj === "object") yield obj;
    }
  } finally {
    await file.close();
  }
}

function isNativeDialogTurn(o: object, codex: boolean): boolean {
  if (!codex) {
    const r = o as ClaudeRecord;
    if (r.isSidechain || r.isMeta) return false;
    return (
      !!r.toolUseResult?.answers ||
      (Array.isArray(r.message?.content) &&
        r.message.content.some((b) => b?.name === "AskUserQuestion"))
    );
  }
  const p = (o as CodexRecord).payload;
  if (!p) return false;
  if (
    p.name === "request_user_input" ||
    p.name === "request_user_input_async" ||
    p.item?.delivery === "async"
  )
    return true;
  const content = p.item?.content ?? p.content;
  return (
    Array.isArray(content) &&
    content.some((b) => typeof b?.text === "string" && b.text.startsWith(QUESTION_REPLY_TAG))
  );
}

/** An operator may send only an image, or clear a prompt. Either consumes adjacency even
 *  though Chat has no text to display. Plain tool result records are generated by the agent. */
function isOperatorTurn(o: object, provider: AgentProvider): boolean {
  if (provider === "codex") {
    const r = o as CodexRecord;
    return (
      r.type === "event_msg" &&
      (r.payload?.type === "user_message" ||
        (r.payload?.type === "item_completed" && r.payload.item?.type === "UserMessage"))
    );
  }
  const r = o as ClaudeRecord;
  const content = r.message?.content;
  return (
    r.type === "user" &&
    !r.isMeta &&
    !r.isSidechain &&
    !r.toolUseResult &&
    !(Array.isArray(content) && content.some((b) => b?.type === "tool_result"))
  );
}

type PlanTimeRange = { startedAt: number; endedAt: number | null };

function planningMessage(
  obj: object,
  provider: AgentProvider,
  claude: ClaudeScan,
): AgentMessage | undefined {
  if (provider === "codex") {
    const decoded = classifyCodexRecord(obj);
    return decoded && "message" in decoded ? decoded.message : undefined;
  }
  scanClaudeRecord(claude, obj);
  // Retain the last chunk for Claude's message-id coalescing rule.
  if (claude.messages.length > 1) claude.messages.splice(0, claude.messages.length - 1);
  return claude.messages.at(-1);
}

function nextPlanningTurn(
  obj: object,
  provider: AgentProvider,
  native: NativeDialogs,
  claude: ClaudeScan,
  previous: AgentMessage | undefined,
): AgentMessage | undefined {
  native.ingest(obj);
  if (!isNativeDialogTurn(obj, provider === "codex") && !native.isQuestionOutput(obj)) {
    const message = planningMessage(obj, provider, claude);
    if (message && message !== previous) return message;
    if (!isOperatorTurn(obj, provider)) return previous;
  }
  // An unrelated user turn or a native dialog consumes any outstanding text question.
  claude.messages.length = 0;
  return undefined;
}

function textClarification(
  previous: AgentMessage | undefined,
  message: AgentMessage | undefined,
  inWindow: (askedAt: number, answeredAt: number) => boolean,
): PlanClarification | null {
  if (
    message?.role !== "user" ||
    previous?.role !== "assistant" ||
    !inWindow(previous.ts, message.ts) ||
    !looksLikeQuestion(previous.text) ||
    transcriptSteer(message.text)
  )
    return null;
  return { question: previous.text, answer: unwrapPasted(message.text), ts: message.ts };
}

export async function planClarifications(
  path: string | null,
  provider: AgentProvider,
  window: PlanTimeRange,
  cutoff: number,
): Promise<PlanClarification[]> {
  if (!path) return [];
  const inWindow = (askedAt: number, answeredAt: number) =>
    askedAt > 0 &&
    askedAt >= window.startedAt &&
    askedAt <= answeredAt &&
    answeredAt <= cutoff &&
    (window.endedAt === null || answeredAt < window.endedAt);
  const native = new NativeDialogs(provider);
  const pairs: PlanClarification[] = [];
  const claude: ClaudeScan = {
    messages: [],
    endsOnText: false,
    lastAssistantId: undefined,
    pendingAsks: new Map(),
  };
  let previous: AgentMessage | undefined;
  try {
    for await (const obj of transcriptObjects(path)) {
      // Ignore future records including duplicate representations of an already recorded answer.
      if (tsOf(obj as ClaudeRecord) > cutoff) continue;
      const message = nextPlanningTurn(obj, provider, native, claude, previous);
      const pair = textClarification(previous, message, inWindow);
      if (pair) pairs.push(pair);
      previous = message;
    }
  } catch {
    return [];
  }
  for (const { askedAt, ts, question, answer } of native.answered()) {
    if (inWindow(askedAt, ts)) pairs.push({ question, answer, ts });
  }
  return pairs.sort((a, b) => a.ts - b.ts);
}

/** Chat trims whitespace and joins content parts. An exact receipt must preserve a single
 *  user text part and unwrap only the provider's outer envelope. */
function singleUserTextPart(content: unknown): string | null {
  if (!Array.isArray(content) || content.length !== 1) return null;
  const [part] = content;
  return part?.type === "text" && typeof part.text === "string" ? part.text : null;
}

function receiptText(obj: object, provider: AgentProvider): string | null {
  if (!isOperatorTurn(obj, provider)) return null;
  if (provider === "codex") {
    const p = (obj as CodexRecord).payload!;
    const text = p.type === "user_message" ? p.message : singleUserTextPart(p.item?.content);
    return typeof text === "string" ? stripCodexLaunchMarker(text) : null;
  }
  const content = (obj as ClaudeRecord).message?.content;
  const text = typeof content === "string" ? content : singleUserTextPart(content);
  if (text === null) return null;
  const paste =
    /^\n*<pasted_content id="([^"\n]+)">\n([\s\S]*)\n<\/pasted_content(?: id="\1")?>\n*$/.exec(
      text,
    );
  return paste?.[2] ?? text;
}

export async function hasPlanDeliveryReceipt(
  path: string,
  provider: AgentProvider,
  text: string,
  since: number,
): Promise<boolean> {
  try {
    for await (const o of transcriptObjects(path)) {
      const ts = tsOf(o as ClaudeRecord);
      if (ts > 0 && ts >= since && receiptText(o, provider) === text) return true;
    }
  } catch {
    // best-effort: a missing or unreadable transcript gives no evidence of receipt.
  }
  return false;
}

function messagesCoverage(
  tail: { sourceBytes: number; readBytes: number; whole: boolean },
  kept: number,
  limit: number,
): NonNullable<SessionMessages["coverage"]> {
  return {
    complete: tail.whole && kept <= limit,
    sourceBytes: tail.sourceBytes,
    readBytes: tail.readBytes,
    omittedMessages: Math.max(0, kept - limit),
  };
}

function visibleMessages(kept: AgentMessage[], limit: number, whole: boolean): AgentMessage[] {
  if (limit <= 0) return [];
  const messages = kept.slice(-limit).map(withSteer);
  // Mark the initial operator prompt when the transcript's start is still in view.
  const first = messages[0];
  if (whole && kept.length <= limit && first?.role === "user" && !first.steer && !first.compaction)
    messages[0] = { ...first, initial: true };
  return messages;
}

async function chatQuestionHistory(
  q: MessagesQuery,
  totalMessages: number,
  firstMessageAt: number | undefined,
  loadAnswers?: () => Promise<CodexRecordedAnswer[]>,
): Promise<AnsweredQuestion[] | undefined> {
  if (!loadAnswers || !q.includeUser || q.limit <= 0) return;
  const oldest = totalMessages >= q.limit ? (firstMessageAt ?? 0) : 0;
  return (await loadAnswers())
    .filter(({ answer, ts }) => answer.length && ts >= oldest)
    .sort((a, b) => a.ts - b.ts)
    .slice(-q.limit)
    .map(({ id, index, question, answer, ts }) => ({
      id: JSON.stringify([id, index]),
      question,
      answer,
      ts,
    }));
}

/**
 * Read a session's transcript at `path` (resolved by the caller — the server owns the per-provider
 * path ladder) and answer its messages and open question. Never throws: an unreadable file reads
 * as `file-missing`.
 */
export async function sessionMessages(
  s: { status: SessionStatus; agentProvider?: AgentProvider | null },
  path: string | null,
  q: MessagesQuery,
  pendingAsks: PendingAsk[] = [],
  loadAnswers?: () => Promise<CodexRecordedAnswer[]>,
): Promise<SessionMessages> {
  if (!path) return unavailable("no-transcript");
  const tail = await readMessagesWindow(s.agentProvider, path, q);
  if (!tail) return unavailable("file-missing");
  const { objs, parsed, whole } = tail;
  const structured = pendingAsks
    .flatMap((ask) => ask.questions.map((q) => q.question))
    .join("\n\n");
  const native = q.handoff
    ? handoffNativeContext(objs, s.agentProvider)
    : { answers: [], question: null };
  const question =
    structured || native.question || (q.handoff || AT_REST.has(s.status) ? parsed.question : null);
  const kept = keptMessages(parsed, q);
  const messages = visibleMessages(kept, q.limit, whole);
  const first = messages[0];
  messages.push(...native.answers);
  const result: SessionMessages = {
    messages,
    awaitingInput: question !== null,
    pendingQuestion: question,
    unavailable: null,
    coverage: messagesCoverage(tail, kept.length, q.limit),
  };
  const answers = await chatQuestionHistory(q, kept.length, first?.ts, loadAnswers);
  if (answers) result.answeredQuestions = answers;
  if (q.includeTools) {
    const oldest = messages.length < kept.length ? (messages[0]?.ts ?? Infinity) : null;
    result.tools = windowTools(objs, s.agentProvider, oldest);
  }
  return result;
}
