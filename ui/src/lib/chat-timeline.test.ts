import { describe, expect, it } from "vitest";
import { blockCard, blockContext, chatTimeline, ledger, waitingSlots } from "./chat-timeline";
import { clock } from "./activity";
import type { ChatEntry } from "./assistant-chat";
import type { ActivityEntry, BlockReason } from "./types";

const msg = (kind: "assistant" | "user", text: string, ts: number): ChatEntry => ({
  kind,
  text,
  ts,
});
const call = (summary: string, ts: number): ActivityEntry => ({
  ts,
  tool: "Bash",
  summary,
  status: "ok",
});

describe("chatTimeline", () => {
  it("interleaves messages and tool runs by time, grouping consecutive calls", () => {
    const rows = chatTimeline(
      [msg("user", "go", 10), msg("assistant", "done", 50)],
      [call("a", 5), call("b", 20), call("c", 30), call("d", 60)],
    );
    expect(
      rows.map((r) =>
        "text" in r ? r.text : r.kind === "tools" ? r.calls.map((c) => c.summary) : r.question,
      ),
    ).toEqual([["a"], "go", ["b", "c"], "done", ["d"]]);
  });

  it("puts the message before a tool call with the same stamp", () => {
    const rows = chatTimeline([msg("assistant", "on it", 10)], [call("a", 10)]);
    expect(rows.map((r) => r.kind)).toEqual(["assistant", "tools"]);
  });

  it("keeps an unstamped message in place", () => {
    const rows = chatTimeline([msg("user", "x", 0), msg("assistant", "y", 40)], [call("a", 20)]);
    expect(rows.map((r) => r.kind)).toEqual(["user", "tools", "assistant"]);
  });

  it("keeps keys stable as rows and calls are appended", () => {
    const before = chatTimeline([msg("user", "go", 10)], [call("a", 20)]);
    const after = chatTimeline(
      [msg("user", "go", 10), msg("assistant", "ok", 40)],
      [call("a", 20), call("b", 30)],
    );
    expect(after.slice(0, 2).map((r) => r.key)).toEqual(before.map((r) => r.key));
    expect(new Set(after.map((r) => r.key)).size).toBe(after.length);
  });

  it("interleaves recorded confirmations and keys same-text answers by their native identities", () => {
    const rows = chatTimeline(
      [msg("assistant", "Before", 10), msg("assistant", "After", 30)],
      [call("before answer", 15), call("after answer", 25)],
      [
        { id: "request-1", question: "Proceed?", answer: ["Yes"], ts: 20 },
        { id: "request-2", question: "Proceed?", answer: ["No"], ts: 20 },
      ],
    );
    expect(rows.map((r) => r.kind)).toEqual([
      "assistant",
      "tools",
      "answered-question",
      "answered-question",
      "tools",
      "assistant",
    ]);
    expect(rows.slice(2, 4).map((r) => r.key)).toEqual([
      "answered:request-1",
      "answered:request-2",
    ]);
  });

  it("disambiguates rows sharing a stamp", () => {
    const rows = chatTimeline([msg("user", "a", 1), msg("user", "b", 1)]);
    expect(rows[0].key).not.toBe(rows[1].key);
  });
});

describe("waitingSlots", () => {
  const send = (text: string, after?: number) => ({ text, after });
  const rows = [{ ts: 10 }, { ts: 20 }, { ts: 0 }, { ts: 30 }];
  const texts = (slots: { text: string }[][]) => slots.map((s) => s.map((p) => p.text));

  it("puts a send above the first row written after it left", () => {
    const slots = waitingSlots(rows, [send("a", 10), send("b", 20)]);
    expect(texts(slots.before)).toEqual([[], ["a"], [], ["b"]]);
    expect(slots.tail).toEqual([]);
  });

  it("keeps a send at the end while nothing newer is logged, or with no transcript at send", () => {
    const slots = waitingSlots(rows, [send("a", 30), send("b")]);
    expect(texts(slots.before)).toEqual([[], [], [], []]);
    expect(slots.tail.map((p) => p.text)).toEqual(["a", "b"]);
  });

  it("puts a send into an empty conversation above everything logged since", () => {
    expect(texts(waitingSlots(rows, [send("a", 0)]).before)).toEqual([["a"], [], [], []]);
  });

  it("never lets an unstamped row pull a send up", () => {
    const slots = waitingSlots([{ ts: 10 }, { ts: 0 }], [send("a", 10)]);
    expect(slots.tail.map((p) => p.text)).toEqual(["a"]);
  });
});

