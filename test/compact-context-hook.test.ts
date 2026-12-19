import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { config } from "../src/config";
import { SessionService, spawnSettingsOverlay } from "../src/service";
import {
  buildCompactContextFragment,
  compactContextMembranePaths,
} from "../src/compact-context-hook";
import { SessionStore } from "../src/store";
import { hookOutput } from "../scripts/compact-context.mjs";
import { inlineSpawnFiles } from "./helpers/spawn-files";

// The lasting-steer compact hook (#4590): its overlay wiring, and the script as Claude Code runs it
// (a node subprocess with the SessionStart body on stdin) against a stub agent ingress.

const dir = mkdtempSync(join(tmpdir(), "compact-context-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Hook = { type: string; command?: string; timeout?: number };
type Entry = { matcher?: string; hooks: Hook[] };
const sessionStart = (overlay: { hooks?: { SessionStart?: Entry[] } }): Entry[] =>
  overlay.hooks?.SessionStart ?? [];
const commandEntries = (overlay: Parameters<typeof sessionStart>[0]) =>
  sessionStart(overlay).filter((e) => e.hooks.some((h) => h.type === "command"));

describe("compact-context overlay", () => {
  test("the fragment runs the script under the bound node, on compact only", () => {
    expect(buildCompactContextFragment({ interpreter: "/n/node", scriptPath: "/s/c.mjs" })).toEqual(
      {
        SessionStart: [
          {
            matcher: "compact",
            hooks: [{ type: "command", command: "'/n/node' '/s/c.mjs'", timeout: 10 }],
          },
        ],
      },
    );
    expect(compactContextMembranePaths().map((p) => p.split("/").at(-1))).toEqual([
      "compact-context.mjs",
      "heavy-slot.mjs",
    ]);
  });

  test("rides after the ingest's http SessionStart entry; absent leaves the overlay unchanged", () => {
    const prev = config.hooksIngest;
    try {
      config.hooksIngest = true;
      const hooks = { sessionId: "s1", baseUrl: "http://127.0.0.1:1", token: null };
      const on = JSON.parse(spawnSettingsOverlay({ hooks, compactContext: true }));
      expect(sessionStart(on).map((e) => [e.matcher, e.hooks[0]!.type])).toEqual([
        ["*", "http"],
        ["compact", "command"],
      ]);
      expect(commandEntries(JSON.parse(spawnSettingsOverlay({ hooks })))).toEqual([]);
      config.hooksIngest = false;
      expect(sessionStart(JSON.parse(spawnSettingsOverlay({ compactContext: true })))).toHaveLength(
        1,
      );
      expect(spawnSettingsOverlay({ compactContext: false })).toBe(spawnSettingsOverlay());
    } finally {
      config.hooksIngest = prev;
    }
  });

  test("a task spawn and its resume both carry the hook", async () => {
    const store = new SessionStore(":memory:");
    const captured: { argv?: string[] } = {};
    const wt = join(dir, "wt");
    mkdirSync(wt, { recursive: true });
    const svc = new SessionService({
      store,
      namer: async () => "repo-task",
      worktree: {
        ensureBaseRef: async () => {},
        branchExists: () => false,
        create: () => ({ worktreePath: wt, branch: "shepherd/repo-task", isolated: true }),
        remove: () => {},
      },
      herdr: {
        start: async (_n: string, _c: string, argv: string[]) => {
          captured.argv = inlineSpawnFiles(argv);
          return { terminalId: "t1" };
        },
        listAsync: async () => [],
        stop: async () => {},
        send: () => {},
      },
      transcriptExists: () => true,
    } as any);
    const settings = () =>
      JSON.parse(captured.argv![captured.argv!.indexOf("--settings") + 1]!) as Parameters<
        typeof sessionStart
      >[0];
    const s = await svc.create({
      repoPath: "/repo",
      baseBranch: "main",
      prompt: "do it",
      model: null,
      images: [],
    });
    expect(commandEntries(settings())).toHaveLength(1);
    captured.argv = undefined;
    store.update(s.id, { status: "done", lastState: "done", claudeSessionId: "abc-123" });
    await svc.resume(s.id, { force: true });
    expect(commandEntries(settings())).toHaveLength(1);
  });
});

const SCRIPT = resolve(import.meta.dir, "..", "scripts", "compact-context.mjs");
const HEADER = "x-shepherd-ingress-key";
const headerFile = join(dir, "header");
let context: string | null = null;
let reads = 0;
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  writeFileSync(headerFile, `${HEADER}: secret\n`);
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      if (req.headers.get(HEADER) !== "secret") return new Response("no", { status: 401 });
      if (new URL(req.url).pathname !== "/api/sessions/s1/lasting-context")
        return new Response("no", { status: 404 });
      reads++;
      return Response.json({ additionalContext: context });
    },
  });
});
afterAll(() => server.stop(true));
beforeEach(() => {
  context = null;
  reads = 0;
});

function hook(
  source: string,
  url: string | null = `http://127.0.0.1:${server.port}`,
): Promise<{ code: number | null; stdout: string }> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  if (url) {
    env.SHEPHERD_AGENT_API_URL = url;
    env.SHEPHERD_SESSION_ID = "s1";
    env.SHEPHERD_INGRESS_HEADER_FILE = headerFile;
  }
  return new Promise((done) => {
    const child = spawn("node", [SCRIPT], { cwd: dir, env });
    let stdout = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stdin.end(JSON.stringify({ hook_event_name: "SessionStart", source }));
    child.on("exit", (code) => done({ code, stdout }));
  });
}

describe("compact-context script", () => {
  test("hookOutput: empty or non-string → nothing", () => {
    expect(hookOutput(null)).toBe("");
    expect(hookOutput("")).toBe("");
    expect(JSON.parse(hookOutput("x"))).toEqual({
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "x" },
    });
  });

  test("compact with lasting steers prints them as SessionStart additionalContext", async () => {
    context = "LASTING OPERATOR CONSTRAINTS …\n1. never touch src/a.ts";
    const out = await hook("compact");
    expect(out.code).toBe(0);
    expect(JSON.parse(out.stdout).hookSpecificOutput).toEqual({
      hookEventName: "SessionStart",
      additionalContext: context,
    });
  });

  test("compact with none prints nothing", async () => {
    const out = await hook("compact");
    expect(out).toEqual({ code: 0, stdout: "" });
    expect(reads).toBe(1);
  });

  test("startup and resume never ask Shepherd and add nothing", async () => {
    context = "should not appear";
    for (const source of ["startup", "resume", "clear"])
      expect(await hook(source)).toEqual({ code: 0, stdout: "" });
    expect(reads).toBe(0);
  });

  test("fails open: no ingress env, or Shepherd unreachable", async () => {
    context = "x";
    expect(await hook("compact", null)).toEqual({ code: 0, stdout: "" });
    expect(await hook("compact", "http://127.0.0.1:1")).toEqual({ code: 0, stdout: "" });
  });
});
