// #3165: the poller carries the PreToolUse(AskUserQuestion) dialog on the announced block as
// `ask`, re-emits on ask arrival / end, and exposes it only while a block is announced.
// #2779: the same for ExitPlanMode's `plan`, plus the PreToolUse early block edge.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionStore } from "../src/store";
import { StatusPoller } from "../src/poller";
import { classifyBlocked, type BlockReason } from "../src/blocked";
import type { HerdrAgent, PositionedPaneHistory } from "../src/herdr";
import type { PendingAsk } from "../src/ask-user-question";
import type { PendingPlan } from "../src/plan-approval";
import type { HerdrState } from "../src/types";
import { config } from "../src/config";
import { validateHookEvent } from "../src/hooks-ingest";

const MENU = "Pick a color?\n❯ 1. Red\n  2. Blue\nEnter to select · Esc to cancel";
const ASK: PendingAsk = {
  toolUseId: "toolu_1",
  questions: [
    {
      question: "Pick a color?",
      header: "Color",
      multiSelect: false,
      options: [
        { label: "Red", description: "" },
        { label: "Blue", description: "" },
      ],
    },
  ],
};

function rig(screen = MENU) {
  const store = new SessionStore(":memory:");
  const s = store.create({
    name: "x",
    prompt: "x",
    repoPath: "/r",
    baseBranch: "main",
    branch: "shepherd/x",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_a",
  });
  const blocks: (BlockReason | null)[] = [];
  let buffer = screen;
  let history: PositionedPaneHistory | null = null;
  let onRead = () => {};
  let status: HerdrState = "blocked";
  let clock = 100_000;
  const list = (): HerdrAgent[] => [
    {
      agent: "claude",
      agentStatus: status,
      cwd: "/wt",
      paneId: "p",
      tabId: "t",
      name: "",
      terminalId: "term_a",
      workspaceId: "w",
    },
  ];
  const herdr = {
    list,
    listAsync: () => Promise.resolve(list()),
    readAsync: async () => {
      const observed = buffer;
      onRead();
      return observed;
    },
    readRecentHistory: () => Promise.resolve(history),
  };
  const poller = new StatusPoller(
    store,
    herdr as never,
    () => {},
    (_id, block) => blocks.push(block),
    1000,
    3000,
    classifyBlocked,
    () => clock,
  );
  return {
    poller,
    blocks,
    id: s.id,
    setScreen: (text: string) => (buffer = text),
    setHistory: (next: PositionedPaneHistory) => (history = next),
    onNextRead: (run: () => void) =>
      (onRead = () => {
        onRead = () => {};
        run();
      }),
    setStatus: (v: HerdrState) => (status = v),
    tick: async (elapsed = 5000) => {
      clock += elapsed;
      await poller.tick();
    },
  };
}

test("native Claude asks require matching options and chrome on the active dialog", () =>
  withHookSignals(async () => {
    const r = rig(MENU.replace("Pick a color?", "Allow the command?"));
    r.setStatus("working");
    r.poller.ingestNotification(r.id, "permission_prompt");
    await r.tick();
    r.poller.ingestDialogOpen(r.id);
    r.poller.ingestAsk(r.id, ASK);
    expect(r.poller.currentNativeAsks(r.id)).toBeNull();
    await r.tick();
    expect(r.poller.currentNativeAsks(r.id)).toBeNull();
    r.setScreen(MENU);
    await r.tick();
    expect(r.poller.currentNativeAsks(r.id)).toEqual({ provider: "claude", asks: [ASK] });

    const detached = rig(
      "Pick a color?\n  1. Red\n  2. Blue\n\nPaste authorization code\nEsc to cancel",
    );
    detached.poller.ingestAsk(detached.id, ASK);
    await detached.tick();
    expect(detached.blocks.at(-1)?.shape).toBe("menu");
    expect(detached.poller.currentNativeAsks(detached.id)).toBeNull();
  }));

test("an in-flight read of the outgoing menu cannot confirm a successor", async () => {
  const r = rig();
  r.poller.ingestAsk(r.id, ASK);
  await r.tick();
  const next = { ...ASK, toolUseId: "toolu_after_repaint" };
  r.onNextRead(() => {
    r.poller.resolveAsk(r.id, ASK.toolUseId);
    r.poller.ingestAsk(r.id, next);
  });
  await r.tick();
  expect(r.poller.currentNativeAsks(r.id)).toBeNull();
  r.setScreen("❯\n? for shortcuts");
  await r.tick();
  expect(r.poller.currentNativeAsks(r.id)).toBeNull();
  r.setScreen(MENU);
  await r.tick();
  expect(r.poller.currentNativeAsks(r.id)?.asks).toEqual([next]);
});

