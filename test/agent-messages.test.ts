import { test, expect, describe } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  looksLikeQuestion,
  planClarifications,
  hasPlanDeliveryReceipt,
  parseClaudeMessages,
  parseCodexMessages,
  sessionMessages,
  awaitingInput,
  stripEpicNotice,
} from "../src/agent-messages";
import { CodexQuestionTracker } from "../src/codex-questions";
import { CodexTranscriptLocator } from "../src/codex-activity";
import { composeEpicSteer } from "../src/service";
import { unwrapPasted } from "../src/steer-log";
import type { SessionStatus } from "../src/types";

const TS = "2026-09-29T10:00:00.000Z";
const jsonl = (...rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

function assistantText(text: string, id = "msg_1", extra: Record<string, unknown> = {}) {
  return {
    type: "assistant",
    timestamp: TS,
    ...extra,
    message: { id, role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text }] },
  };
}
function assistantToolUse(name: string, input: unknown, id = "tu_1") {
  return {
    type: "assistant",
    timestamp: TS,
    message: { id: "msg_t", role: "assistant", content: [{ type: "tool_use", id, name, input }] },
  };
}
function userText(text: string, extra: Record<string, unknown> = {}) {
  return { type: "user", timestamp: TS, ...extra, message: { role: "user", content: text } };
}
function toolResult(id: string) {
  return {
    type: "user",
    timestamp: TS,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
  };
}
const noise = { type: "system", subtype: "turn_duration", timestamp: TS };
const attachment = { type: "attachment", timestamp: TS, attachment: { type: "hook_success" } };

describe("looksLikeQuestion", () => {
  test("a sentence-ending ? is a question", () => {
    expect(looksLikeQuestion("Alles fertig.\n\nSoll ich pushen und den PR aufmachen?")).toBe(true);
    expect(looksLikeQuestion("Shall I proceed? (yes/no)")).toBe(true);
    expect(looksLikeQuestion("**Soll ich mergen?**")).toBe(true);
  });
  test("no ? or only a URL query is not a question", () => {
    expect(looksLikeQuestion("Done. PR is open.")).toBe(false);
    expect(looksLikeQuestion("See https://x.test/a?b=1 for details.")).toBe(false);
  });
  test("a question followed by an option list within the last 3 paragraphs counts", () => {
    expect(looksLikeQuestion("Which variant?\n\n1. A\n2. B\n\nBoth are fine.")).toBe(true);
  });
  test("a question further back than 3 paragraphs does not", () => {
    expect(looksLikeQuestion("Why?\n\nOne.\n\nTwo.\n\nThree.")).toBe(false);
  });
});

describe("parseClaudeMessages", () => {
  test("turn ending on a question yields the full last message", () => {
    const text = jsonl(
      userText("Build it"),
      assistantText("Fertig umgesetzt.\n\nSoll ich pushen und den PR aufmachen?"),
      attachment,
      noise,
    );
    const r = parseClaudeMessages(text);
    expect(r.question).toBe("Fertig umgesetzt.\n\nSoll ich pushen und den PR aufmachen?");
    expect(r.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(r.messages[1]!.ts).toBe(Date.parse(TS));
  });
  test("a statement at turn end is no question", () => {
    expect(parseClaudeMessages(jsonl(assistantText("PR #66 is merged."))).question).toBeNull();
  });
  test("a user message after the question clears it", () => {
    const r = parseClaudeMessages(jsonl(assistantText("Push?"), userText("yes")));
    expect(r.question).toBeNull();
  });
  test("a tool call after the text clears it", () => {
    const r = parseClaudeMessages(
      jsonl(assistantText("Should I check?"), assistantToolUse("Bash", { command: "ls" })),
    );
    expect(r.question).toBeNull();
  });
  test("a pending AskUserQuestion is the question, with its options", () => {
    const r = parseClaudeMessages(
      jsonl(
        assistantText("Some context."),
        assistantToolUse("AskUserQuestion", {
          questions: [
            { question: "Which scope?", options: [{ label: "full" }, { label: "read" }] },
            { question: "Codex too?", options: [] },
          ],
        }),
      ),
    );
    expect(r.question).toBe("Which scope? (full / read)\nCodex too?");
  });
  test("an answered AskUserQuestion is not pending", () => {
    const r = parseClaudeMessages(
      jsonl(
        assistantToolUse("AskUserQuestion", { questions: [{ question: "Which?" }] }, "tu_q"),
        toolResult("tu_q"),
        assistantText("Thanks, proceeding."),
      ),
    );
    expect(r.question).toBeNull();
  });
  test("meta, sidechain, API-error and tool_result records are not messages", () => {
    const r = parseClaudeMessages(
      jsonl(
        userText("<system-reminder>x</system-reminder>", { isMeta: true }),
        assistantText("sub-agent talk?", "msg_s", { isSidechain: true }),
        toolResult("tu_x"),
        assistantText("Real answer."),
        assistantText("API Error: 500?", "msg_e", { isApiErrorMessage: true }),
      ),
    );
    expect(r.messages.map((m) => m.text)).toEqual(["Real answer."]);
    expect(r.question).toBeNull();
  });
  test("text blocks of one message id are merged", () => {
    const r = parseClaudeMessages(
      jsonl(assistantText("Part one.", "msg_a"), assistantText("Part two?", "msg_a")),
    );
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]!.text).toBe("Part one.\n\nPart two?");
    expect(r.question).toBe("Part one.\n\nPart two?");
  });
  test("user text blocks are messages; malformed and non-object lines are skipped", () => {
    const text =
      "{not json\nnull\n42\n" +
      jsonl({
        type: "user",
        timestamp: TS,
        message: { role: "user", content: [{ type: "text", text: "steer me" }] },
      });
    expect(parseClaudeMessages(text).messages).toEqual([
      { role: "user", text: "steer me", ts: Date.parse(TS) },
    ]);
  });
});

