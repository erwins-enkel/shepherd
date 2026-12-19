import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TAIL_MAX_CHARS, optionsFrom, tailOf } from "../scripts/stop-gate.mjs";

// The stop-gate hook (#4583) as Claude Code runs it: a node subprocess with the Stop body on
// stdin, talking to a stub agent ingress that plays both the stop-gate and heavy-slot routes.

const HOOK = resolve(import.meta.dir, "..", "scripts", "stop-gate.mjs");
const HEADER = "x-shepherd-ingress-key";
const dir = mkdtempSync(join(tmpdir(), "stop-gate-script-"));
const headerFile = join(dir, "header");
writeFileSync(headerFile, `${HEADER}: secret\n`);

type Call = { route: string; body: Record<string, unknown> };
let calls: Call[] = [];
let beginAnswer: unknown = { run: true, command: "true" };
let reportAnswer: (body: Record<string, unknown>) => unknown = () => ({ block: false });
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.headers.get(HEADER) !== "secret") return new Response("no", { status: 401 });
      const route = new URL(req.url).pathname.split("/").filter(Boolean)[3]!;
      const body = (await req.json()) as Record<string, unknown>;
      calls.push({ route, body });
      if (route === "heavy-slot")
        return Response.json(
          body.op === "acquire" ? { decision: "run", unmanaged: true } : { ok: true },
        );
      if (body.op === "begin") return Response.json(beginAnswer);
      return Response.json(reportAnswer(body));
    },
  });
});

afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  calls = [];
  beginAnswer = { run: true, command: "true" };
  reportAnswer = () => ({ block: false });
});

function hook(
  args: string[] = [],
  url: string | null = `http://127.0.0.1:${server.port}`,
): Promise<{ code: number | null; stderr: string; ms: number }> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  if (url) {
    env.SHEPHERD_AGENT_API_URL = url;
    env.SHEPHERD_SESSION_ID = "s1";
    env.SHEPHERD_INGRESS_HEADER_FILE = headerFile;
  }
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn("node", [HOOK, ...args], { cwd: dir, env });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.end(JSON.stringify({ hook_event_name: "Stop", cwd: dir }));
    child.on("exit", (code) => done({ code, stderr, ms: Date.now() - started }));
  });
}

const reports = () => calls.filter((c) => c.route === "stop-gate" && c.body.op === "report");

describe("stop-gate hook", () => {
  test("tail and option helpers", () => {
    const long = Array.from({ length: 500 }, (_, i) => `l${i} ${"x".repeat(50)}`).join("\n");
    const t = tailOf(long);
    expect(t.length).toBeLessThanOrEqual(TAIL_MAX_CHARS);
    expect(t.split("\n").length).toBeLessThanOrEqual(60);
    expect(t.endsWith(`l499 ${"x".repeat(50)}`)).toBe(true);
    expect(optionsFrom([]).deadlineMs).toBe(540_000);
    expect(optionsFrom(["--deadline-ms", "1000"]).deadlineMs).toBe(1000);
    expect(optionsFrom(["--deadline-ms", "-5"]).deadlineMs).toBe(540_000);
  });

  test("a passing check exits 0 and runs through the heavy-check slot", async () => {
    beginAnswer = { run: true, command: "echo ok > ran.txt" };
    const out = await hook();
    expect(out.code).toBe(0);
    expect(readFileSync(join(dir, "ran.txt"), "utf8").trim()).toBe("ok");
    const acquire = calls.find((c) => c.route === "heavy-slot")!;
    expect(acquire.body).toMatchObject({ op: "acquire", command: "echo ok > ran.txt" });
    expect(acquire.body.waitMs).toBeGreaterThan(0);
    expect(reports()[0]!.body).toMatchObject({ passed: true, outcome: "exit 0" });
  });

  test("a failing check blocks with exit 2 and the server's message; the report carries the capped tail", async () => {
    beginAnswer = {
      run: true,
      command: `for i in $(seq 1 300); do echo "noise $i ${"y".repeat(40)}"; done; echo FINAL >&2; exit 3`,
    };
    reportAnswer = (b) => ({ block: true, message: `blocked: ${String(b.tail).slice(-5)}` });
    const out = await hook();
    expect(out.code).toBe(2);
    expect(out.stderr).toContain("blocked: FINAL");
    const r = reports()[0]!.body;
    expect(r).toMatchObject({ passed: false, outcome: "exit 3" });
    expect(String(r.tail).length).toBeLessThanOrEqual(TAIL_MAX_CHARS);
    expect(String(r.tail).endsWith("FINAL")).toBe(true);
  });

  test("the server's give-up answer lets the Stop through", async () => {
    beginAnswer = { run: true, command: "exit 1" };
    reportAnswer = () => ({ block: false });
    expect((await hook()).code).toBe(0);
  });

  test("a cached failure from begin blocks without running anything", async () => {
    beginAnswer = { run: false, reason: "cached-failure", block: true, message: "cached boom" };
    const out = await hook();
    expect(out.code).toBe(2);
    expect(out.stderr).toContain("cached boom");
    expect(calls.map((c) => c.route)).toEqual(["stop-gate"]);
  });

  test("run:false exits 0 without running", async () => {
    beginAnswer = { run: false, reason: "ineligible" };
    expect((await hook()).code).toBe(0);
    expect(calls).toHaveLength(1);
  });

  test("a check past the deadline is killed with its process group and reported as a failed try", async () => {
    const pidFile = join(dir, "bg.pid");
    beginAnswer = { run: true, command: `sleep 60 & echo $! > ${pidFile}; wait` };
    reportAnswer = () => ({ block: true, message: "timed out block" });
    const out = await hook(["--deadline-ms", "1500"]);
    expect(out.code).toBe(2);
    expect(out.ms).toBeLessThan(10_000);
    expect(reports()[0]!.body).toMatchObject({ passed: false, outcome: "timed out after 2 s" });
    const pid = Number(readFileSync(pidFile, "utf8"));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });

  test("a slot still queued (exit 75) counts as a failed try", async () => {
    const fake = join(dir, "fake-runner.mjs");
    writeFileSync(fake, `process.stderr.write("queued: place 2\\n"); process.exit(75);\n`);
    beginAnswer = { run: true, command: "true" };
    reportAnswer = () => ({ block: true, message: "busy" });
    const out = await hook(["--runner", fake]);
    expect(out.code).toBe(2);
    expect(reports()[0]!.body).toMatchObject({
      passed: false,
      outcome: "slot busy, the check did not run",
      tail: "queued: place 2",
    });
  });

  test("fails open: no ingress, server down", async () => {
    expect((await hook([], null)).code).toBe(0);
    const down = await hook([], "http://127.0.0.1:1/");
    expect(down.code).toBe(0);
    expect(down.stderr).toContain("Stop allowed");
    expect(existsSync(join(dir, "never"))).toBe(false);
  });
});
