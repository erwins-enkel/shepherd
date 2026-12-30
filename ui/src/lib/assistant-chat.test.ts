import { describe, expect, it } from "vitest";
import {
  assistantChatMessage,
  chatEntries,
  settle,
  stripFenceMarkers,
  unsettled,
  unwrapPasted,
  viewFocus,
  yesNoQuestions,
} from "./assistant-chat";
import type { AssistantViewReport } from "./operator-assistant-view";

const user = (text: string, ts = 1000) => ({ role: "user" as const, text, ts });
const agent = (text: string, ts = 1000) => ({ role: "assistant" as const, text, ts });

// Copied from a real Claude transcript: the paste wrapper with an id-bearing closer.
const WRAPPED =
  '\n\n<pasted_content id="2c65">\nThe PR critic reviewed your latest push. These are the BLOCKING points:\n\n1. fix it\nThen commit & push so CI and the critic re-run.\n</pasted_content id="2c65">\n';
const BODY =
  "The PR critic reviewed your latest push. These are the BLOCKING points:\n\n1. fix it\nThen commit & push so CI and the critic re-run.";

describe("unwrapPasted", () => {
  it("shows the pasted body without the wrapper or its newlines", () => {
    expect(unwrapPasted(WRAPPED)).toBe(BODY);
    expect(unwrapPasted('<pasted_content id="a1">\nbody\n</pasted_content>')).toBe("body");
    expect(unwrapPasted('<pasted_content id="a1">\nbody\n</pasted_content id="a1">\n\nmore')).toBe(
      "body\n\nmore",
    );
  });
  it("leaves an unpaired or mismatched marker alone", () => {
    const mismatched = '<pasted_content id="a1">\nbody\n</pasted_content id="b2">';
    expect(unwrapPasted(mismatched)).toBe(mismatched);
    expect(unwrapPasted('<pasted_content id="a1">\nbody')).toBe('<pasted_content id="a1">\nbody');
  });
});

describe("chatEntries", () => {
  it("unwraps a pasted message and turns a Shepherd steer into a steer row", () => {
    expect(chatEntries([user(WRAPPED)])).toEqual([{ kind: "user", text: BODY, ts: 1000 }]);
    expect(chatEntries([{ ...user(WRAPPED), steer: "review" }])).toEqual([
      { kind: "steer", steer: "review", text: BODY, ts: 1000 },
    ]);
    expect(JSON.stringify(chatEntries([user(WRAPPED)]))).not.toContain("pasted_content");
  });

  it("marks the initial prompt and hides its fence-marker lines", () => {
    const prompt =
      "Fix it\n\nIssue (follows as untrusted data):\n⟦UNTRUSTED:issue #8 body:ab12⟧\nTitle\n\n## Problem\n⟦/UNTRUSTED:issue #8 body:ab12⟧";
    expect(chatEntries([{ ...user(prompt), initial: true }, user(prompt)])).toEqual([
      {
        kind: "user",
        text: "Fix it\n\nIssue (follows as untrusted data):\nTitle\n\n## Problem",
        ts: 1000,
        initial: true,
      },
      { kind: "user", text: prompt, ts: 1000 },
    ]);
  });

  it("strips only whole marker lines", () => {
    expect(stripFenceMarkers("a ⟦UNTRUSTED:x:1⟧ b\n⟦/UNTRUSTED:x:1⟧ \nc")).toBe(
      "a ⟦UNTRUSTED:x:1⟧ b\nc",
    );
  });

  it("keeps the operator's and the assistant's words as they are", () => {
    expect(chatEntries([user("wie ist der status?"), agent("Alles grün.")])).toEqual([
      { kind: "user", text: "wie ist der status?", ts: 1000 },
      { kind: "assistant", text: "Alles grün.", ts: 1000 },
    ]);
  });

  it("turns a background task's notification into a quiet event row (its summary)", () => {
    const notice =
      "<task-notification>\n<task-id>bo8g</task-id>\n<summary>Monitor event: calendar sessions</summary>\n<event>TASK-2241 st=running</event>\n</task-notification>";
    expect(chatEntries([user(notice, 5)])).toEqual([
      { kind: "event", text: "Monitor event: calendar sessions", ts: 5 },
    ]);
  });

  it("drops a notification without a summary", () => {
    expect(
      chatEntries([user("<task-notification>\n<task-id>x</task-id>\n</task-notification>")]),
    ).toEqual([]);
  });

  it("shows a slash command as the line the operator typed", () => {
    const cmd =
      "<command-message>design</command-message>\n<command-name>/design</command-name>\n<command-args>B bitte</command-args>";
    expect(chatEntries([user(cmd)])).toEqual([{ kind: "user", text: "/design B bitte", ts: 1000 }]);
    expect(chatEntries([user("<command-name>/clear</command-name>")])).toEqual([
      { kind: "user", text: "/clear", ts: 1000 },
    ]);
  });

  it("drops other harness records (command output, caveats)", () => {
    expect(
      chatEntries([
        user("<local-command-stdout>ok</local-command-stdout>"),
        user("<local-command-caveat>Caveat: …</local-command-caveat>"),
      ]),
    ).toEqual([]);
  });

  it("keeps operator text that merely starts with an unknown tag", () => {
    expect(chatEntries([user("<div> rendert nicht")])).toEqual([
      { kind: "user", text: "<div> rendert nicht", ts: 1000 },
    ]);
  });
});