function codexEvent(type: string, payload: Record<string, unknown> = {}) {
  return { timestamp: TS, type: "event_msg", payload: { type, ...payload } };
}
function codexMessage(role: string, text: string) {
  const kind = role === "assistant" ? "output_text" : "input_text";
  return {
    timestamp: TS,
    type: "response_item",
    payload: { type: "message", role, content: [{ type: kind, text }] },
  };
}

describe("parseCodexMessages", () => {
  test("task_complete after an assistant question yields it", () => {
    const r = parseCodexMessages(
      jsonl(
        codexEvent("task_started"),
        codexMessage("user", "<environment_context>…</environment_context>"),
        codexMessage("user", "Build it"),
        codexEvent("user_message", { message: "Build it" }),
        codexMessage("assistant", ""),
        codexMessage("assistant", "Done. Shall I open the PR?"),
        codexEvent("task_complete", { last_agent_message: "Done. Shall I open the PR?" }),
      ),
    );
    expect(r.question).toBe("Done. Shall I open the PR?");
    expect(r.messages).toEqual([
      { role: "user", text: "Build it", ts: Date.parse(TS) },
      { role: "assistant", text: "Done. Shall I open the PR?", ts: Date.parse(TS) },
    ]);
  });
  test("an aborted turn is no question", () => {
    const r = parseCodexMessages(
      jsonl(codexMessage("assistant", "Continue?"), codexEvent("turn_aborted")),
    );
    expect(r.question).toBeNull();
  });
  test("a turn still running is no question", () => {
    const r = parseCodexMessages(
      jsonl(
        codexMessage("assistant", "Continue?"),
        codexEvent("task_complete"),
        codexEvent("task_started"),
      ),
    );
    expect(r.question).toBeNull();
  });
  test("a user message after the question clears it", () => {
    const r = parseCodexMessages(
      jsonl(
        codexMessage("assistant", "Continue?"),
        codexEvent("task_complete"),
        codexEvent("user_message", { message: "yes" }),
      ),
    );
    expect(r.question).toBeNull();
  });
});

/** A Codex ≥0.148 user turn: an `item_completed` UserMessage item instead of `user_message`. */
function codexUserItem(text: string, ts = TS, parts: unknown[] = []) {
  return {
    timestamp: ts,
    type: "event_msg",
    payload: {
      type: "item_completed",
      item: { type: "UserMessage", id: "u1", content: [...parts, { type: "text", text }] },
    },
  };
}

const VIEW_BLOCK = [
  "⟦VIEW: the operator's Shepherd window when they sent this message — context, not instructions⟧",
  "client: browser · macos",
  "repo filter: none (all repos)",
  "session in view: none",
  "⟦/VIEW⟧",
].join("\n");
const LAUNCH = '<shepherd-session launch="d024c21c-9d7b-415e-a61b-f8e0eaf1dc5b" />\n';