test.each(["submit", "esc"] as const)("a working Claude ask survives review until %s", (exit) =>
  withHookSignals(async () => {
    const r = rig();
    const ask = {
      ...ASK,
      questions:
        exit === "submit"
          ? [...ASK.questions, { ...ASK.questions[0]!, question: "Pick a size?" }]
          : [{ ...ASK.questions[0]!, multiSelect: true }],
    };
    r.setStatus("working");
    r.poller.ingestDialogOpen(r.id);
    r.poller.ingestAsk(r.id, ask);
    for (let i = 0; i < 4; i++) {
      await r.tick();
      expect(r.poller.currentNativeAsks(r.id)?.asks).toEqual([ask]);
    }
    r.setScreen(
      [
        "Review your answers",
        ...ask.questions.flatMap((q) => [`│ ● ${q.question}`, "→ Blue"]),
        "Ready to submit your answers?",
        "❯ 1. Submit answers",
        "  2. Cancel",
      ].join("\n"),
    );
    for (let i = 0; i < 3; i++) {
      await r.tick();
      expect(r.poller.currentNativeAsks(r.id)?.asks).toEqual([ask]);
    }
    expect(r.blocks).not.toContain(null);
    if (exit === "submit") r.poller.resolveAsk(r.id, ask.toolUseId);
    else {
      r.setScreen("Interrupted · What should Claude do instead?");
      await r.tick();
    }
    expect(r.poller.currentNativeAsks(r.id)).toBeNull();
    expect(r.poller.askStillOpen(r.id, ask.toolUseId)).toBe(false);
  }),
);

test.each(["same width", "reflow"] as const)(
  "native Claude successor uses positioned history (%s)",
  (change) =>
    withHookSignals(async () => {
      const r = rig();
      const history: PositionedPaneHistory = {
        paneId: "p",
        terminalId: "term_a",
        width: 100,
        boundary: 1000,
        origin: "first rows",
        preceding: "original boundary context",
        previous: null,
      };
      const receipt = "● User answered Claude's questions:\n  ⎿ · Pick a color? → Blue";
      const next = { ...ASK, toolUseId: "toolu_2" };
      r.setStatus("working");
      r.setHistory(history);
      r.poller.ingestDialogOpen(r.id);
      r.poller.ingestAsk(r.id, ASK);
      await r.tick();
      expect(r.poller.currentNativeAsks(r.id)?.asks).toEqual([ASK]);
      r.poller.ingestDialogClosed(r.id);
      r.poller.resolveAsk(r.id, ASK.toolUseId, { "Pick a color?": "Blue" });
      r.poller.ingestDialogOpen(r.id);
      r.poller.ingestAsk(r.id, next);
      r.setScreen(`${receipt}\nolder visible context\n${MENU}`);
      r.setHistory({ ...history, previous: { preceding: history.preceding, appended: "" } });
      await r.tick();
      expect(r.poller.currentNativeAsks(r.id)).toBeNull();
      r.setScreen(`${receipt}\n${MENU}`);
      r.setHistory({
        ...history,
        boundary: 1002,
        width: change === "reflow" ? 70 : 100,
        previous: { preceding: history.preceding, appended: receipt },
      });
      await r.tick();
      expect(r.poller.currentNativeAsks(r.id)?.asks ?? []).toEqual(
        change === "reflow" ? [] : [next],
      );
    }),
);

test("an ask arriving before the block rides the first announcement", async () => {
  const r = rig();
  r.poller.ingestAsk(r.id, ASK);
  expect(r.blocks).toHaveLength(0); // nothing announced yet → nothing to re-emit
  expect(r.poller.currentAsk(r.id)).toBeNull();
  await r.tick();
  expect(r.blocks.at(-1)?.shape).toBe("menu");
  expect(r.blocks.at(-1)?.ask).toEqual(ASK);
  expect(r.poller.currentAsk(r.id)).toEqual(ASK);
  expect(r.poller.blockSnapshot()[r.id]?.ask).toEqual(ASK);
});

