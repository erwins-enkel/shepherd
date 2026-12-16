import { test, expect, describe, mock } from "bun:test";
import { SessionService } from "../src/service";
import { config } from "../src/config";
import { hostArgvBudget, OversizedArgvError } from "../src/argv-limit";
import type { GuardedPlanDecisionStart } from "../src/herdr";
import { planDecisionService } from "./helpers/plan-decision-service";
import { SessionStore } from "../src/store";

/**
 * Ordering guarantees for the now-ASYNC steer path (issue #1567).
 *
 * A steer is two PTY writes — a bracketed paste, then a CR that submits it. When `herdr.send` was
 * synchronous these landed as an uninterruptible unit for free. Now that it is a promise, two
 * invariants must be asserted on ORDERING (when each send *starts*, relative to when the previous
 * one *resolves*), not merely on the argv each send received:
 *
 *  1. The CR is issued only after the paste send RESOLVES — a CR racing ahead of an in-flight
 *     paste submits an empty prompt and strands the pasted text on the next turn.
 *  2. Two concurrent steers to the same pane never interleave — `paste:A, paste:B, cr:A, cr:B`
 *     would submit a corrupted merge of both texts.
 *
 * Both are enforced by SessionService's steer serializer, so both are tested through the public
 * `reply()` boundary rather than by reaching into `sendSteerTo`.
 */

const PASTE_START = "\x1b[200~";

/** A steer harness whose `herdr.send` records a start/end event per call and can be held open,
 *  so a test can observe the exact interleaving of two round trips. */
function makeSvc() {
  const events: string[] = [];
  /** Resolvers for each in-flight send, keyed by the label we recorded for it. */
  const gates = new Map<string, () => void>();
  /** When set, a send matching this label parks until its gate is released. */
  let holdLabel: string | null = null;
  /** The steer whose paste went out most recently. A CR's payload is a bare "\r", so it carries no
   *  identity of its own — it belongs to the paste that preceded it. Under a hypothetical
   *  interleave the paste order alone still exposes it; this only keeps the trace readable. */
  let owner = "";

  const store = new SessionStore(":memory:");
  const svc = new SessionService({
    store,
    worktree: {},
    herdr: {
      send: async (_id: string, text: string) => {
        const isPaste = text.includes(PASTE_START);
        if (isPaste) owner = text.includes("A") ? ":A" : text.includes("B") ? ":B" : "";
        const tag = `${isPaste ? "paste" : "cr"}${owner}`;
        events.push(`${tag}:start`);
        if (holdLabel === tag) {
          await new Promise<void>((resolve) => gates.set(tag, resolve));
        }
        events.push(`${tag}:end`);
      },
      listAsync: async () => [{ terminalId: "t1", agentStatus: "idle" }],
      paneForegroundProcs: async () => ["claude"],
    },
    namer: (p: string) => p,
  } as any);

  const s = store.create({
    name: "n",
    prompt: "p",
    repoPath: "/r",
    baseBranch: "main",
    branch: "b",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t1",
  });

  return {
    svc,
    store,
    id: s.id,
    events,
    hold: (tag: string) => (holdLabel = tag),
    release: (tag: string) => gates.get(tag)!(),
  };
}

/** Let every already-queued microtask/timer callback run, so a CR that was going to race ahead
 *  has had every chance to. */
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("steer ordering (#1567)", () => {
  test("the CR send starts only AFTER the bracket-paste send resolves", async () => {
    const { svc, id, events, hold, release } = makeSvc();
    hold("paste"); // park the paste mid-flight

    const steer = svc.reply(id, "hello");
    await settle();

    // The paste is in flight and NOT yet resolved — the CR must not have been issued.
    expect(events).toEqual(["paste:start"]);

    release("paste");
    expect(await steer).toBe(true);

    expect(events).toEqual(["paste:start", "paste:end", "cr:start", "cr:end"]);
  });

  test("two concurrent steers to one pane do not interleave their paste/CR pairs", async () => {
    const { svc, id, events, hold, release } = makeSvc();
    hold("paste:A"); // hold steer A's paste open while steer B is submitted behind it

    const steerA = svc.reply(id, "A");
    await settle();
    const steerB = svc.reply(id, "B");
    await settle();

    // B must be queued behind A entirely — not slipped between A's paste and A's CR.
    expect(events).toEqual(["paste:A:start"]);

    release("paste:A");
    expect(await steerA).toBe(true);
    expect(await steerB).toBe(true);

    expect(events).toEqual([
      "paste:A:start",
      "paste:A:end",
      "cr:A:start",
      "cr:A:end",
      "paste:B:start",
      "paste:B:end",
      "cr:B:start",
      "cr:B:end",
    ]);
  });
});