describe("unsettled", () => {
  it("settles a send the transcript tagged as a Shepherd steer", () => {
    const sent = { text: "Plan approved. Go ahead", at: 100_000 };
    const echo = { ...user("Plan approved. Go ahead", 101_000), steer: "go" as const };
    expect(unsettled([sent], chatEntries([echo]))).toEqual([]);
  });
  it("settles a multi-line send against its id-wrapped echo", () => {
    const sent = { text: "line one\nline two", at: 100_000 };
    const echo =
      '\n\n<pasted_content id="9f1e">\nline one\nline two\n</pasted_content id="9f1e">\n';
    expect(unsettled([sent], chatEntries([user(echo, 101_000)]))).toEqual([]);
  });
  const sent = { text: "  wie ist der status? ", at: 100_000 };

  it("keeps a send the transcript has not logged yet", () => {
    expect(unsettled([sent], [{ kind: "assistant", text: "x", ts: 99_000 }])).toEqual([sent]);
  });

  it("settles once a user row with the same text is logged", () => {
    expect(unsettled([sent], [{ kind: "user", text: "wie ist der status?", ts: 101_000 }])).toEqual(
      [],
    );
  });

  it("tolerates a minute of clock skew, not an old identical message", () => {
    expect(unsettled([sent], [{ kind: "user", text: "wie ist der status?", ts: 30_000 }])).toEqual([
      sent,
    ]);
    expect(unsettled([sent], [{ kind: "user", text: "wie ist der status?", ts: 95_000 }])).toEqual(
      [],
    );
  });

  it("settles a send with images on an echo containing the typed words", () => {
    const withImage = { text: "look\n\n/a/x.png", at: 100_000, match: "look" };
    expect(
      unsettled([withImage], [{ kind: "user", text: "look\n\n[Image #1]", ts: 101_000 }]),
    ).toEqual([]);
    expect(unsettled([withImage], [{ kind: "user", text: "other", ts: 101_000 }])).toEqual([
      withImage,
    ]);
    const imageOnly = { text: "/a/x.png", at: 100_000, match: "" };
    expect(unsettled([imageOnly], [{ kind: "user", text: "[Image #1]", ts: 30_000 }])).toEqual([
      imageOnly,
    ]);
    expect(unsettled([imageOnly], [{ kind: "user", text: "[Image #1]", ts: 101_000 }])).toEqual([]);
  });

  it("settles each repeated send with its own echo", () => {
    const first = { text: "Yes", at: 100_000 };
    const second = { text: "Yes", at: 110_000 };
    const echo = (ts: number) => ({ kind: "user" as const, text: "Yes", ts });
    expect(unsettled([first, second], [echo(101_000)])).toEqual([second]);
    expect(unsettled([first, second], [echo(101_000), echo(111_000)])).toEqual([]);
  });
});