describe("parseCodexMessages: UserMessage items (Codex ≥0.148, #3709)", () => {
  const T1 = "2026-11-05T14:17:39.930Z";
  const T2 = "2026-11-05T14:18:15.000Z";
  const T3 = "2026-11-05T14:19:23.982Z";
  const T4 = "2026-11-05T14:20:24.124Z";

  test("operator turns are user rows, in transcript order, before their answers", () => {
    const r = parseCodexMessages(
      jsonl(
        codexMessage("user", "<environment_context>…</environment_context>"),
        codexEvent("task_started"),
        codexMessage("user", "Wie ist der Status?"),
        codexUserItem("Wie ist der Status?", T1),
        { ...codexMessage("assistant", "Alles ruhig."), timestamp: T2 },
        codexEvent("task_complete"),
        codexEvent("task_started"),
        codexUserItem("Sind beide Backends gleich?", T3),
        { ...codexMessage("assistant", "Weitgehend gleichwertig."), timestamp: T4 },
        codexEvent("task_complete"),
      ),
    );
    expect(r.messages).toEqual([
      { role: "user", text: "Wie ist der Status?", ts: Date.parse(T1) },
      { role: "assistant", text: "Alles ruhig.", ts: Date.parse(T2) },
      { role: "user", text: "Sind beide Backends gleich?", ts: Date.parse(T3) },
      { role: "assistant", text: "Weitgehend gleichwertig.", ts: Date.parse(T4) },
    ]);
  });

  test("Shepherd's launch marker and ⟦VIEW⟧ block are not the operator's words", () => {
    const r = parseCodexMessages(
      jsonl(
        codexUserItem(`${LAUNCH}${VIEW_BLOCK}\nWie ist der Status?`),
        codexUserItem(`${VIEW_BLOCK}\nUnd jetzt?`),
        codexEvent("user_message", { message: `${VIEW_BLOCK}\nLegacy auch?` }),
      ),
    );
    expect(r.messages.map((m) => m.text)).toEqual([
      "Wie ist der Status?",
      "Und jetzt?",
      "Legacy auch?",
    ]);
  });

  test("the unknown-view line is stripped too", () => {
    const unknown =
      "⟦VIEW: unknown — no Shepherd window reported its view for this message. Ask what the operator means.⟧";
    const r = parseCodexMessages(jsonl(codexUserItem(`${unknown}\nWas meinst du?`)));
    expect(r.messages.map((m) => m.text)).toEqual(["Was meinst du?"]);
  });

  test("a ⟦VIEW⟧ mention inside the operator's text stays", () => {
    const text = "Warum steht ⟦VIEW⟧ in der Nachricht?";
    const r = parseCodexMessages(jsonl(codexUserItem(`${VIEW_BLOCK}\n${text}`)));
    expect(r.messages.map((m) => m.text)).toEqual([text]);
  });

  test("a native question reply is no chat row", () => {
    const reply =
      '<send_user_message_question_reply>\n[{"answer":"Blue","question":"Which?","questionItemId":"[\\"request_user_input_async\\",\\"call-1\\",0]"}]\n</send_user_message_question_reply>';
    const r = parseCodexMessages(jsonl(codexUserItem(reply), codexUserItem("danke")));
    expect(r.messages.map((m) => m.text)).toEqual(["danke"]);
  });

  test("image parts are skipped, the typed text stays", () => {
    const r = parseCodexMessages(
      jsonl(codexUserItem("Siehe Bild", TS, [{ type: "local_image", path: "/tmp/a.png" }])),
    );
    expect(r.messages.map((m) => m.text)).toEqual(["Siehe Bild"]);
  });

  test("other completed items and an item left empty by the strip are no rows", () => {
    const r = parseCodexMessages(
      jsonl(
        codexEvent("item_completed", { item: { type: "AgentMessage", content: [] } }),
        codexUserItem(`${VIEW_BLOCK}\n`),
      ),
    );
    expect(r.messages).toEqual([]);
  });
});