test("an automatic steer queued before a usage pause is refused inside the steer lock", async () => {
  const h = makeSvc();
  h.hold("paste:A");
  const first = h.svc.reply(h.id, "A");
  await settle();
  const second = h.svc.reply(h.id, "B", { automatic: true });
  await settle();
  h.store.setUsagePause(h.id, {
    phase: "paused",
    since: 1,
    resumeAt: 2,
    stopPct: 80,
    windows: ["week"],
    stopSteerSent: false,
  });
  h.release("paste:A");
  expect(await first).toBe(true);
  expect(await second).toBe(false);
  expect(h.events.some((e) => e.includes(":B"))).toBe(false);
});

test("internal replies cannot lift a usage pause; operatorReply does", async () => {
  const h = makeSvc();
  h.store.setUsagePause(h.id, {
    phase: "paused",
    since: 1,
    resumeAt: 2,
    stopPct: 80,
    windows: ["week"],
    stopSteerSent: false,
  });
  expect(await h.svc.reply(h.id, "internal")).toBe(false);
  expect(h.store.get(h.id)?.usagePause).not.toBeNull();
  expect(await h.svc.operatorReply(h.id, "continue")).toBe(true);
  expect(h.store.get(h.id)?.usagePause).toBeNull();
  expect(h.store.usagePauseOptedOut(h.id)).toBe(true);
});

test("only the matching pause lifecycle may deliver a stop and resume message", async () => {
  const h = makeSvc();
  h.store.setUsagePause(h.id, {
    phase: "requested",
    since: 1,
    resumeAt: 2,
    stopPct: 80,
    windows: ["week"],
    stopSteerSent: false,
  });
  expect(await h.svc.usagePauseSteer(h.id, "stop", 2, "stop")).toBe(false);
  expect(await h.svc.usagePauseSteer(h.id, "stop", 1, "stop")).toBe(true);
  expect(await h.svc.usagePauseSteer(h.id, "resume", 1, "resume")).toBe(false);
  h.store.setUsagePause(h.id, { ...h.store.get(h.id)!.usagePause!, phase: "paused" });
  expect(await h.svc.usagePauseSteer(h.id, "resume", 1, "resume")).toBe(true);
  expect(h.store.get(h.id)?.usagePause?.phase).toBe("paused");
});

test("a budget stop blocks automatic resume and reply until the operator takes over", async () => {
  const h = makeSvc();
  h.store.bindScheduleBudget(h.id, "schedule", "slot", 100_000);
  h.store.setUsagePause(h.id, {
    reason: "budget",
    tokenBudget: 100_000,
    tokensUsed: 100_001,
    phase: "paused",
    since: 1,
    resumeAt: null,
    stopPct: 0,
    windows: [],
    stopSteerSent: true,
  });
  expect(await h.svc.usagePauseSteer(h.id, "resume", 1, "resume")).toBe(false);
  expect(await h.svc.reply(h.id, "automatic", { automatic: true })).toBe(false);
  expect(h.store.scheduleBudget(h.id)).not.toBeNull();
  expect(await h.svc.operatorReply(h.id, "continue")).toBe(true);
  expect(h.store.get(h.id)?.usagePause).toBeNull();
  expect(h.store.scheduleBudget(h.id)).toBeNull();
});