describe("blockContext", () => {
  it("takes the lines above the option run", () => {
    const tail = [
      "● Bash(touch x)",
      "Do you want to proceed?",
      "❯ 1. Yes",
      "  2. No",
      "Esc to cancel",
    ];
    expect(blockContext({ tail })).toEqual(["● Bash(touch x)", "Do you want to proceed?"]);
  });

  it("takes the last lines when there is no option run", () => {
    const tail = ["1", "2", "3", "4", "5", "6", "7", "Overwrite? (y/n)"].map((l, i) =>
      i < 7 ? `line ${l}` : l,
    );
    expect(blockContext({ tail })).toEqual([
      "line 3",
      "line 4",
      "line 5",
      "line 6",
      "line 7",
      "Overwrite? (y/n)",
    ]);
  });

  it("prefers the question the server recovered above a tail that lost option 1", () => {
    const tail = ["Images alone must not send.", "  2. Block on Enter only", "Esc to cancel"];
    expect(blockContext({ tail, context: ["Which send rule?"] })).toEqual(["Which send rule?"]);
  });
});

describe("blockCard", () => {
  const reason = (shape: BlockReason["shape"], options: BlockReason["options"] = []) => ({
    shape,
    options,
    tail: [],
  });
  it("answers menus with options, (y/n) prompts and quota", () => {
    expect(blockCard(reason("menu", [{ label: "Yes", send: "1" }]))).toBe("menu");
    expect(blockCard(reason("yes-no"))).toBe("yes-no");
    expect(blockCard(reason("quota"))).toBe("quota");
  });
  it("leaves the rest to the composer or the Terminal", () => {
    expect(blockCard(null)).toBeNull();
    expect(blockCard(reason("menu"))).toBeNull();
    expect(blockCard(reason("awaiting-input"))).toBeNull();
    expect(blockCard(reason("stall"))).toBeNull();
  });
});

describe("ledger", () => {
  const at = (h: number, min: number, sec = 0) => new Date(2026, 9, 29, h, min, sec).getTime();

  it("shows a time only when the minute changes", () => {
    const marks = ledger([
      { kind: "assistant", ts: at(8, 9, 1) },
      { kind: "tools", ts: at(8, 9, 30) },
      { kind: "assistant", ts: at(8, 10, 2) },
    ]);
    expect(marks.map((m) => m.time)).toEqual([clock(at(8, 9, 1)), null, clock(at(8, 10, 2))]);
  });

  it("opens a turn at the operator's message or a steer, never the first row", () => {
    const marks = ledger([
      { kind: "user", ts: at(8, 9) },
      { kind: "assistant", ts: at(8, 9) },
      { kind: "event", ts: at(8, 9) },
      { kind: "tools", ts: at(8, 9) },
      { kind: "steer", ts: at(8, 9) },
      { kind: "user", ts: at(8, 9) },
    ]);
    expect(marks.map((m) => m.turn)).toEqual([false, false, false, false, true, true]);
  });

  it("opens a turn at a compaction, with its time", () => {
    const marks = ledger([
      { kind: "assistant", ts: at(8, 9) },
      { kind: "compaction", ts: at(8, 9) },
    ]);
    expect(marks[1]).toEqual({ time: clock(at(8, 9)), turn: true });
  });

  it("re-shows the time at a turn and leaves unstamped rows blank", () => {
    const marks = ledger([
      { kind: "assistant", ts: at(8, 13) },
      { kind: "steer", ts: at(8, 13) },
      { kind: "assistant", ts: 0 },
    ]);
    expect(marks.map((m) => m.time)).toEqual([clock(at(8, 13)), clock(at(8, 13)), null]);
  });
});