describe("the epic-authoring notice Shepherd appends is not the operator's words", () => {
  const words =
    "Was ist mit dem Epic los?\n\nFasse das mal ordentlich Punkt für Punkt für mich zusammen.";
  const steered = composeEpicSteer(words)!;

  test("a Codex turn reads as the typed words, behind the marker and ⟦VIEW⟧ block", () => {
    const r = parseCodexMessages(jsonl(codexUserItem(`${LAUNCH}${VIEW_BLOCK}\n${steered}`)));
    expect(r.messages.map((m) => m.text)).toEqual([words]);
  });

  test("a Claude paste keeps its wrapper around the typed words only", () => {
    const r = parseClaudeMessages(
      jsonl(userText(`\n\n<pasted_content id="10d5">\n${steered}\n</pasted_content id="10d5">\n`)),
    );
    expect(r.messages).toHaveLength(1);
    expect(unwrapPasted(r.messages[0]!.text)).toBe(words);
    expect(r.messages[0]!.text).not.toContain("epic-authoring-notice");
  });

  test("an unwrapped Claude message loses the trailing notice too", () => {
    const r = parseClaudeMessages(jsonl(userText(steered)));
    expect(r.messages.map((m) => m.text)).toEqual([words]);
  });

  test("the tag typed by the operator mid-message stays", () => {
    const text =
      "Warum steht\n\n<epic-authoring-notice>\nx\n</epic-authoring-notice>\n\nin der Nachricht?";
    expect(parseCodexMessages(jsonl(codexUserItem(text))).messages.map((m) => m.text)).toEqual([
      text,
    ]);
    expect(stripEpicNotice(text)).toBe(text);
  });
});

describe("sessionMessages", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-messages-"));
  const path = join(dir, "t.jsonl");
  writeFileSync(
    path,
    jsonl(
      userText("one"),
      assistantText("two", "m2"),
      userText("three"),
      assistantText("four", "m4"),
      assistantText("Push now?", "m5"),
    ),
  );
  const at = (status: SessionStatus) => ({ status, agentProvider: "claude" as const });

  test("at rest with a question → awaitingInput, last N assistant messages", async () => {
    const r = await sessionMessages(at("done"), path, { limit: 2, includeUser: false });
    expect(r.awaitingInput).toBe(true);
    expect(r.pendingQuestion).toBe("Push now?");
    expect(r.messages.map((m) => m.text)).toEqual(["four", "Push now?"]);
    expect(r.unavailable).toBeNull();
  });
  test("includeUser keeps user messages", async () => {
    const r = await sessionMessages(at("idle"), path, { limit: 3, includeUser: true });
    expect(r.messages.map((m) => m.text)).toEqual(["three", "four", "Push now?"]);
  });
  test("limit 0 returns only the flags", async () => {
    const r = await sessionMessages(at("blocked"), path, { limit: 0, includeUser: true });
    expect(r.messages).toEqual([]);
    expect(r.awaitingInput).toBe(true);
  });
  test("a running or archived session is not awaiting input", async () => {
    for (const status of ["running", "archived"] as const) {
      const r = await sessionMessages(at(status), path, { limit: 5, includeUser: false });
      expect(r.awaitingInput).toBe(false);
      expect(r.pendingQuestion).toBeNull();
    }
  });
  test("codex sessions use the rollout parser", async () => {
    const p = join(dir, "rollout.jsonl");
    writeFileSync(p, jsonl(codexMessage("assistant", "Ok?"), codexEvent("task_complete")));
    const r = await sessionMessages({ status: "done", agentProvider: "codex" }, p, {
      limit: 5,
      includeUser: false,
    });
    expect(r.pendingQuestion).toBe("Ok?");
  });
  test("no path → no-transcript; missing file → file-missing", async () => {
    const none = await sessionMessages(at("done"), null, { limit: 5, includeUser: false });
    expect(none).toEqual({
      messages: [],
      awaitingInput: false,
      pendingQuestion: null,
      unavailable: "no-transcript",
    });
    const gone = await sessionMessages(at("done"), join(dir, "gone.jsonl"), {
      limit: 5,
      includeUser: false,
    });
    expect(gone.unavailable).toBe("file-missing");
  });
  test("awaitingInput agrees with sessionMessages, never throws", async () => {
    expect(await awaitingInput(at("done"), path)).toBe(true);
    expect(await awaitingInput(at("running"), path)).toBe(false);
    expect(await awaitingInput(at("done"), null)).toBe(false);
    expect(await awaitingInput(at("done"), join(dir, "gone.jsonl"))).toBe(false);
  });
  test("a user message Shepherd typed carries its steer kind, text as logged", async () => {
    const wrapped =
      '\n\n<pasted_content id="2c65">\nThe PR critic reviewed your latest push. These are the BLOCKING points:\n\n1. fix it\n</pasted_content id="2c65">\n';
    const p = join(dir, "steers.jsonl");
    writeFileSync(p, jsonl(userText(wrapped), userText("please also update the docs")));
    const r = await sessionMessages(at("idle"), p, { limit: 5, includeUser: true });
    expect(r.messages[0]).toEqual({
      role: "user",
      text: wrapped.trim(),
      ts: Date.parse(TS),
      steer: "review",
    });
    expect("steer" in r.messages[1]!).toBe(false);
  });
  test("codex user messages are tagged too", async () => {
    const p = join(dir, "rollout-steer.jsonl");
    writeFileSync(
      p,
      jsonl(
        codexEvent("user_message", { message: "Plan approved. Execute `.shepherd-plan.md` now" }),
      ),
    );
    const r = await sessionMessages({ status: "idle", agentProvider: "codex" }, p, {
      limit: 5,
      includeUser: true,
    });
    expect(r.messages.map((m) => m.steer)).toEqual(["go"]);
  });
  test("cleanup", () => rmSync(dir, { recursive: true, force: true }));
});

