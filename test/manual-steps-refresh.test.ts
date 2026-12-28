import { expect, test } from "bun:test";
import type { GitForge } from "../src/forge/types";
import { refreshManualSteps } from "../src/manual-steps-refresh";
import { SessionStore } from "../src/store";

const OLD = { id: "ms1", text: "Set FLAG", postMerge: false };

function harness(forge: Partial<GitForge> | null) {
  const store = new SessionStore(":memory:");
  const s = store.create({
    name: "n",
    prompt: "p",
    repoPath: "/r",
    baseBranch: "main",
    branch: "shepherd/x",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "a",
  });
  store.setSessionManualSteps(s.id, [OLD]);
  store.ackManualSteps(s.id);
  const emitted: unknown[] = [];
  const run = () =>
    refreshManualSteps(
      { store, resolveForge: () => forge as GitForge | null, emitSteps: (e) => emitted.push(e) },
      s,
      7,
    );
  return { store, id: s.id, emitted, run };
}
const withBody = (body: string) =>
  ({ prReviewMeta: async () => ({ body }) }) as unknown as Partial<GitForge>;

test("a new blocking step is stored and announced together with the cleared ack", async () => {
  const t = harness(withBody("Manual-Step: Set FLAG\nManual-Step: Rotate key"));
  const steps = [OLD, { id: "ms2", text: "Rotate key", postMerge: false }];
  expect(await t.run()).toEqual(steps);
  expect(t.store.get(t.id)!.manualSteps).toEqual(steps);
  expect(t.emitted).toEqual([{ id: t.id, manualSteps: steps, manualStepsAckedAt: null }]);
});

test("unchanged steps are not announced and keep the ack", async () => {
  const t = harness(withBody("Manual-Step: Set FLAG"));
  expect(await t.run()).toEqual([OLD]);
  expect(t.emitted).toEqual([]);
  expect(t.store.get(t.id)!.manualStepsAckedAt).not.toBeNull();
});

test("a failed read or a host without PR bodies keeps the stored steps", async () => {
  const offline = async () => {
    throw new Error("offline");
  };
  for (const [forge, result] of [
    [{ prReviewMeta: async () => null }, "failed"],
    [{ prReviewMeta: offline }, "failed"],
    [{}, "unsupported"],
    [null, "unsupported"],
  ] as const) {
    const t = harness(forge as Partial<GitForge> | null);
    expect(await t.run()).toBe(result);
    expect(t.store.get(t.id)!.manualSteps).toEqual([OLD]);
    expect(t.emitted).toEqual([]);
  }
});