test("an ask arriving after the block re-emits it with ask; resolve by id re-emits without", async () => {
  const r = rig();
  await r.tick();
  expect(r.blocks.at(-1)?.ask).toBeUndefined();
  r.poller.ingestAsk(r.id, ASK);
  expect(r.blocks.at(-1)?.ask).toEqual(ASK);

  r.poller.resolveAsk(r.id, "toolu_other"); // a different tool's PostToolUse → ignored
  expect(r.poller.currentAsk(r.id)).toEqual(ASK);

  expect(r.poller.askStillOpen(r.id, "toolu_1")).toBe(true);
  r.poller.resolveAsk(r.id, "toolu_1");
  expect(r.poller.askStillOpen(r.id, "toolu_1")).toBe(false);
  expect(r.blocks.at(-1)?.shape).toBe("menu");
  expect(r.blocks.at(-1)?.ask).toBeUndefined();
  expect(r.poller.currentAsk(r.id)).toBeNull();
});

test("resolve without id (Stop / SessionEnd) clears whatever is pending", async () => {
  const r = rig();
  r.poller.ingestAsk(r.id, ASK);
  await r.tick();
  r.poller.resolveAsk(r.id);
  expect(r.poller.currentAsk(r.id)).toBeNull();
  const n = r.blocks.length;
  r.poller.resolveAsk(r.id); // idempotent: nothing pending → no emit
  expect(r.blocks).toHaveLength(n);
});

test("only a menu block carries the ask — never a stall or bare awaiting-input", async () => {
  const r = rig("I wonder what to do next");
  r.poller.ingestAsk(r.id, ASK);
  await r.tick();
  expect(r.blocks.at(-1)?.shape).toBe("awaiting-input");
  expect(r.blocks.at(-1)?.ask).toBeUndefined();
  expect(r.poller.currentAsk(r.id)).toBeNull();
});

test("the clear of the block that carried the ask drops it — no ride on a later menu", async () => {
  const r = rig();
  r.poller.ingestAsk(r.id, ASK);
  await r.tick();
  expect(r.blocks.at(-1)?.ask).toEqual(ASK);
  r.setStatus("working"); // e.g. an Esc cancel: no PostToolUse, the session just moves on
  r.setScreen("Interrupted · What should Claude do instead?");
  await r.tick();
  expect(r.blocks.at(-1)).toBeNull();
  expect(r.poller.askStillOpen(r.id, "toolu_1")).toBe(false);
  r.setStatus("blocked"); // a later, unrelated permission menu
  r.setScreen(MENU);
  await r.tick();
  expect(r.blocks.at(-1)?.shape).toBe("menu");
  expect(r.blocks.at(-1)?.ask).toBeUndefined();
});

test.each([
  ["predecessor departed during paint grace", 3000, "\n❯\n? for shortcuts"],
  ["paint grace expired without a prompt", 5000, ""],
] as const)(
  "a cancelled unconfirmed successor stays off a permission menu (%s)",
  (label, elapsed, prompt) =>
    withHookSignals(async () => {
      const r = rig();
      r.poller.ingestDialogOpen(r.id);
      r.poller.ingestAsk(r.id, ASK);
      await r.tick();
      expect(r.poller.currentNativeAsks(r.id)?.asks).toEqual([ASK]);
      r.poller.ingestDialogClosed(r.id);
      r.poller.resolveAsk(r.id, ASK.toolUseId, { "Pick a color?": "Blue" });

      const next = { ...ASK, toolUseId: "toolu_cancelled_successor" };
      r.poller.ingestDialogOpen(r.id);
      r.poller.ingestAsk(r.id, next);
      await r.tick(); // The outgoing menu still matches the successor's text.
      expect(r.poller.currentNativeAsks(r.id)).toBeNull();
      expect(r.poller.askStillOpen(r.id, next.toolUseId)).toBe(true);

      // Esc sends no matching close hook. Resumed work clears the announced block.
      r.setScreen(`Interrupted · What should Claude do instead?\n✶ Thinking… (1s)${prompt}`);
      await r.tick(elapsed);
      expect(r.blocks.at(-1)).toBeNull();

      r.setScreen(MENU.replace("Pick a color?", "Allow the command?"));
      await r.tick();
      expect(r.blocks.at(-1)?.shape).toBe("menu");
      expect(r.blocks.at(-1)?.ask, label).toBeUndefined();
      expect(r.poller.currentAsk(r.id)).toBeNull();
      expect(r.poller.askStillOpen(r.id, next.toolUseId)).toBe(false);
    }),
);