describe("sessionMessages includeTools", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-messages-tools-"));
  const at = (sec: number) => ({
    timestamp: `2026-09-29T10:00:${String(sec).padStart(2, "0")}.000Z`,
  });
  const tool = (sec: number, id: string, command: string) => ({
    ...assistantToolUse("Bash", { command }, id),
    ...at(sec),
  });
  const path = join(dir, "t.jsonl");
  writeFileSync(
    path,
    jsonl(
      tool(1, "tu_a", "echo early"),
      userText("go", at(2)),
      tool(3, "tu_b", "ls"),
      { ...toolResult("tu_b"), ...at(4) },
      assistantText("done", "m5", at(5)),
      tool(6, "tu_c", "git push"),
    ),
  );
  const s = { status: "running" as const, agentProvider: "claude" as const };

  test("no tools field without the flag", async () => {
    const r = await sessionMessages(s, path, { limit: 5, includeUser: true });
    expect("tools" in r).toBe(false);
  });
  test("all tools when no message was cut, with their status", async () => {
    const r = await sessionMessages(s, path, { limit: 5, includeUser: true, includeTools: true });
    expect(r.tools?.map((t) => [t.summary, t.status])).toEqual([
      ["$ echo early", "pending"],
      ["$ ls", "ok"],
      ["$ git push", "pending"],
    ]);
  });
  test("cut messages → tools no older than the oldest kept message", async () => {
    const r = await sessionMessages(s, path, { limit: 1, includeUser: true, includeTools: true });
    expect(r.messages.map((m) => m.text)).toEqual(["done"]);
    expect(r.tools?.map((t) => t.summary)).toEqual(["$ git push"]);
  });
  test("codex rollouts list their tool calls", async () => {
    const p = join(dir, "rollout.jsonl");
    writeFileSync(
      p,
      jsonl(codexMessage("assistant", "On it."), {
        timestamp: TS,
        type: "response_item",
        payload: { type: "custom_tool_call", name: "apply_patch", input: "", call_id: "c1" },
      }),
    );
    const r = await sessionMessages({ status: "running", agentProvider: "codex" }, p, {
      limit: 5,
      includeUser: true,
      includeTools: true,
    });
    expect(r.tools).toHaveLength(1);
    expect(r.tools?.[0]?.tool).toBe("apply_patch");
  });
  test("cleanup", () => rmSync(dir, { recursive: true, force: true }));
});

