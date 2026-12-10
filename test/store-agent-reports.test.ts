import { describe, expect, test } from "bun:test";
import { SessionStore } from "../src/store";

function setup() {
  const store = new SessionStore(":memory:");
  const mk = (name: string) =>
    store.create({
      name,
      prompt: "p",
      repoPath: "/repo",
      baseBranch: "main",
      branch: `shepherd/${name}`,
      worktreePath: "/repo",
      isolated: false,
      herdrSession: "h",
      herdrAgentId: `a-${name}`,
      claudeSessionId: `c-${name}`,
      model: null,
    });
  return { store, a: mk("a"), b: mk("b") };
}

const report = (store: SessionStore, sessionId: string, message: string) =>
  store.addSignal({
    repoPath: "/repo",
    sessionId,
    kind: "agent_report",
    payload: JSON.stringify({ category: "other", message }),
  });

describe("agent reports", () => {
  test("lists only the session's agent_report signals, oldest first", () => {
    const { store, a, b } = setup();
    report(store, a.id, "one");
    store.addSignal({ repoPath: "/repo", sessionId: a.id, kind: "stall", payload: "x" });
    report(store, a.id, "two");
    report(store, b.id, "other");
    const list = store.listAgentReports(a.id).map((r) => JSON.parse(r.payload).message);
    expect(list).toEqual(["one", "two"]);
    expect(store.countAgentReports(a.id)).toBe(2);
  });

  test("dismiss hides current reports; a later report shows again; count keeps history", () => {
    const { store, a } = setup();
    const first = report(store, a.id, "one");
    expect(store.dismissAgentReports(a.id, first.ts)).toBe(true);
    expect(store.listAgentReports(a.id)).toEqual([]);
    const later = report(store, a.id, "two");
    // Same-millisecond report: force it after the watermark.
    store.dismissAgentReports(a.id, later.ts - 1);
    expect(store.listAgentReports(a.id).map((r) => r.id)).toContain(later.id);
    expect(store.countAgentReports(a.id)).toBe(2);
  });

  test("dismiss of an unknown session reports false", () => {
    const { store } = setup();
    expect(store.dismissAgentReports("nope", 1)).toBe(false);
  });

  test("snapshot keys live sessions with undismissed reports", () => {
    const { store, a, b } = setup();
    report(store, a.id, "one");
    const r = report(store, b.id, "two");
    store.dismissAgentReports(b.id, r.ts);
    const snap = store.snapshotAgentReports();
    expect(Object.keys(snap)).toEqual([a.id]);
    expect(snap[a.id]!.length).toBe(1);
  });
});