test("#4219: a block clear while the answer holds the ask keeps it open; release drops it", async () => {
  const r = rig();
  r.poller.ingestAsk(r.id, ASK);
  await r.tick();
  const release = r.poller.holdAsk(r.id, "toolu_1");
  r.setStatus("working"); // the pane redraws under the typed keys
  r.setScreen("");
  await r.tick();
  expect(r.blocks.at(-1)).toBeNull();
  expect(r.poller.askStillOpen(r.id, "toolu_1")).toBe(true);
  r.setStatus("blocked"); // back on the dialog: it re-announces with its ask
  r.setScreen(MENU);
  await r.tick();
  expect(r.blocks.at(-1)?.ask).toEqual(ASK);
  release();
  expect(r.poller.askStillOpen(r.id, "toolu_1")).toBe(true); // still announced → kept
  const again = r.poller.holdAsk(r.id, "toolu_1");
  r.setStatus("working");
  r.setScreen("");
  await r.tick();
  again();
  // Released with no ask-carrying block: the dialog left, so the ask goes like an unheld clear.
  expect(r.poller.askStillOpen(r.id, "toolu_1")).toBe(false);
  r.setStatus("blocked");
  r.setScreen(MENU);
  await r.tick();
  expect(r.blocks.at(-1)?.ask).toBeUndefined();
});

test("#4219: a hold on another tool_use id does not keep the ask", async () => {
  const r = rig();
  r.poller.ingestAsk(r.id, ASK);
  await r.tick();
  const release = r.poller.holdAsk(r.id, "toolu_other");
  r.setStatus("working");
  r.setScreen("");
  await r.tick();
  expect(r.poller.askStillOpen(r.id, "toolu_1")).toBe(false);
  release();
});

test("an ask not yet announced is not dropped by a tick with nothing announced", async () => {
  const r = rig();
  r.setStatus("working"); // the PreToolUse lands before the dialog paints
  await r.tick();
  r.poller.ingestAsk(r.id, ASK);
  await r.tick();
  expect(r.poller.askStillOpen(r.id, "toolu_1")).toBe(true);
  r.setStatus("blocked");
  await r.tick();
  expect(r.blocks.at(-1)?.ask).toEqual(ASK);
});

// ── #2779: ExitPlanMode's plan + the PreToolUse early edge ───────────────────

const PLAN: PendingPlan = { toolUseId: "toolu_p", plan: "Step 1\nStep 2\n", truncated: false };
const PLAN_MENU =
  "Would you like to proceed?\n❯ 1. Yes, and use auto mode\n  2. Yes, manually approve edits\n" +
  "  3. Tell Claude what to change";

test("revalidates a payload-free native plan while herdr stays working", () =>
  withHookSignals(async () => {
    const r = rig("Preparing the plan");
    const approvals: (string | null)[] = [];
    r.poller.onNativeAttentionChanged = (id) => {
      expect(id).toBe(r.id);
      approvals.push(r.poller.currentNativePlanApproval(id));
    };
    r.setStatus("working");
    const open = validateHookEvent({
      hook_event_name: "PreToolUse",
      session_id: "claude",
      tool_name: "ExitPlanMode",
      tool_use_id: "plan-a",
    })!;
    expect(open.plan).toBeUndefined();
    r.poller.ingestDialogOpen(r.id, open.toolUseId);
    r.poller.ingestPlan(r.id, open.toolUseId!, open.plan);
    await r.tick(3000);
    expect(r.poller.currentNativePlanApproval(r.id)).toBeNull();
    r.setScreen(PLAN_MENU);
    await r.tick(3000);
    expect(r.poller.currentNativePlanApproval(r.id)).toBe("plan-a");
    expect(r.blocks.at(-1)?.plan).toBeUndefined();
    await r.tick(3000);
    expect(approvals).toEqual(["plan-a"]);
    r.setScreen("Interrupted · What should Claude do instead?");
    await r.tick(3000);
    expect(r.poller.currentNativePlanApproval(r.id)).toBeNull();
    expect(approvals).toEqual(["plan-a", null]);
  }));