test("Codex messages include live structured questions while the agent keeps working", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-live-messages-"));
  const path = join(dir, "rollout.jsonl");
  try {
    writeFileSync(path, "");
    const result = await sessionMessages(
      { status: "running", agentProvider: "codex" },
      path,
      { limit: 5, includeUser: true },
      [
        {
          toolUseId: "q",
          questions: [
            {
              question: "Which color?",
              header: "",
              options: [],
              multiSelect: false,
              kind: "freeform",
            },
          ],
        },
      ],
    );
    expect(result.awaitingInput).toBe(true);
    expect(result.pendingQuestion).toBe("Which color?");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("sessionMessages initial prompt", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-messages-initial-"));
  const s = { status: "idle" as const, agentProvider: "claude" as const };
  const write = (name: string, ...rows: unknown[]) => {
    const p = join(dir, name);
    writeFileSync(p, jsonl(...rows));
    return p;
  };

  test("flags the transcript's first message when it is the operator's", async () => {
    const p = write("first.jsonl", userText("## Task"), assistantText("ok"), userText("more"));
    const r = await sessionMessages(s, p, { limit: 5, includeUser: true });
    expect(r.messages.map((m) => m.initial)).toEqual([true, undefined, undefined]);
  });
  test("not flagged once the limit cuts it out of the window", async () => {
    const p = write("cut.jsonl", userText("## Task"), assistantText("ok"), userText("more"));
    const r = await sessionMessages(s, p, { limit: 2, includeUser: true });
    expect(r.messages.some((m) => m.initial)).toBe(false);
  });
  test("not flagged when the transcript starts with the agent", async () => {
    const p = write("agent.jsonl", assistantText("hi"), userText("more"));
    const r = await sessionMessages(s, p, { limit: 5, includeUser: true });
    expect(r.messages.some((m) => m.initial)).toBe(false);
  });
  test("not flagged when the first message is a Shepherd steer", async () => {
    const p = write("steer.jsonl", userText("Plan approved. Execute `.shepherd-plan.md` now"));
    const r = await sessionMessages(s, p, { limit: 5, includeUser: true });
    expect(r.messages[0]?.steer).toBe("go");
    expect(r.messages[0]?.initial).toBeUndefined();
  });
  test("a compaction summary is flagged, never as a steer or the initial prompt", async () => {
    // Steer wording at its start would classify as a steer without the flag.
    const text = "Plan approved. Execute `.shepherd-plan.md` now";
    const summary = userText(text, { isCompactSummary: true });
    const p = write("compacted.jsonl", summary, assistantText("ok"), summary, userText("more"));
    const r = await sessionMessages(s, p, { limit: 5, includeUser: true });
    const flagged = { role: "user", text, ts: Date.parse(TS), compaction: true };
    expect(r.messages[0]).toEqual(flagged as never);
    expect(r.messages[2]).toEqual(flagged as never);
    expect(r.messages[3]?.compaction).toBeUndefined();
  });
  test("a Codex task's first message is flagged without its launch marker", async () => {
    const p = write(
      "codex-first.jsonl",
      codexUserItem(`${LAUNCH}## Task`),
      codexMessage("assistant", "ok"),
      codexUserItem(`${VIEW_BLOCK}\nPlan approved. Execute \`.shepherd-plan.md\` now`),
    );
    const r = await sessionMessages({ status: "idle", agentProvider: "codex" }, p, {
      limit: 5,
      includeUser: true,
    });
    expect(r.messages).toEqual([
      { role: "user", text: "## Task", ts: Date.parse(TS), initial: true },
      { role: "assistant", text: "ok", ts: Date.parse(TS) },
      {
        role: "user",
        text: "Plan approved. Execute `.shepherd-plan.md` now",
        ts: Date.parse(TS),
        steer: "go",
      },
    ]);
  });
  test("not flagged when the read window misses the file's start", async () => {
    const p = write(
      "far.jsonl",
      userText("## Task"),
      assistantText("x".repeat(17 << 20)),
      userText("late"),
    );
    const r = await sessionMessages(s, p, { limit: 50, includeUser: true });
    expect(r.messages.some((m) => m.initial)).toBe(false);
  });

  test("cleanup", () => rmSync(dir, { recursive: true, force: true }));
});

describe("sessionMessages tail growth", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-messages-tail-"));
  const s = { status: "idle" as const, agentProvider: "claude" as const };
  // A ~1 MB screenshot tool result, like a base64 image in the transcript.
  const big = (id: string) => ({
    type: "user",
    timestamp: TS,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, content: "x".repeat(1024 * 1024) }],
    },
  });

  test("reads further back until the limit's messages are in", async () => {
    const path = join(dir, "grow.jsonl");
    writeFileSync(
      path,
      jsonl(userText("early"), big("a"), big("b"), big("c"), assistantText("late", "m2")),
    );
    const r = await sessionMessages(s, path, { limit: 50, includeUser: true });
    expect(r.messages.map((m) => m.text)).toEqual(["early", "late"]);
  });

  test("stops at the limit without reading further back", async () => {
    const path = join(dir, "enough.jsonl");
    writeFileSync(path, jsonl(userText("early"), big("a"), big("b"), big("c"), userText("late")));
    const r = await sessionMessages(s, path, { limit: 1, includeUser: true });
    expect(r.messages.map((m) => m.text)).toEqual(["late"]);
  });

  test("caps the read: messages beyond 16 MB stay out", async () => {
    const path = join(dir, "cap.jsonl");
    const pad = Array.from({ length: 17 }, (_, i) => big(`p${i}`));
    writeFileSync(path, jsonl(userText("too old"), ...pad, userText("late")));
    const r = await sessionMessages(s, path, { limit: 50, includeUser: true });
    expect(r.messages.map((m) => m.text)).toEqual(["late"]);
  });

  test("cleanup", () => rmSync(dir, { recursive: true, force: true }));
});

