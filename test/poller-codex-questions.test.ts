import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexTranscriptLocator } from "../src/codex-activity";
import { CodexQuestionTracker } from "../src/codex-questions";
import { SessionStore } from "../src/store";
import { StatusPoller } from "../src/poller";
import type { BlockReason } from "../src/blocked";
import type { PendingAsk } from "../src/ask-user-question";

const ASK: PendingAsk = {
  toolUseId: "q",
  questions: [
    {
      id: "0",
      question: "Color?",
      header: "",
      options: [{ label: "Blue", description: "" }],
      multiSelect: false,
    },
  ],
};

const nativeId = (question: { id?: string }) => `native-${question.id}`;

function setup(operatorAssistant: boolean, readAsync: () => Promise<string>) {
  const store = new SessionStore(":memory:");
  const s = store.create({
    name: "probe",
    prompt: "p",
    repoPath: "/r",
    baseBranch: "main",
    branch: "b",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "s",
    herdrAgentId: "t",
    agentProvider: "codex",
    operatorAssistant,
    providerSessionId: "thread",
  });
  const blocks: (BlockReason | null)[] = [];
  const herdr = {
    listAsync: async () => [
      {
        agent: "codex",
        agentStatus: "working",
        cwd: "/wt",
        paneId: "p",
        tabId: "tab",
        name: "",
        terminalId: "t",
        workspaceId: "w",
      },
    ],
    readAsync,
  };
  let now = 0;
  const poller = new StatusPoller(
    store,
    herdr as never,
    () => {},
    (_id, b) => blocks.push(b),
    1000,
    3000,
    undefined,
    () => now,
  );
  return { s, poller, blocks, advance: (ms: number) => (now += ms) };
}

test("a working Codex session publishes a macOS question in the live block and snapshot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codex-poll-"));
  try {
    const path = join(dir, "rollout.jsonl");
    const call = {
      type: "function_call",
      name: "request_user_input_async",
      call_id: "q",
      arguments: JSON.stringify({ questions: [{ title: "Color?", options: ["Red", "Blue"] }] }),
    };
    await writeFile(path, JSON.stringify({ type: "response_item", payload: call }) + "\n");
    const { s, poller, blocks } = setup(
      false,
      async () => "• Working\n• Queued follow-up inputs\n  ? 1 question\n    ⇧← to answer",
    );
    poller.codexQuestions = new CodexQuestionTracker(
      new CodexTranscriptLocator({ find: () => path, now: () => 0 }),
    );
    await poller.tick();
    const block = poller.blockSnapshot()[s.id];
    if (!block?.ask) throw new Error("Missing Codex question in block snapshot");
    expect(block.ask).toMatchObject({
      toolUseId: "q",
      questions: [
        {
          id: "0",
          question: "Color?",
          options: [{ label: "Red" }, { label: "Blue" }],
          allowOther: true,
        },
      ],
    });
    expect(block.asks).toEqual([block.ask]);
    expect(blocks).toEqual([block]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Codex poller publishes queued questions while working and clears native resolution", async () => {
  let asks = [ASK];
  let recheck: PendingAsk[] = [ASK];
  let visible = asks;
  let readFailed = false;
  const { s, poller, blocks, advance } = setup(true, async () => {
    if (readFailed) throw new Error("terminal unavailable");
    return "• Working\n? 1 question\nshift+← to answer";
  });
  poller.codexQuestions = {
    refresh: async () => {},
    observe: () => (visible = asks),
    pending: () => visible,
    // A sync request keeps Codex's own question IDs, which differ from the positions.
    pendingNative: () => visible.map((ask) => ({ ...ask, nativeIds: ask.questions.map(nativeId) })),
    recheck: () => (recheck.length ? { asks: recheck, asynchronous: true } : null),
    prune: () => {},
  };
  const attention: (string[] | undefined)[] = [];
  poller.onNativeAttentionChanged = (id) => {
    expect(id).toBe(s.id);
    attention.push(poller.currentNativeAsks(id)?.asks.map((ask) => ask.toolUseId));
  };
  await poller.tick();
  expect(poller.blockSnapshot()[s.id]?.asks).toEqual([ASK]);
  expect(poller.blockSnapshot()[s.id]?.ask).toEqual(ASK);
  expect(poller.currentNativeAsks(s.id)).toEqual({ provider: "codex", asks: [ASK] });
  expect(poller.currentNativeAskDetails(s.id)).toEqual({
    provider: "codex",
    asks: [{ ...ASK, questionIds: ["native-0"] }],
  });
  await poller.tick();
  expect(blocks.filter(Boolean)).toHaveLength(1);

  const updated = { ...ASK, nearbyMessage: "The tests are still running." };
  asks = [updated];
  await poller.tick();
  expect(blocks.at(-1)?.asks).toEqual([updated]);
  expect(blocks.at(-1)?.ask).toEqual(updated);
  asks = [ASK];
  await poller.tick();
  expect(blocks.at(-1)?.asks).toEqual([ASK]);
  expect(blocks.at(-1)?.ask).toEqual(ASK);
  await poller.tick();
  expect(blocks.filter(Boolean)).toHaveLength(3);
  expect(attention).toEqual([["q"]]);

  readFailed = true;
  advance(5000);
  await poller.tick();
  expect(poller.blockSnapshot()[s.id]?.ask).toEqual(ASK);
  readFailed = false;
  asks = [];
  recheck = [ASK];
  await poller.tick();
  expect(poller.blockSnapshot()[s.id]?.ask).toEqual(ASK);
  advance(2001);
  await poller.tick();
  expect(poller.blockSnapshot()[s.id]?.ask).toBeUndefined();
  expect(poller.blockSnapshot()[s.id]?.recheckAsks).toEqual([ASK]);
  expect(poller.currentNativeAsks(s.id)).toBeNull();
  expect(poller.currentNativeAskDetails(s.id)).toBeNull();
  expect(attention).toEqual([["q"], undefined]);

  // A local skip leaves the rollout unchanged and the block non-interactive.
  await poller.tick();
  expect(poller.blockSnapshot()[s.id]?.asks).toBeUndefined();
  expect(poller.blockSnapshot()[s.id]?.recheckAsks).toEqual([ASK]);

  asks = [ASK];
  await poller.tick();
  expect(poller.blockSnapshot()[s.id]?.ask).toEqual(ASK);
  expect(poller.blockSnapshot()[s.id]?.recheckAsks).toBeUndefined();

  const second = { ...ASK, toolUseId: "q2", questions: [{ ...ASK.questions[0]!, id: "1" }] };
  asks = [ASK, second];
  await poller.tick();
  expect(poller.currentNativeAsks(s.id)?.asks).toEqual([ASK, second]);
  expect(attention).toEqual([["q"], undefined, ["q"], ["q", "q2"]]);
  visible = [second]; // A reply arrives before the published display block is repainted.
  expect(poller.currentNativeAsks(s.id)?.asks).toEqual([second]);
  expect(poller.currentNativeAskDetails(s.id)?.asks).toEqual([
    { ...second, questionIds: ["native-1"] },
  ]);

  asks = [];
  recheck = [];
  await poller.tick();
  expect(poller.blockSnapshot()[s.id]?.ask).toBeUndefined();
  expect(poller.currentNativeAsks(s.id)).toBeNull();
});