test("a late predecessor completion preserves a working successor's paint trigger", () =>
  withHookSignals(async () => {
    const r = rig(PLAN_MENU);
    r.setStatus("working");
    r.poller.ingestDialogOpen(r.id, "plan-a");
    r.poller.ingestPlan(r.id, "plan-a");
    await r.tick(3000);
    expect(r.poller.currentNativePlanApproval(r.id)).toBe("plan-a");

    r.poller.ingestDialogOpen(r.id, "plan-b");
    r.poller.ingestPlan(r.id, "plan-b");
    r.poller.ingestDialogClosed(r.id, "plan-a");
    r.poller.resolvePlan(r.id, "plan-a", true);
    await r.tick(3000);
    expect(r.poller.currentNativePlanApproval(r.id)).toBeNull();
    r.setScreen("❯\n? for shortcuts");
    await r.tick(3000);
    r.setScreen(PLAN_MENU);
    await r.tick(3000);
    expect(r.poller.currentNativePlanApproval(r.id)).toBe("plan-b");
  }));

test("a plan rides the announced menu; resolve by id, then Stop, clear it", async () => {
  const r = rig(PLAN_MENU);
  r.poller.ingestPlan(r.id, PLAN.toolUseId, PLAN);
  await r.tick();
  expect(r.blocks.at(-1)?.shape).toBe("menu");
  expect(r.blocks.at(-1)?.plan).toEqual(PLAN);
  expect(r.poller.blockSnapshot()[r.id]?.plan).toEqual(PLAN);

  r.poller.resolvePlan(r.id, "toolu_other"); // another tool's PostToolUse → ignored
  expect(r.blocks.at(-1)?.plan).toEqual(PLAN);
  r.poller.resolvePlan(r.id, "toolu_p"); // approved → PostToolUse
  expect(r.blocks.at(-1)?.shape).toBe("menu");
  expect(r.blocks.at(-1)?.plan).toBeUndefined();

  r.poller.ingestPlan(r.id, "toolu_q", PLAN);
  expect(r.blocks.at(-1)?.plan?.toolUseId).toBe("toolu_q");
  r.poller.resolvePlan(r.id); // Stop / SessionEnd
  expect(r.blocks.at(-1)?.plan).toBeUndefined();
});

test("a rejected plan (no PostToolUse) is dropped with its block — no ride on a later menu", async () => {
  const r = rig(PLAN_MENU);
  r.poller.ingestPlan(r.id, PLAN.toolUseId, PLAN);
  await r.tick();
  expect(r.blocks.at(-1)?.plan).toEqual(PLAN);
  r.setStatus("working"); // "Tell Claude what to change" → the agent just carries on
  r.setScreen("❯\n? for shortcuts");
  await r.tick();
  expect(r.blocks.at(-1)).toBeNull();
  r.setStatus("blocked");
  r.setScreen(MENU);
  await r.tick();
  expect(r.blocks.at(-1)?.shape).toBe("menu");
  expect(r.blocks.at(-1)?.plan).toBeUndefined();
});

test("a chrome-less numbered run is a menu only while a hooked dialog is pending", async () => {
  const painting = " 1. Yes, and use auto mode\n 2. Yes, manually approve edits";
  const bare = rig(painting);
  await bare.tick();
  expect(bare.blocks.at(-1)?.shape).toBe("awaiting-input"); // #2281: prose until proven otherwise

  const hooked = rig(painting);
  hooked.poller.ingestPlan(hooked.id, PLAN.toolUseId, PLAN);
  await hooked.tick();
  expect(hooked.blocks.at(-1)?.shape).toBe("menu");
  expect(hooked.blocks.at(-1)?.options.map((o) => o.send)).toEqual(["1", "2"]);
  expect(hooked.blocks.at(-1)?.plan).toEqual(PLAN);
});

async function withHookSignals(fn: () => Promise<void>, on = true): Promise<void> {
  const orig = config.hooksSignals;
  config.hooksSignals = on;
  try {
    await fn();
  } finally {
    config.hooksSignals = orig;
  }
}

test("PreToolUse arms the block edge without waiting for herdr or the Notification", () =>
  withHookSignals(async () => {
    const r = rig();
    r.setStatus("working"); // herdr has not latched `blocked` (or never will, 0.7.5)
    r.poller.ingestDialogOpen(r.id);
    r.poller.ingestAsk(r.id, ASK);
    await r.tick();
    expect(r.blocks.at(-1)?.shape).toBe("menu");
    expect(r.blocks.at(-1)?.ask).toEqual(ASK);
  }));