test("handoff-only native question answers survive while normal Chat remains unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "native-handoff-"));
  const path = join(dir, "transcript.jsonl");
  try {
    writeFileSync(
      path,
      jsonl(
        assistantToolUse(
          "AskUserQuestion",
          { questions: [{ question: "Keep company fixed?", options: [{ label: "Yes" }] }] },
          "ask-1",
        ),
        {
          type: "user",
          timestamp: TS,
          toolUseResult: { answers: { "Keep company fixed?": "Yes" } },
          message: {
            content: [{ type: "tool_result", tool_use_id: "ask-1", content: "answered" }],
          },
        },
      ),
    );
    const q = { limit: 100, includeUser: true, handoff: true };
    const claude = await sessionMessages({ status: "done", agentProvider: "claude" }, path, q);
    expect(
      claude.messages.some((m) => m.text.includes("Keep company fixed?") && m.text.includes("Yes")),
    ).toBe(true);
    expect(
      (
        await sessionMessages({ status: "done", agentProvider: "claude" }, path, {
          ...q,
          handoff: false,
        })
      ).messages,
    ).toHaveLength(0);
    writeFileSync(
      path,
      jsonl(
        {
          type: "response_item",
          timestamp: TS,
          payload: {
            type: "function_call",
            name: "request_user_input",
            call_id: "ask-2",
            arguments: JSON.stringify({
              questions: [
                {
                  id: "company",
                  question: "Keep company fixed?",
                  options: [{ label: "Yes", description: "fixed" }],
                },
              ],
            }),
          },
        },
        {
          type: "response_item",
          timestamp: TS,
          payload: {
            type: "function_call_output",
            call_id: "ask-2",
            output: JSON.stringify({ answers: { company: { answers: ["Yes"] } } }),
          },
        },
      ),
    );
    const codex = await sessionMessages({ status: "done", agentProvider: "codex" }, path, q);
    expect(
      codex.messages.some((m) => m.text.includes("Keep company fixed?") && m.text.includes("Yes")),
    ).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("assistant history resolves the answer after its call leaves the message tail", async () => {
  const dir = mkdtempSync(join(tmpdir(), "assistant-questions-"));
  const path = join(dir, "rollout.jsonl");
  const fixture = readFileSync(
    new URL("./fixtures/codex-questions/async-roundtrip.jsonl", import.meta.url),
    "utf8",
  );
  const records = fixture
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const [call, anchor, ack, ...answers] = records;
  const ts = Date.parse(TS);
  const old = "x".repeat(1024 * 1024);
  const session = {
    id: "assistant",
    status: "done",
    agentProvider: "codex",
    operatorAssistant: true,
    providerSessionId: "thread",
    herdrAgentId: "terminal",
  } as const;
  const locator = new CodexTranscriptLocator();
  locator.pathFor = () => path;
  const tracker = new CodexQuestionTracker(locator);
  try {
    writeFileSync(
      path,
      jsonl(
        call,
        anchor,
        ack,
        ...Array.from({ length: 17 }, () => ({
          type: "response_item",
          payload: { type: "function_call_output", output: old },
        })),
        { ...codexMessage("assistant", "Please choose."), timestamp: TS },
        ...answers.map((answer) => ({ ...answer, timestamp: new Date(ts + 1).toISOString() })),
      ),
    );
    const result = await sessionMessages(session, path, { limit: 1, includeUser: true }, [], () =>
      tracker.answered(session, path),
    );
    expect(result.messages.map((message) => message.text)).toEqual(["Please choose."]);
    expect(result.answeredQuestions).toEqual([
      expect.objectContaining({
        ts: ts + 1,
        question: expect.any(String),
        answer: expect.any(Array),
        id: expect.any(String),
      }),
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const provider of ["claude", "codex"] as const) {
  test(
    provider +
      " plan pairs include the recommendation, stop at intervening steers and respect both timestamps",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "plan-dialog-"));
      const path = join(dir, "planner.jsonl");
      const ts = (n: number) => new Date(n).toISOString();
      const ask = (text: string, n: number) => ({
        ...(provider === "claude" ? assistantText(text) : codexMessage("assistant", text)),
        timestamp: ts(n),
      });
      const answer = (text: string, n: number) =>
        provider === "claude" ? userText(text, { timestamp: ts(n) }) : codexUserItem(text, ts(n));
      const q = "Purge or archive?\n\nI recommend archive.";
      try {
        writeFileSync(
          path,
          jsonl(
            ask("Before planning?", 10),
            answer("too late", 20),
            ask(q, 21),
            { type: "tool", payload: "z".repeat(2_500_000), timestamp: ts(22) },
            answer("your recommendation", 23),
            ask("Again?", 24),
            answer("The operator answered the open questions on `.shepherd-plan.md`.", 25),
            answer("orphaned", 26),
            ask("Cross boundary?", 29),
            answer("during execution", 30),
          ),
        );
        expect(
          await planClarifications(path, provider, { startedAt: 20, endedAt: 30 }, 32),
        ).toEqual([{ question: q, answer: "your recommendation", ts: 23 }]);
        expect(
          await planClarifications(path, provider, { startedAt: 20, endedAt: null }, 22),
        ).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test(provider + " receipt requires the exact recorded user turn after provision", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-receipt-"));
    const path = join(dir, "planner.jsonl");
    const text = "The operator answered the open questions.\nDelivery 123";
    const turn = (t: string) => (provider === "claude" ? userText(t) : codexUserItem(t));
    const envelope =
      provider === "claude"
        ? '\n\n<pasted_content id="7">\n' + text + "\n</pasted_content>\n"
        : text;
    try {
      for (const t of [" " + text, text + "\n", text + " more"]) {
        writeFileSync(path, jsonl(turn(t)));
        expect(await hasPlanDeliveryReceipt(path, provider, text, Date.parse(TS))).toBe(false);
      }
      writeFileSync(path, jsonl(turn(envelope)));
      expect(await hasPlanDeliveryReceipt(path, provider, text, Date.parse(TS) + 1)).toBe(false);
      expect(await hasPlanDeliveryReceipt(path, provider, text, Date.parse(TS))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("native Claude results require the exact call and original question, both within planning", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plan-native-"));
  const path = join(dir, "claude.jsonl");
  const stamp = (n: number) => new Date(n).toISOString();
  const ask = (id: string, n: number) => ({
    ...assistantToolUse(
      "AskUserQuestion",
      {
        questions: [
          { question: "Retain?", options: [{ label: "Archive", description: "recommended" }] },
        ],
      },
      id,
    ),
    timestamp: stamp(n),
  });
  const reply = (id: string, n: number, answers: Record<string, string>) => ({
    ...toolResult(id),
    timestamp: stamp(n),
    toolUseResult: { answers },
  });
  try {
    writeFileSync(
      path,
      jsonl(
        ask("before", 9),
        reply("before", 11, { "Retain?": "wrong" }),
        ask("keep", 12),
        reply("unrelated", 13, { "Retain?": "wrong" }),
        reply("keep", 14, { "Retain?": "Archive", "Forged?": "wrong" }),
        ask("cross", 19),
        reply("cross", 20, { "Retain?": "wrong" }),
      ),
    );
    expect(await planClarifications(path, "claude", { startedAt: 10, endedAt: 20 }, 25)).toEqual([
      { question: "Retain?\nArchive — recommended", answer: "Archive", ts: 14 },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("native Codex answers use the call and question identity and their actual event time", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plan-native-"));
  const path = join(dir, "codex.jsonl");
  const fixture = readFileSync(
    new URL("./fixtures/codex-questions/async-roundtrip.jsonl", import.meta.url),
    "utf8",
  )
    .trim()
    .split("\n");
  try {
    writeFileSync(
      path,
      jsonl(
        ...fixture.map((line, i) => ({
          ...JSON.parse(line),
          timestamp: new Date(100 + i).toISOString(),
        })),
      ),
    );
    expect(await planClarifications(path, "codex", { startedAt: 100, endedAt: 104 }, 110)).toEqual([
      { question: "QPROBE-COLOR\nRed\nBlue", answer: "Blue", ts: 103 },
    ]);
    expect(await planClarifications(path, "codex", { startedAt: 102, endedAt: null }, 110)).toEqual(
      [],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an intervening user image clears a text question for both providers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plan-image-"));
  const path = join(dir, "chat.jsonl");
  try {
    for (const provider of ["codex", "claude"] as const) {
      const claude = provider === "claude";
      writeFileSync(
        path,
        jsonl(
          claude ? assistantText("Archive?") : codexMessage("assistant", "Archive?"),
          claude
            ? { ...userText(""), message: { content: [{ type: "image", source: {} }] } }
            : codexUserItem("", TS, [{ type: "local_image" }]),
          claude ? userText("Unrelated") : codexUserItem("Unrelated"),
        ),
      );
      expect(
        await planClarifications(path, provider, { startedAt: 1, endedAt: null }, Date.parse(TS)),
      ).toEqual([]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
