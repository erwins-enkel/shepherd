// #4782: the poller gives each open prompt an id and re-reads the pane before an answer is typed.
import { test, expect } from "bun:test";
import { SessionStore } from "../src/store";
import { StatusPoller } from "../src/poller";
import { classifyBlocked, type BlockReason } from "../src/blocked";

const RULE = "─".repeat(40);
const menu = (command: string, caret = 1) =>
  [
    RULE,
    ` Bash command`,
    `   ${command}`,
    " Do you want to proceed?",
    ` ${caret === 1 ? "❯" : " "} 1. Yes`,
    ` ${caret === 2 ? "❯" : " "} 2. No`,
    " Esc to cancel",
  ].join("\n");
const ASK = {
  toolUseId: "toolu_1",
  questions: [{ question: "Proceed?", header: "", multiSelect: false, options: [] }],
};

function rig(screen: string) {
  const store = new SessionStore(":memory:");
  const { id } = store.create({
    name: "x",
    prompt: "x",
    repoPath: "/r",
    baseBranch: "main",
    branch: "b",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_a",
  });
  const blocks: (BlockReason | null)[] = [];
  let buffer: string | Error = screen;
  let clock = 100_000;
  const agent = {
    agent: "claude",
    agentStatus: "blocked",
    cwd: "/wt",
    paneId: "p",
    tabId: "t",
    name: "",
    terminalId: "term_a",
    workspaceId: "w",
  };
  const poller = new StatusPoller(
    store,
    {
      listAsync: async () => [agent],
      readAsync: async () => {
        if (buffer instanceof Error) throw buffer;
        return buffer;
      },
    } as never,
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
    id,
    show: (next: string | Error) => (buffer = next),
    prompt: () => poller.currentPrompt(id),
    tick: async () => {
      clock += 5000;
      await poller.tick();
    },
  };
}

test("a prompt keeps its id while only the caret moves; another prompt gets a new one", async () => {
  const r = rig(menu("ls"));
  await r.tick();
  const first = r.prompt()!;
  expect(r.blocks.at(-1)?.prompt).toEqual({
    id: first.id,
    text: [" Bash command", "   ls", " Do you want to proceed?"],
    partial: false,
    answerable: true,
  });
  r.show(menu("ls", 2));
  await r.tick();
  expect(r.prompt()?.id).toBe(first.id);
  r.show(menu("rm -rf /"));
  await r.tick();
  expect(r.prompt()?.id).not.toBe(first.id);
  expect(await r.poller.promptOpen(r.id, first.id)).toBe(false);
});

test("the fresh read refuses a prompt that changed or closed since it was announced", async () => {
  const r = rig(menu("ls"));
  await r.tick();
  const { id, text } = r.prompt()!;
  expect(await r.poller.promptOpen(r.id, id)).toBe(true);
  r.show(menu("rm -rf /"));
  expect(await r.poller.promptOpen(r.id, id)).toBe(false);
  expect(await r.poller.promptAsked(r.id, text)).toBe(false);
  r.show("● Done\n❯\n? for shortcuts");
  expect(await r.poller.promptOpen(r.id, id)).toBe(false);
  r.show(new Error("herdr is down"));
  await expect(r.poller.promptOpen(r.id, id)).rejects.toThrow("herdr is down");
});

test("a prompt that is gone clears at once, and the same one asked again is a new one", async () => {
  const r = rig(menu("ls"));
  await r.tick();
  const { id } = r.prompt()!;
  r.poller.settlePrompt(r.id, id, true);
  expect(r.blocks.at(-1)).toBeNull();
  expect(r.prompt()).toBeNull();
  await r.tick();
  expect(r.prompt()?.id).toBeString();
  expect(r.prompt()?.id).not.toBe(id);
});

test("a prompt that stays is announced again under a new id", async () => {
  const r = rig(menu("ls"));
  await r.tick();
  const { id } = r.prompt()!;
  r.poller.settlePrompt(r.id, id, false);
  const again = r.blocks.at(-1)?.prompt;
  expect(again?.id).not.toBe(id);
  expect(again?.answerable).toBe(true);
  const count = r.blocks.length;
  r.poller.settlePrompt(r.id, id, true); // an id used up before
  expect(r.blocks).toHaveLength(count);
});

test("an answered (y/n) line stays unanswerable while herdr still reports blocked", async () => {
  const r = rig("Proceed? (y/n)");
  await r.tick();
  const { id, answerable } = r.prompt()!;
  expect(answerable).toBe(true);
  r.show("Proceed? (y/n) y");
  expect(await r.poller.promptOpen(r.id, id)).toBe(false);
  r.poller.settlePrompt(r.id, id, true);
  for (const output of ["", "\ninstalling 1", "\ninstalling 1\ninstalling 2"]) {
    r.show(`Proceed? (y/n) y${output}`);
    await r.tick();
    expect(r.prompt()?.answerable).toBe(false);
  }
});

test("an open question makes its menu unanswerable here", async () => {
  const r = rig(menu("ls"));
  await r.tick();
  r.poller.ingestAsk(r.id, ASK);
  expect(r.prompt()?.answerable).toBe(false);
});

test("approving a plan clears its block, although the hook ends the plan before the answer settles", async () => {
  const r = rig(menu("plan"));
  r.poller.ingestPlan(r.id, "toolu_p", { plan: "# Plan", truncated: false });
  await r.tick();
  const { id } = r.prompt()!;
  expect(r.blocks.at(-1)?.plan?.plan).toBe("# Plan");
  r.poller.resolvePlan(r.id, "toolu_p", true);
  expect(r.blocks.at(-1)?.plan).toBeUndefined();
  expect(r.prompt()?.id).toBe(id);
  await r.tick(); // the pane hasn't redrawn yet
  expect(r.prompt()?.id).toBe(id);
  r.poller.settlePrompt(r.id, id, true);
  expect(r.blocks.at(-1)).toBeNull();
  expect(r.prompt()).toBeNull();
  // The next plan in the same dialog is another prompt.
  r.poller.ingestPlan(r.id, "toolu_q", { plan: "# Plan", truncated: false });
  await r.tick();
  expect(r.prompt()?.id).toBeString();
  expect(r.prompt()?.id).not.toBe(id);
});

test("a question asked while an answer settles keeps its form", async () => {
  const r = rig(menu("ls"));
  await r.tick();
  const { id } = r.prompt()!;
  r.poller.ingestAsk(r.id, ASK);
  r.poller.settlePrompt(r.id, id, true);
  expect(r.blocks.at(-1)).toBeNull();
  r.show("Proceed?\n❯ 1. Yes\n  2. No\nEnter to select · Esc to cancel");
  await r.tick();
  expect(r.blocks.at(-1)?.ask).toEqual(ASK);
  expect(r.prompt()?.answerable).toBe(false);
});

test("a stall or an ended prompt carries none", async () => {
  const r = rig("just waiting");
  await r.tick();
  expect(r.blocks.at(-1)?.shape).toBe("awaiting-input");
  expect(r.blocks.at(-1)?.prompt).toBeUndefined();
  expect(r.prompt()).toBeNull();
});