test.each([
  ["claude", "operator draft ä", ["claude"]],
  ["codex", "Choose one\n› selected", ["codex"]],
  ["codex", "› ", ["codex"]],
  ["codex", "", []],
  ["codex", "› ", ["bwrap"]],
] as const)(
  "a combined decision for a %s pane with %s preserves all PTY bytes",
  async (provider, composer, procs) => {
    let screen: string = composer;
    const send = mock(async (_id: string, text: string) => {
      screen += text;
    });
    const start = mock(async () => {
      throw new Error("unexpected start");
    });
    const { id, svc, store } = planDecisionService(
      {
        send,
        start,
        startPlanDecision: start,
        listAsync: async () =>
          [{ agentStatus: "idle", terminalId: "terminal", paneId: "pane" }] as never,
        readAsync: async () => screen,
        paneForegroundProcs: async () => [...procs],
      },
      provider,
    );
    store.setGoal(id, "preserve draft", "held");
    const begin = mock(() => true);
    expect(
      await svc.deliverPlanDecision(id, "thread", "combined", { isCurrent: () => true, begin }),
    ).toBe("manual");
    expect(begin).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(Buffer.from(screen)).toEqual(Buffer.from(composer));
    expect(store.get(id)?.goalState).toBe("held");
    expect(store.listSignals("/r")).toEqual([]);
    expect(svc.lastSteerAt(id)).toBeUndefined();
  },
);

test.skipIf(!Number.isFinite(hostArgvBudget()))(
  "guarded Codex resume measures the saved UTF-8 argument including its language directive",
  async () => {
    const handedOff: string[][] = [];
    let owner: string | null = null;
    let capacity = false;
    const startPlanDecision: GuardedPlanDecisionStart = async (
      _name,
      _cwd,
      argv,
      _env,
      { planDecision },
    ) => {
      // This driver is the only starter of this test thread. Reserve it before the exit/gate
      // comparison and transfer ownership synchronously with the durable claim.
      if (owner !== null || planDecision.threadId !== "thread") throw new Error("thread occupied");
      owner = "reserved";
      expect(await planDecision.check()).toBe("current");
      expect(planDecision.begin()).toBe(true);
      owner = "child";
      handedOff.push(argv);
      return { terminalId: "new-terminal" } as never;
    };
    const { svc, id } = planDecisionService(
      { planDecisionProcessEnded: async () => owner !== "child", startPlanDecision },
      "codex",
      async () => capacity,
    );
    const old = config.operatorLanguage;
    try {
      config.operatorLanguage = "de";
      const directive = svc.planDecisionText(id, "");
      expect(directive).toContain("<operator-language>");
      const bytes = hostArgvBudget() - Buffer.byteLength(directive);
      const prompt = svc.planDecisionText(
        id,
        "ä".repeat(Math.floor(bytes / 2)) + "x".repeat(bytes % 2),
      );
      expect(Buffer.byteLength(prompt)).toBe(hostArgvBudget());
      const begin = mock(() => true);
      const callbacks = { isCurrent: () => true, begin };
      expect(await svc.deliverPlanDecision(id, "thread", prompt, callbacks)).toBe("retry");
      capacity = true;
      await expect(
        svc.deliverPlanDecision(id, "thread", prompt + "x", callbacks),
      ).rejects.toBeInstanceOf(OversizedArgvError);
      expect(begin).not.toHaveBeenCalled();
      expect(handedOff).toEqual([]);
      expect(await svc.deliverPlanDecision(id, "thread", prompt, callbacks)).toBe("started");
      expect(handedOff).toHaveLength(1);
      expect(handedOff[0]!.slice(0, 3)).toEqual(["codex", "resume", "thread"]);
      expect(handedOff[0]!.at(-1)).toBe(prompt);
      expect(begin).toHaveBeenCalledTimes(1);
    } finally {
      config.operatorLanguage = old;
    }
  },
);

test.each(["E2BIG", "lost reply"] as const)(
  "a claimed Codex start failure preserves its cause (%s)",
  async (failure) => {
    const begin = mock(() => true);
    const { svc, id } = planDecisionService({
      planDecisionProcessEnded: async () => true,
      startPlanDecision: async (_name, _cwd, _argv, _env, { planDecision }) => {
        expect(await planDecision.check()).toBe("current");
        expect(planDecision.begin()).toBe(true);
        throw Object.assign(new Error(failure), { code: failure });
      },
    });
    const result = svc.deliverPlanDecision(id, "thread", "saved text", {
      isCurrent: () => true,
      begin,
    });
    if (failure === "E2BIG")
      await expect(result).rejects.toMatchObject({
        name: "OversizedArgvError",
        cause: { code: failure },
      });
    else expect(await result).toBe("uncertain");
    expect(begin).toHaveBeenCalledTimes(1);
  },
);