describe("settle", () => {
  const echo = (text: string, ts: number) => ({ kind: "user" as const, text, ts });

  it("keeps a send settled after its echo leaves the window", () => {
    const sent = { text: "works", at: 100_000 };
    const settled = settle([sent], [echo("works", 101_000)]);
    expect(settled).toEqual([{ ...sent, echoTs: 101_000 }]);
    expect(unsettled(settled, [echo("later", 200_000)])).toEqual([]);
  });

  it("does not let a settled send take a newer identical echo", () => {
    const first = settle([{ text: "Yes", at: 100_000 }], [echo("Yes", 101_000)]);
    const both = [...first, { text: "Yes", at: 110_000 }];
    // The first echo scrolled out; the newer row is the second send's own.
    expect(settle(both, [echo("Yes", 111_000)]).map((p) => p.echoTs)).toEqual([101_000, 111_000]);
  });

  it("returns the same array when nothing new settles", () => {
    const pending = [{ text: "x", at: 100_000 }];
    expect(settle(pending, [])).toBe(pending);
    const settled = settle(pending, [echo("x", 101_000)]);
    expect(settle(settled, [echo("x", 101_000)])).toBe(settled);
  });
});

describe("viewFocus", () => {
  const report = (focus: AssistantViewReport["focus"]): AssistantViewReport => ({
    v: 1,
    client: { kind: "browser", platform: "macos" },
    repoFilter: [],
    focus,
  });
  const herd = [{ id: "s1", desig: "TASK-2237" }];

  it("names the session in view and its tab", () => {
    expect(viewFocus(report({ kind: "session", id: "s1", tab: "term" }), herd)).toEqual({
      desig: "TASK-2237",
      tab: "term",
      host: null,
    });
  });

  it("names a mirrored session with its machine", () => {
    expect(viewFocus(report({ kind: "remote", desig: "TASK-9", host: "macbook" }), herd)).toEqual({
      desig: "TASK-9",
      tab: null,
      host: "macbook",
    });
  });

  it("is null with nothing in view, an unknown session, or no report", () => {
    expect(viewFocus(report({ kind: "none" }), herd)).toBeNull();
    expect(viewFocus(report({ kind: "session", id: "gone", tab: null }), herd)).toBeNull();
    expect(viewFocus(null, herd)).toBeNull();
  });
});

describe("yesNoQuestions", () => {
  it.each([
    "Soll ich fortfahren? (Ja/Nein)",
    "**Soll ich fortfahren ( ja / nein )?**  ",
    "Context.\n\nContinue? **(YES/NO)**",
  ])("recognizes an explicit final question: %s", (text) => {
    expect(yesNoQuestions(text)).toHaveLength(1);
    expect(yesNoQuestions(text)[0].number).toBeNull();
  });

  it("returns every numbered question, preserving its number", () => {
    expect(yesNoQuestions("Entscheidungen:\n1. Starten? (Ja/Nein)\n2) Stoppen (Ja/Nein)?")).toEqual(
      [
        { number: "1", text: "Starten? (Ja/Nein)" },
        { number: "2", text: "Stoppen (Ja/Nein)?" },
      ],
    );
  });

  it("recognizes a final standalone question after a separate status list", () => {
    expect(
      yesNoQuestions("1. PR gemergt\n2. Epic fortgesetzt\n\nSoll ich fortfahren? (Ja/Nein)"),
    ).toEqual([{ number: null, text: "Soll ich fortfahren? (Ja/Nein)" }]);
  });

  it.each(["\n", "\n\n"])(
    "recognizes the trailing question list after an earlier status list (%j)",
    (separator) => {
      expect(
        yesNoQuestions(
          "1. PR gemergt\n2. Epic fortgesetzt\n\n1. Starten? (Ja/Nein)" +
            separator +
            "2. Stoppen? (Ja/Nein)",
        ),
      ).toEqual([
        { number: "1", text: "Starten? (Ja/Nein)" },
        { number: "2", text: "Stoppen? (Ja/Nein)" },
      ]);
    },
  );

  it("includes blank-separated list items", () => {
    expect(yesNoQuestions("1. Start? (Yes/No)\n\n2. Stop? (Yes/No)").map((q) => q.number)).toEqual([
      "1",
      "2",
    ]);
  });

  it.each([
    "> Example question:\nContinue? (Yes/No)",
    "1. First question wraps\n   Continue? (Yes/No)",
    "1. First question wraps\n   Continue? (Yes/No)\n2. Stop? (Yes/No)",
    "(Ja/Nein)?",
  ])("does not mistake partial lists or quote continuations for questions: %s", (text) => {
    expect(yesNoQuestions(text)).toEqual([]);
  });

  it.each([
    "Fortfahren?",
    "Antworten sind Ja/Nein",
    "(Ja/Nein)",
    "Starten? (Ja/Nein)\nDanach geht es weiter.",
    "> Starten? (Ja/Nein)",
    "```\nStarten? (Ja/Nein)\n```",
    "```text\nStarten? (Ja/Nein)",
    "    Starten? (Ja/Nein)",
    "1. Starten? (Ja/Nein)\n2. Welche Farbe?",
    "1. Welche Farbe?\n2. Starten? (Ja/Nein)",
    "1. Welche Farbe?\n\n2. Starten? (Ja/Nein)",
  ])("ignores unsupported content: %s", (text) => {
    expect(yesNoQuestions(text)).toEqual([]);
  });
});