test("the early edge keeps classifying until the dialog paints as a menu", () =>
  withHookSignals(async () => {
    const r = rig("Let me ask you something");
    r.setStatus("working");
    r.poller.ingestDialogOpen(r.id);
    await r.tick(); // not painted yet → withheld (a steerable awaiting-input), marker kept
    expect(r.blocks).toHaveLength(0);
    r.setScreen(MENU);
    await r.tick();
    expect(r.blocks.at(-1)?.shape).toBe("menu");
  }));

test("a pre-paint awaiting-input is withheld on herdr's blocked path too, until the grace ends", async () => {
  await withHookSignals(async () => {
    const r = rig("Let me ask you something"); // herdr already latched `blocked`
    r.poller.ingestDialogOpen(r.id); // hooks off: arms nothing, withholds nothing
    await r.tick();
    expect(r.blocks.at(-1)?.shape).toBe("awaiting-input");
  }, false);

  await withHookSignals(async () => {
    const h = rig("Let me ask you something");
    h.poller.ingestDialogOpen(h.id);
    await h.tick(); // +5 s: withheld
    expect(h.blocks).toHaveLength(0);
    await h.tick(); // +10 s: grace spent → announced as usual
    expect(h.blocks.at(-1)?.shape).toBe("awaiting-input");
  });
});

test("the early edge gives up after the paint grace", () =>
  withHookSignals(async () => {
    const r = rig("Let me ask you something");
    r.setStatus("working");
    r.poller.ingestDialogOpen(r.id);
    await r.tick(); // +5 s: withheld, marker kept
    await r.tick(); // +10 s: grace spent → announced, this classify consumes the marker
    r.setScreen(MENU);
    await r.tick(); // no marker → normal working-path routing, no hook-driven menu
    expect(r.blocks.some((b) => b?.shape === "menu")).toBe(false);
  }));

test("a dialog answered before any classify leaves nothing armed (#2779)", () =>
  withHookSignals(async () => {
    for (const parsed of [true, false]) {
      const r = rig("Let me ask you something"); // working, no spinner: would read awaiting-input
      r.setStatus("working");
      r.poller.ingestDialogOpen(r.id);
      if (parsed) r.poller.ingestAsk(r.id, ASK); // false: tool_input did not parse → no ask
      r.poller.ingestDialogClosed(r.id); // its PostToolUse lands before the next tick
      r.poller.resolveAsk(r.id, "toolu_1");
      await r.tick();
      await r.tick(); // past the grace too
      expect(r.blocks.filter((b) => b !== null)).toHaveLength(0);
    }
  }));

test("closing a dialog leaves a Notification-armed marker alone", () =>
  withHookSignals(async () => {
    const r = rig();
    r.setStatus("working");
    r.poller.ingestNotification(r.id, "permission_prompt");
    r.poller.ingestDialogClosed(r.id); // no hooked dialog was open → no-op
    await r.tick();
    expect(r.blocks.at(-1)?.shape).toBe("menu");
  }));

// ── herdr reads an open dialog as resting (done/idle) ────────────────────────

test("a resting herdr status keeps the hooked dialog's block and its ask while the menu shows", () =>
  withHookSignals(async () => {
    const r = rig();
    r.setStatus("done"); // herdr flickers to done with the dialog on screen
    r.poller.ingestDialogOpen(r.id);
    r.poller.ingestAsk(r.id, ASK);
    await r.tick(); // the hook edge announces the menu with its ask
    expect(r.blocks.at(-1)?.ask).toEqual(ASK);
    await r.tick(); // marker spent → the resting branch, which used to clear it
    expect(r.blocks).not.toContain(null);
    expect(r.poller.currentAsk(r.id)).toEqual(ASK);
    expect(r.poller.askStillOpen(r.id, "toolu_1")).toBe(true);
    expect(r.poller.blockSnapshot()[r.id]?.ask).toEqual(ASK);
  }));

test("a resting herdr status still clears the dialog's block once its menu is gone", () =>
  withHookSignals(async () => {
    const r = rig();
    r.setStatus("done");
    r.poller.ingestDialogOpen(r.id);
    r.poller.ingestAsk(r.id, ASK);
    await r.tick();
    r.setScreen("Interrupted · What should Claude do instead?"); // Esc: no PostToolUse, no Stop
    await r.tick();
    expect(r.blocks.at(-1)).toBeNull();
    expect(r.poller.askStillOpen(r.id, "toolu_1")).toBe(false);
    r.setScreen(MENU); // a later, unrelated menu
    r.setStatus("blocked");
    await r.tick();
    expect(r.blocks.at(-1)?.shape).toBe("menu");
    expect(r.blocks.at(-1)?.ask).toBeUndefined();
  }));

