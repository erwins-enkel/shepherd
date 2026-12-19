import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { __setApiKeyConfigDirProvisionForTest } from "../src/spawn-auth";
import {
  classifyMergedPrsViaAgent,
  type TierClassifierDeps,
} from "../src/protected-path-proposals";
import { PRS_FILE, TIERS_FILE } from "../src/protected-path-proposals-core";
import type { MergedPr } from "../src/forge/types";

// #4599: the merged-PR tier classifier — a transient subscription spawn, polled, torn down. Herdr,
// the answer file and the clock are stubbed; nothing spawns.

beforeEach(() => {
  __setApiKeyConfigDirProvisionForTest(() => "/tmp/shepherd-test-apikey-config");
});
afterEach(() => {
  __setApiKeyConfigDirProvisionForTest(null);
});

const PRS: MergedPr[] = [
  { number: 1, title: "ci: bump", paths: [".github/ci.yml"] },
  { number: 2, title: "docs", paths: ["README.md"] },
];

function harness(answer: () => string | null, over: Partial<TierClassifierDeps> = {}) {
  const calls = {
    started: null as { label: string; cwd: string; argv: string[] } | null,
    staged: null as string | null,
    stopped: [] as string[],
    cleaned: [] as string[],
  };
  let clock = 0;
  const deps: TierClassifierDeps = {
    herdr: {
      start: async (label: string, cwd: string, argv: string[]) => {
        calls.started = { label, cwd, argv };
        return { terminalId: "term_p", cwd } as never;
      },
      stop: async (id: string) => {
        calls.stopped.push(id);
      },
    },
    makeTmpDir: () => "/tmp/protect-xyz",
    stage: (_cwd, text) => {
      calls.staged = text;
    },
    readAnswer: answer,
    cleanup: (cwd) => calls.cleaned.push(cwd),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    timeoutMs: 5_000,
    pollMs: 1_000,
    ...over,
  };
  return { deps, calls };
}

describe("classifyMergedPrsViaAgent", () => {
  test("a valid answer → tiers; interactive transient argv (no -p), staged fenced input, reaped", async () => {
    const { deps, calls } = harness(() =>
      JSON.stringify({
        tiers: [
          { number: 1, tier: "riskiest" },
          { number: 2, tier: "docs" },
        ],
      }),
    );
    const r = await classifyMergedPrsViaAgent(PRS, deps, "protect-paths ab12");
    expect(r.status).toBe("ok");
    expect(r.status === "ok" && [...r.tiers]).toEqual([
      [1, "riskiest"],
      [2, "docs"],
    ]);
    const { label, cwd, argv } = calls.started!;
    expect(label).toBe("protect-paths ab12");
    expect(cwd).toBe("/tmp/protect-xyz");
    expect(argv[0]).toBe("claude");
    expect(argv).not.toContain("-p");
    expect(argv).not.toContain("--print");
    expect(argv).not.toContain("--add-dir");
    expect(argv).toContain("dontAsk");
    expect(argv.at(-1)).toContain(PRS_FILE);
    expect(argv.at(-1)).toContain(TIERS_FILE);
    expect(calls.staged).toMatch(/^⟦UNTRUSTED:merged pull requests:/);
    expect(calls.staged).toContain("PR #1: ci: bump");
    expect(calls.stopped).toEqual(["term_p"]);
    expect(calls.cleaned).toEqual(["/tmp/protect-xyz"]);
  });

  test("a Codex helper is constrained by the pr-tiers schema", async () => {
    const { deps, calls } = harness(() => '{"tiers":[]}', { provider: "codex", model: "x" });
    await classifyMergedPrsViaAgent(PRS, deps, "protect-paths c");
    expect(calls.started!.argv.join(" ")).toContain("pr-tiers.json");
  });

  test("output that never parses is malformed: ok with no tiers, not an error", async () => {
    const { deps, calls } = harness(() => "PR 1 is the riskiest one");
    expect(await classifyMergedPrsViaAgent(PRS, deps, "protect-paths m")).toEqual({
      status: "ok",
      tiers: new Map(),
    });
    expect(calls.stopped).toEqual(["term_p"]);
  });

  test("a wrong-shaped answer: ok with no tiers", async () => {
    const { deps } = harness(() => '{"tiers":"riskiest"}');
    expect(await classifyMergedPrsViaAgent(PRS, deps, "protect-paths w")).toEqual({
      status: "ok",
      tiers: new Map(),
    });
  });

  test("no answer within the deadline: timeout, torn down", async () => {
    const { deps, calls } = harness(() => null);
    expect(await classifyMergedPrsViaAgent(PRS, deps, "protect-paths t")).toEqual({
      status: "failed",
      cause: "timeout",
    });
    expect(calls.stopped).toEqual(["term_p"]);
    expect(calls.cleaned).toEqual(["/tmp/protect-xyz"]);
  });

  test("herdr can't start the helper: unavailable, dir still cleaned", async () => {
    const { deps, calls } = harness(() => null, {
      herdr: {
        start: async () => {
          throw new Error("no herdr");
        },
        stop: async () => {},
      },
    });
    expect(await classifyMergedPrsViaAgent(PRS, deps, "protect-paths u")).toEqual({
      status: "failed",
      cause: "unavailable",
    });
    expect(calls.cleaned).toEqual(["/tmp/protect-xyz"]);
  });
});
