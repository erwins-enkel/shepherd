import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config";
import { SessionService, spawnSettingsOverlay } from "../src/service";
import {
  STOP_GATE_HOOK_TIMEOUT_S,
  buildStopGateFragment,
  stopGateMembranePaths,
  stopGateWanted,
} from "../src/stop-gate-hook";
import { SessionStore } from "../src/store";
import { inlineSpawnFiles } from "./helpers/spawn-files";

// The stop gate's overlay wiring (#4583): which spawns and resumes carry the `Stop` command hook.

const dir = mkdtempSync(join(tmpdir(), "stop-gate-hook-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Hook = { type: string; command?: string; timeout?: number; url?: string };
const stopHooks = (overlay: { hooks?: { Stop?: { hooks: Hook[] }[] } }): Hook[] =>
  (overlay.hooks?.Stop ?? []).flatMap((e) => e.hooks);
const commandStop = (overlay: Parameters<typeof stopHooks>[0]) =>
  stopHooks(overlay).filter((h) => h.type === "command");

function settingsOf(argv: string[]) {
  return JSON.parse(argv[argv.indexOf("--settings") + 1]!);
}

function withCheckCommand(store: SessionStore, repoPath: string, checkCommand: string | null) {
  store.setRepoConfig(repoPath, { ...store.getLocalRepoConfig(repoPath), checkCommand });
}

describe("stop gate overlay", () => {
  test("the fragment runs the hook script under the bound node, timeout under 10 minutes", () => {
    const frag = buildStopGateFragment({ interpreter: "/n/node", scriptPath: "/s/stop-gate.mjs" });
    expect(frag).toEqual({
      Stop: [
        {
          hooks: [{ type: "command", command: "'/n/node' '/s/stop-gate.mjs'", timeout: 570 }],
        },
      ],
    });
    expect(STOP_GATE_HOOK_TIMEOUT_S).toBeLessThan(600);
    expect(stopGateMembranePaths().map((p) => p.split("/").at(-1))).toEqual([
      "stop-gate.mjs",
      "heavy-slot.mjs",
    ]);
  });

  test("stopGate rides beside the ingest's http Stop hook; absent leaves the overlay unchanged", () => {
    const prev = config.hooksIngest;
    try {
      config.hooksIngest = true;
      const hooks = { sessionId: "s1", baseUrl: "http://127.0.0.1:1", token: null };
      const plain = JSON.parse(spawnSettingsOverlay({ hooks }));
      expect(commandStop(plain)).toEqual([]);
      const gated = JSON.parse(spawnSettingsOverlay({ hooks, stopGate: true }));
      expect(stopHooks(gated).map((h) => h.type)).toEqual(["http", "command"]);
      expect(commandStop(gated)[0]!.timeout).toBe(570);
      expect(commandStop(gated)[0]!.command).toContain("stop-gate.mjs");
      config.hooksIngest = false;
      expect(stopHooks(JSON.parse(spawnSettingsOverlay({ stopGate: true }))).length).toBe(1);
      expect(spawnSettingsOverlay({ stopGate: false })).toBe(spawnSettingsOverlay());
    } finally {
      config.hooksIngest = prev;
    }
  });

  test("stopGateWanted: checkCommand or scripts/check.sh; never plain, probe, assistant or merge train", async () => {
    const withScript = join(dir, "with-script");
    mkdirSync(join(withScript, "scripts"), { recursive: true });
    writeFileSync(join(withScript, "scripts", "check.sh"), "exit 0\n");
    const bare = join(dir, "bare");
    mkdirSync(bare, { recursive: true });
    expect(await stopGateWanted({}, "make check", bare)).toBe(true);
    expect(await stopGateWanted({}, null, withScript)).toBe(true);
    expect(await stopGateWanted({}, null, bare)).toBe(false);
    expect(await stopGateWanted({ plain: true }, "make check", bare)).toBe(false);
    expect(await stopGateWanted({ probe: true }, "make check", bare)).toBe(false);
    expect(await stopGateWanted({ operatorAssistant: true }, "make check", bare)).toBe(false);
    expect(await stopGateWanted({ mergeTrainPrs: [4] }, "make check", bare)).toBe(false);
  });
});

function spawnDeps(store: SessionStore, captured: { argv?: string[] }, worktreePath: string) {
  return {
    store,
    namer: async () => "repo-task",
    worktree: {
      ensureBaseRef: async () => {},
      branchExists: () => false,
      create: () => ({ worktreePath, branch: "shepherd/repo-task", isolated: true }),
      remove: () => {},
    } as any,
    herdr: {
      start: async (_n: string, _c: string, argv: string[]) => {
        captured.argv = inlineSpawnFiles(argv);
        return { terminalId: "t1" };
      },
      listAsync: async () => [],
      stop: async () => {},
      send: () => {},
    } as any,
    transcriptExists: () => true,
  };
}

describe("stop gate on spawn and resume", () => {
  const create = (svc: SessionService) =>
    svc.create({
      repoPath: "/repo",
      baseBranch: "main",
      prompt: "do it",
      model: null,
      images: [],
      auto: true,
    });

  test("an auto spawn on a repo with checkCommand carries the Stop hook", async () => {
    const store = new SessionStore(":memory:");
    withCheckCommand(store, "/repo", "make check");
    const captured: { argv?: string[] } = {};
    await create(new SessionService(spawnDeps(store, captured, join(dir, "bare")) as any));
    expect(commandStop(settingsOf(captured.argv!))).toHaveLength(1);
  });

  test("an auto spawn whose worktree has scripts/check.sh carries it", async () => {
    const store = new SessionStore(":memory:");
    const wt = join(dir, "spawn-script");
    mkdirSync(join(wt, "scripts"), { recursive: true });
    writeFileSync(join(wt, "scripts", "check.sh"), "exit 0\n");
    const captured: { argv?: string[] } = {};
    await create(new SessionService(spawnDeps(store, captured, wt) as any));
    expect(commandStop(settingsOf(captured.argv!))).toHaveLength(1);
  });

  test("a repo with neither gets no Stop command hook", async () => {
    const store = new SessionStore(":memory:");
    const captured: { argv?: string[] } = {};
    const wt = join(dir, "bare");
    mkdirSync(wt, { recursive: true });
    await create(new SessionService(spawnDeps(store, captured, wt) as any));
    expect(commandStop(settingsOf(captured.argv!))).toEqual([]);
  });

  test("a resume re-passes the hook from the repo's current config", async () => {
    const store = new SessionStore(":memory:");
    const captured: { argv?: string[] } = {};
    const wt = join(dir, "bare");
    mkdirSync(wt, { recursive: true });
    const s = store.create({
      name: "x",
      prompt: "x",
      repoPath: "/r",
      baseBranch: "main",
      branch: "shepherd/x",
      worktreePath: wt,
      isolated: true,
      herdrSession: "default",
      herdrAgentId: "term_old",
      claudeSessionId: "abc-123",
    });
    store.update(s.id, { status: "done", lastState: "done" });
    const svc = new SessionService(spawnDeps(store, captured, wt) as any);
    await svc.resume(s.id);
    expect(commandStop(settingsOf(captured.argv!))).toEqual([]);
    withCheckCommand(store, "/r", "make check");
    store.update(s.id, { status: "done", lastState: "done" });
    await svc.resume(s.id, { force: true });
    expect(commandStop(settingsOf(captured.argv!))).toHaveLength(1);
  });
});