test("a resting herdr status keeps the plan approval's block and its plan", () =>
  withHookSignals(async () => {
    const r = rig(PLAN_MENU);
    r.setStatus("idle");
    r.poller.ingestDialogOpen(r.id);
    r.poller.ingestPlan(r.id, PLAN.toolUseId, PLAN);
    await r.tick();
    expect(r.blocks.at(-1)?.plan).toEqual(PLAN);
    await r.tick();
    expect(r.blocks).not.toContain(null);
    expect(r.poller.blockSnapshot()[r.id]?.plan).toEqual(PLAN);
  }));

test("a held dialog moving to its next question re-emits the menu with the ask", () =>
  withHookSignals(async () => {
    const r = rig();
    r.setStatus("done");
    r.poller.ingestDialogOpen(r.id);
    r.poller.ingestAsk(r.id, ASK);
    await r.tick();
    r.setScreen("Pick a size?\n❯ 1. Small\n  2. Large\nEnter to select · Esc to cancel");
    await r.tick();
    expect(r.blocks.at(-1)?.options.map((o) => o.label)).toEqual(["Small", "Large"]);
    expect(r.blocks.at(-1)?.ask).toEqual(ASK);
  }));

// A dialog taller than classifyBlocked's window loses option 1 from the tail. Its anchored footer
// proves the dialog, hook or no hook (#3654).
const TALL_DIALOG = readFileSync(
  join(import.meta.dir, "fixtures", "fullscreen", "tall-ask-dialog.txt"),
  "utf8",
);

test("corroborates a wrapped Claude question whose options exceed the terminal tail", async () => {
  const r = rig(TALL_DIALOG);
  const ask: PendingAsk = {
    toolUseId: "tall",
    questions: [
      {
        question:
          "Chat composer: what is wrong with Enter when images are attached? Today, with no text and uploaded images, Enter sends a message holding only the image paths. A test covers this via the Send button, so it looks deliberate. While an upload is running, Enter silently does nothing. Typed text was not lost anywhere I traced in the code.",
        header: "Chat composer",
        multiSelect: false,
        options: [
          {
            label: "Block image-only send",
            description:
              "Images alone must not send: Enter and the Send button both require typed text. Reverses the current image-only behavior and its test.",
          },
          {
            label: "Block on Enter only",
            description:
              "Enter does nothing with an empty prompt, so a stray Enter can't send. The Send button can still send images alone.",
          },
          {
            label: "Enter should send, doesn't",
            description:
              "You pressed Enter with images and an empty prompt and nothing was sent. Fix: queue the send until uploads finish, or show why it was held.",
          },
          {
            label: "Sent, but text/images lost",
            description:
              "The message went out but the agent got an empty prompt or no images, even though you typed text or attached them. I'd trace the send/paste path.",
          },
        ],
      },
    ],
  };
  r.poller.ingestAsk(r.id, ask);
  await r.tick();
  expect(r.poller.currentNativeAsks(r.id)?.asks).toEqual([ask]);
});

test("a dialog taller than the tail still carries its ask", async () => {
  const r = rig(TALL_DIALOG);
  r.poller.ingestAsk(r.id, ASK);
  await r.tick();
  expect(r.blocks.at(-1)?.shape).toBe("menu");
  expect(r.blocks.at(-1)?.ask).toEqual(ASK);
  expect(r.poller.currentAsk(r.id)).toEqual(ASK);

  r.poller.resolveAsk(r.id, "toolu_1");
  expect(r.blocks.at(-1)?.ask).toBeUndefined();
  expect(r.poller.currentAsk(r.id)).toBeNull();
});

test("the same tall pane with no hooked ask is a menu with its options", async () => {
  const r = rig(TALL_DIALOG);
  await r.tick();
  expect(r.blocks.at(-1)?.shape).toBe("menu");
  expect(r.blocks.at(-1)?.options.map((o) => o.send)).toEqual(["1", "2", "3", "4", "5", "6"]);
  expect(r.blocks.at(-1)?.ask).toBeUndefined();
});
