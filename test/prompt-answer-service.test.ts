// #4782: one option of the open prompt is typed once, after the pane was checked again.
import { test, expect } from "bun:test";
import { PromptAnswerService, type PromptAnswerDeps } from "../src/prompt-answer-service";
import type { BlockReason } from "../src/blocked";

const MENU: Pick<BlockReason, "shape" | "options"> = {
  shape: "menu",
  options: [
    { label: "Yes", send: "1" },
    { label: "No", send: "2" },
  ],
};
const YES_NO: typeof MENU = {
  shape: "yes-no",
  options: [
    { label: "Yes", send: "y" },
    { label: "No", send: "n" },
  ],
};

function rig(block = MENU, overrides: Partial<PromptAnswerDeps> = {}) {
  const typed: string[] = [];
  const settled: [string, boolean][] = [];
  const pane = { open: true, answerable: true, stays: false };
  const service = new PromptAnswerService({
    currentPrompt: () => ({
      ...block,
      id: "p1",
      text: ["Proceed?"],
      partial: false,
      answerable: pane.answerable,
    }),
    promptOpen: async () => pane.open,
    promptAsked: async () => pane.stays,
    settlePrompt: (_id, promptId, gone) => settled.push([promptId, gone]),
    typeKeys: async (_id, writes, _gap, valid) => {
      if (!(await valid())) return 0;
      typed.push(...writes);
      return writes.length;
    },
    checkMs: 1,
    goneTimeoutMs: 30,
    ...overrides,
  });
  return { service, typed, settled, pane };
}

const refusal = (error: string, status = 409) => ({ ok: false, status, error }) as never;

test("a menu gets the digit alone, a (y/n) prompt its letter and Enter, each in one write", async () => {
  const menu = rig();
  expect(await menu.service.answer("s1", "p1", 1)).toEqual({ ok: true, result: "answered" });
  expect(menu.typed).toEqual(["2"]);
  expect(menu.settled).toEqual([["p1", true]]);
  const yesNo = rig(YES_NO);
  await yesNo.service.answer("s1", "p1", 0);
  expect(yesNo.typed).toEqual(["y\r"]);
});

test("a prompt that changed or was answered before the write types nothing", async () => {
  const r = rig();
  r.pane.open = false;
  expect(await r.service.answer("s1", "p1", 0)).toEqual(refusal("prompt_not_open"));
  expect(await r.service.answer("s1", "older", 0)).toEqual(refusal("prompt_not_open"));
  expect([r.typed, r.settled]).toEqual([[], []]);
});

test("an option the prompt doesn't offer is rejected", async () => {
  const r = rig();
  for (const index of [2, -1, 1.5])
    expect(await r.service.answer("s1", "p1", index)).toEqual(refusal("option_not_offered", 400));
  r.pane.answerable = false;
  expect(await r.service.answer("s1", "p1", 0)).toEqual(refusal("option_not_offered", 400));
  expect(r.typed).toEqual([]);
});

test("two requests at once type one answer; the next session is not held up", async () => {
  const r = rig();
  const [first, second, other] = await Promise.all([
    r.service.answer("s1", "p1", 0),
    r.service.answer("s1", "p1", 0),
    r.service.answer("s2", "p1", 1),
  ]);
  expect(first).toEqual({ ok: true, result: "answered" });
  expect(second).toEqual(refusal("prompt_in_flight"));
  expect(other).toEqual({ ok: true, result: "answered" });
  expect(r.typed.sort()).toEqual(["1", "2"]);
});

test("a prompt that stays, or a pane that can't be read afterwards, is unverified", async () => {
  const r = rig();
  r.pane.stays = true;
  expect(await r.service.answer("s1", "p1", 0)).toEqual({ ok: true, result: "unverified" });
  expect(r.settled).toEqual([["p1", false]]);
  const blind = rig(MENU, { promptAsked: async () => Promise.reject(new Error("down")) });
  expect(await blind.service.answer("s1", "p1", 0)).toEqual({ ok: true, result: "unverified" });
});

test("one read without the prompt is not enough", async () => {
  const reads = [false, true, false, true];
  const r = rig(MENU, { promptAsked: async () => reads.shift() ?? true });
  expect(await r.service.answer("s1", "p1", 0)).toEqual({ ok: true, result: "unverified" });
});

test("no agent is unreachable; a failed write also uses the prompt id up", async () => {
  const gone = rig(MENU, { typeKeys: async () => 0 });
  expect(await gone.service.answer("s1", "p1", 0)).toEqual(refusal("terminal_unreachable"));
  expect(gone.settled).toEqual([]);
  const failed = rig(MENU, { typeKeys: async (_i, _w, _g, valid) => (await valid(), 0) });
  expect(await failed.service.answer("s1", "p1", 0)).toEqual(refusal("terminal_unreachable"));
  expect(failed.settled).toEqual([["p1", false]]);
  // The next answer is not blocked by the failed one.
  expect(await failed.service.answer("s1", "p1", 0)).toEqual(refusal("terminal_unreachable"));
});