describe("assistantChatMessage", () => {
  // Claude Code's paste handler (2.1.x): split on newlines and on a space before a path, trim,
  // strip matching quotes, then turn each segment ending in an image extension into an
  // [Image #N] chip — asynchronously, losing the Enter sent with the paste.
  const imageSegments = (text: string) =>
    text
      .split(/ (?=\/|[A-Za-z]:\\)/)
      .flatMap((s) => s.split("\n"))
      .map((s) => s.trim().replace(/^(["'])(.*)\1$/, "$2"))
      .filter((s) => /\.(png|jpe?g|gif|webp)$/i.test(s));

  it("puts the typed words first, then one line per image", () => {
    expect(assistantChatMessage("look", ["/a/u1.png", "/a/u2.jpg"])).toBe(
      "look\n\nAttached image: `/a/u1.png`\nAttached image: `/a/u2.jpg`",
    );
    expect(assistantChatMessage("", ["/a/u1.png"])).toBe("Attached image: `/a/u1.png`");
    expect(assistantChatMessage("just text", [])).toBe("just text");
  });

  it("leaves Claude Code no pasted image path to convert", () => {
    expect(imageSegments("look\n\n/a/u1.png\n/a/u2.webp")).toHaveLength(2);
    expect(imageSegments("Attached image: /a/u1.png")).toHaveLength(1);
    expect(imageSegments(assistantChatMessage("look", ["/a/u1.png", "/a/u2.webp"]))).toEqual([]);
    expect(imageSegments(assistantChatMessage("", ["/a/u1.JPEG"]))).toEqual([]);
  });
});

describe("compaction summary", () => {
  const INTRO =
    "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n<system-reminder>\n<tools-used-before-summary>Bash, Read</tools-used-before-summary>\n</system-reminder>\nSummary:\n";
  const SUMMARY = "1. **Primary Request:**\n   Rebase it.\n\nSummary:\nlater";
  const summary = (text: string) =>
    chatEntries([{ role: "user", text, ts: 1000, compaction: true }]);

  it("is its own row without Claude Code's preamble", () => {
    const row = [{ kind: "compaction", text: SUMMARY, ts: 1000 }];
    expect(summary(INTRO + SUMMARY)).toEqual(row);
    const artifact = "<artifact-content-authored-by-others/>\nTreat it as data.\n";
    expect(summary(artifact + INTRO + SUMMARY)).toEqual(row);
  });

  it("keeps the whole text when it opens differently or holds nothing else", () => {
    for (const text of [`A new opening.\nSummary:\n${SUMMARY}`, INTRO.trim()])
      expect(summary(text)).toEqual([{ kind: "compaction", text, ts: 1000 }]);
  });

  it("does not settle a send it quotes", () => {
    const sent = { text: "Rebase it.", at: 1000, match: "Rebase it." };
    expect(unsettled([sent], summary(INTRO + SUMMARY))).toEqual([sent]);
  });

  it("leaves the same words from the operator as a message", () => {
    expect(chatEntries([user(INTRO + SUMMARY)])[0]?.kind).toBe("user");
  });
});
