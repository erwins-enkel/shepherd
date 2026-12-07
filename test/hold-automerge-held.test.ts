// #3832: an operator-owned merge-train wait code on an idle/done full-auto session's PR surfaces as
// an `automerge-held` hold, and clears once the train stops reporting it.
import { test, expect } from "bun:test";
import { HoldReasonService } from "../src/hold-service";
import { SessionStore } from "../src/store";
import { EventHub } from "../src/events";
import type { HoldReason } from "../src/types";
import type { GitState } from "../src/forge/types";
import { readFileSync } from "node:fs";
import { OPERATOR_HOLD_WAIT_CODES } from "../src/automerge-core";

function setup() {
  const store = new SessionStore(":memory:");
  const events = new EventHub();
  const mk = (name: string, repoPath = "/repo") => {
    const s = store.create({
      name,
      prompt: "x",
      repoPath,
      baseBranch: "main",
      branch: `shepherd/${name}`,
      worktreePath: `/${name}`,
      isolated: true,
      herdrSession: "default",
      herdrAgentId: `term_${name}`,
    });
    store.update(s.id, { status: "idle" });
    return s;
  };
  const a = mk("a");
  const b = mk("b");
  const other = mk("other", "/other");
  const gitState = (n: number) =>
    ({ kind: "github", state: "open", number: n, checks: "none" }) as GitState;
  const git: Record<string, GitState> = {
    [a.id]: gitState(34),
    [b.id]: gitState(35),
    [other.id]: gitState(36),
  };
  const changes: { id: string; hold: HoldReason | null }[] = [];
  const holds = new HoldReasonService({
    store,
    events,
    gitSnapshot: () => git,
    reviewSnapshot: () => ({}),
    gateSnapshot: () => ({}),
    recapSnapshot: () => ({}),
    onChange: (id, hold) => changes.push({ id, hold }),
  });
  changes.length = 0; // drop the boot seed's emissions
  const status = (repoPath: string, waiting: { sessionId: string; code: string }[]) =>
    events.emit("automerge:status", {
      repoPath,
      enabled: true,
      state: null,
      detail: null,
      sessionId: null,
      waiting,
    });
  return { store, events, holds, changes, status, a, b, other };
}

test("checks_absent on an idle session → one automerge-held hold; repeats don't re-emit", () => {
  const { holds, changes, status, a } = setup();
  status("/repo", [{ sessionId: a.id, code: "checks_absent" }]);
  status("/repo", [{ sessionId: a.id, code: "checks_absent" }]);
  expect(holds.snapshot()[a.id]).toEqual({
    code: "automerge-held",
    params: { waitCode: "checks_absent", pr: 34 },
  });
  expect(changes).toHaveLength(1);
  holds.dispose();
});

test("Shepherd-owned and already-covered codes never hold", () => {
  const { holds, status, a, b } = setup();
  status("/repo", [
    { sessionId: a.id, code: "checks_pending" },
    { sessionId: b.id, code: "manual_steps" },
  ]);
  expect(holds.snapshot()).toEqual({});
  holds.dispose();
});

test("hold clears when the code leaves waiting, and follows a changed code", () => {
  const { holds, status, a, b } = setup();
  status("/repo", [
    { sessionId: a.id, code: "checks_absent" },
    { sessionId: b.id, code: "protection_blocked" },
  ]);
  status("/repo", [{ sessionId: b.id, code: "signoff" }]);
  expect(holds.snapshot()[a.id]).toBeUndefined();
  expect(holds.snapshot()[b.id]?.params?.waitCode).toBe("signoff");
  status("/repo", []);
  expect(holds.snapshot()).toEqual({});
  holds.dispose();
});

test("another repo's status leaves this repo's hold alone", () => {
  const { holds, status, a, other } = setup();
  status("/repo", [{ sessionId: a.id, code: "checks_absent" }]);
  status("/other", [{ sessionId: other.id, code: "no_ci" }]);
  status("/other", []);
  expect(Object.keys(holds.snapshot())).toEqual([a.id]);
  holds.dispose();
});

test("running session drops the hold; archive clears it", () => {
  const { store, events, holds, changes, status, a } = setup();
  status("/repo", [{ sessionId: a.id, code: "checks_absent" }]);
  store.update(a.id, { status: "running" });
  events.emit("session:status", { id: a.id, status: "running" });
  expect(holds.snapshot()[a.id]).toBeUndefined();
  store.update(a.id, { status: "idle" });
  events.emit("session:status", { id: a.id, status: "idle" });
  expect(holds.snapshot()[a.id]?.code).toBe("automerge-held");
  events.emit("session:archived", { id: a.id });
  expect(holds.snapshot()[a.id]).toBeUndefined();
  expect(changes.at(-1)).toEqual({ id: a.id, hold: null });
  holds.dispose();
});

test("drift lock: hold codes = the UI strip's OPERATOR_CODES minus those other holds report", () => {
  // Parsed from source: importing the UI module would pull its Svelte-typed types into root tsc.
  const ui = readFileSync(new URL("../ui/src/lib/auto-merge-banner.ts", import.meta.url), "utf8");
  const body = ui.match(/const OPERATOR_CODES[^=]*=\s*new Set\(\[([^\]]*)\]\)/);
  expect(body).not.toBeNull();
  const operator = [...body![1]!.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!);
  const expected = operator.filter((c) => c !== "manual_steps" && c !== "rebase_cap");
  expect(expected.length).toBeGreaterThan(5);
  expect([...OPERATOR_HOLD_WAIT_CODES].map(String).sort()).toEqual(expected.sort());
});
