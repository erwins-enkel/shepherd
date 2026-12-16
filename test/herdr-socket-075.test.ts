import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { SocketHerdrDriver, selectHerdrDriver } from "../src/herdr-socket-driver";
import {
  buildWrappedArgv,
  posixShellJoin,
  sanitizeHerdrAgentName,
  type HerdrDriver,
} from "../src/herdr";
import { HerdrSocketError, type HerdrSocketClient } from "../src/herdr-socket-client";
import { setDetectedHerdrVersion } from "../src/herdr-capabilities";
import { OversizedArgvError } from "../src/argv-limit";
import { assertDecisionHandoffRefused } from "./helpers/plan-decision-service";
import { readTypedScript } from "./helpers/spawn-script";
import { SpawnCanceled } from "../src/spawn-progress";

// ── captured 0.7.5 (protocol 17) reply fixtures (shared with test/herdr-075.test.ts) ────────────
// The socket client returns `res.result`, so the driver receives the INNER result object — unwrap
// the fixtures' `{ result }` envelope here.
const FIX = join(import.meta.dir, "fixtures/herdr-responses/v0.7.5");
const result = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(FIX, `${name}.json`), "utf8")).result;

/** Fake socket client routing `request`/`requestLegacy` by method to the captured p17 replies.
 *  `agents`/`tabs` override the `agent.list`/`tab.list` bodies; `onReport`/`onSendText` inject faults. */
function mkClient(
  opts: {
    agents?: () => unknown[];
    tabs?: () => unknown[];
    onReport?: () => void;
    onSendText?: () => void;
    /** Foreground process names `pane.process_info` reports (default: the sandbox is running). */
    procs?: () => string[];
  } = {},
) {
  const rec: { method: string; params: unknown }[] = [];
  const registered = result("agent-list-registered").agents as unknown[];
  const tabListing = result("tab-list").tabs as unknown[];
  const impl = (method: string, params: unknown): unknown => {
    rec.push({ method, params });
    switch (method) {
      case "workspace.list":
        return result("workspace-list");
      case "workspace.create":
        return { type: "workspace_created" };
      case "tab.create":
        return result("tab-create");
      case "pane.send_text":
        opts.onSendText?.();
        return result("pane-send-text");
      case "pane.send_keys":
        return result("pane-send-keys");
      case "pane.process_info":
        return {
          type: "pane_process_info",
          process_info: {
            foreground_processes: (opts.procs ? opts.procs() : ["bwrap"]).map((name) => ({ name })),
          },
        };
      case "pane.report_agent_session":
        return result("report-agent-session");
      case "pane.report_agent":
        opts.onReport?.();
        return result("report-agent");
      case "agent.list":
        return { type: "agent_list", agents: opts.agents ? opts.agents() : registered };
      case "agent.read":
        return result("agent-read");
      case "tab.list":
        return { type: "tab_list", tabs: opts.tabs ? opts.tabs() : tabListing };
      default:
        return { type: "ok" };
    }
  };
  const client = { request: mock(impl), requestLegacy: mock(impl) } as unknown as HerdrSocketClient;
  return { rec, client };
}

const noCli = {} as unknown as HerdrDriver;

describe("SocketHerdrDriver — 0.7.5 (protocol 17) external-registration spawn", () => {
  let prevNcc: string | undefined;
  let prevAgentTmp: string | undefined;
  let scratch: string;
  beforeEach(() => {
    // Arm the external-registration branch and pin the wrapped-argv env so the `pane.send_text`
    // command-line assertion is deterministic (mirrors test/herdr-075.test.ts). The agent tmp dir
    // points at a scratch dir because that is where the #1967 spawn scripts land.
    setDetectedHerdrVersion("0.7.5");
    prevNcc = process.env.SHEPHERD_NODE_COMPILE_CACHE;
    process.env.SHEPHERD_NODE_COMPILE_CACHE = "/disk/ncc";
    prevAgentTmp = process.env.SHEPHERD_AGENT_TMPDIR;
    scratch = mkdtempSync(join(tmpdir(), "shepherd-socket075-"));
    process.env.SHEPHERD_AGENT_TMPDIR = scratch;
  });
  afterEach(() => {
    setDetectedHerdrVersion(null);
    if (prevNcc === undefined) delete process.env.SHEPHERD_NODE_COMPILE_CACHE;
    else process.env.SHEPHERD_NODE_COMPILE_CACHE = prevNcc;
    if (prevAgentTmp === undefined) delete process.env.SHEPHERD_AGENT_TMPDIR;
    else process.env.SHEPHERD_AGENT_TMPDIR = prevAgentTmp;
    rmSync(scratch, { recursive: true, force: true });
  });

  it.each(["takeover", "replace", "empty"] as const)(
    "guarded socket handoff rolls back its own prepared tab and script after %s",
    async (change) => {
      const { rec, client } = mkClient();
      const driver = new SocketHerdrDriver(client, noCli);
      await assertDecisionHandoffRefused(driver, scratch, change);
      expect(rec.filter((r) => r.method.startsWith("pane.send"))).toEqual([]);
      expect(rec.filter((r) => r.method === "tab.close")).toEqual([
        { method: "tab.close", params: { tab_id: "t_075" } },
      ]);
    },
  );

  it("legacy socket refuses an unreserved plan decision before agent.start or squatter eviction", async () => {
    setDetectedHerdrVersion("0.7.4");
    const { rec, client } = mkClient();
    const driver = new SocketHerdrDriver(client, noCli);
    await assertDecisionHandoffRefused(driver, null, "empty");
    expect(rec.filter((r) => r.method === "agent.start")).toEqual([]);
    expect(rec.filter((r) => r.method === "tab.close")).toEqual([
      { method: "tab.close", params: { tab_id: "t_075" } },
    ]);
  });

  it("pane.send_text propagates E2BIG without retry or Enter", async () => {
    const { rec, client } = mkClient({
      onSendText: () => {
        throw Object.assign(new Error("too large"), { code: "E2BIG" });
      },
    });
    const driver = new SocketHerdrDriver(client, noCli);
    await expect(driver.start("planner", "/wt/a", ["codex"])).rejects.toBeInstanceOf(
      OversizedArgvError,
    );
    expect(rec.filter((r) => r.method === "pane.send_text")).toHaveLength(1);
    expect(rec.filter((r) => r.method === "pane.send_keys")).toEqual([]);
  });

  it("start() SANDBOXED: runs the wrapped argv in the root pane, registers, resolves by pane_id (no pane.close)", async () => {
    const { rec, client } = mkClient();
    const driver = new SocketHerdrDriver(client, noCli, async () => {});

    // bwrap in argv → sandboxed → herdr can't observe it → must register.
    const agent = await driver.start("review-task-09", "/wt/a", ["bwrap", "--", "claude", "go"]);

    // resolved from agent.list by the pane we ran in — its terminal_id is the id Shepherd keys on
    expect(agent.terminalId).toBe("term_075");
    expect(agent.paneId).toBe("p_075");
    expect(rec.map((r) => r.method)).toEqual([
      "workspace.list",
      "tab.create",
      "pane.send_text",
      "pane.send_keys",
      // herdr 0.9.2 (#4687) drops a self-reported agent on an idle shell: register only once the
      // pane is seen running the sandbox.
      "pane.process_info",
      "pane.report_agent_session",
      "pane.report_agent",
      "agent.list",
    ]);
    expect(rec.find((r) => r.method === "pane.process_info")!.params).toEqual({ pane_id: "p_075" });
    // the run reuses the root pane — no leftover shell pane to close
    expect(rec.some((r) => r.method === "pane.close")).toBe(false);

    // `sh '<script>'` is typed into the root pane, then submitted — the wrapped argv itself rides
    // the script, so the typed line can never outgrow the tty's MAX_INPUT (#1967). The script execs
    // the argv byte-identically to what the pre-#1967 transport typed.
    const sendText = rec.find((r) => r.method === "pane.send_text")!.params as {
      pane_id: string;
      text: string;
    };
    expect(sendText.pane_id).toBe("p_075");
    expect(readTypedScript(sendText.text)).toContain(
      `exec ${posixShellJoin(buildWrappedArgv(["bwrap", "--", "claude", "go"]))}`,
    );
    expect(rec.find((r) => r.method === "pane.send_keys")!.params).toEqual({
      pane_id: "p_075",
      keys: ["Enter"],
    });

    // register pair carries the sanitized name + a stable per-pane session id
    expect(rec.find((r) => r.method === "pane.report_agent_session")!.params).toMatchObject({
      pane_id: "p_075",
      source: "shepherd",
      agent: sanitizeHerdrAgentName("review-task-09"),
      agent_session_id: "shepherd-p_075",
    });
    expect(rec.find((r) => r.method === "pane.report_agent")!.params).toMatchObject({
      pane_id: "p_075",
      source: "shepherd",
      agent: sanitizeHerdrAgentName("review-task-09"),
      state: "working",
    });
  });

  it("start() SANDBOXED: polls the pane past its shell before registering", async () => {
    let probes = 0;
    const { rec, client } = mkClient({ procs: () => (++probes < 3 ? ["zsh"] : ["bwrap"]) });
    const driver = new SocketHerdrDriver(client, noCli, async () => {});

    await driver.start("review-task-09", "/wt/a", ["bwrap", "--", "claude", "go"]);

    const methods = rec.map((r) => r.method);
    expect(probes).toBe(3);
    expect(methods.lastIndexOf("pane.process_info")).toBeLessThan(
      methods.indexOf("pane.report_agent_session"),
    );
  });

  it("start() SANDBOXED: a pane that never leaves its shell still registers (fail-open)", async () => {
    let clock = 0;
    const { rec, client } = mkClient({ procs: () => ["zsh"] });
    const driver = new SocketHerdrDriver(
      client,
      noCli,
      async (ms) => {
        clock += ms;
      },
      () => clock,
    );
    const warn = console.warn;
    console.warn = () => {};
    try {
      const agent = await driver.start("review-task-09", "/wt/a", ["bwrap", "--", "claude", "go"]);
      expect(agent.terminalId).toBe("term_075");
    } finally {
      console.warn = warn;
    }
    expect(clock).toBeGreaterThanOrEqual(5_000);
    expect(rec.some((r) => r.method === "pane.report_agent_session")).toBe(true);
  });

  it("start() TRUSTED: registers NOTHING and resolves by herdr auto-detection", async () => {
    const { rec, client } = mkClient();
    const driver = new SocketHerdrDriver(client, noCli, async () => {});

    // no bwrap → trusted → herdr auto-detects it → register nothing (a push would freeze it).
    const agent = await driver.start("review-task-09", "/wt/a", ["claude", "go"]);
    expect(agent.terminalId).toBe("term_075");
    expect(rec.some((r) => r.method === "pane.report_agent_session")).toBe(false);
    expect(rec.some((r) => r.method === "pane.report_agent")).toBe(false);
    // still typed the argv + resolved via agent.list
    expect(rec.some((r) => r.method === "pane.send_text")).toBe(true);
    expect(rec.some((r) => r.method === "agent.list")).toBe(true);
  });

  it("start() TRUSTED: the 30s auto-detect budget is wall-clock, list latency included", async () => {
    let clock = 0;
    let listCalls = 0;
    const { client } = mkClient({
      agents: () => {
        listCalls++;
        clock += 1_000;
        return [];
      },
    });
    const driver = new SocketHerdrDriver(
      client,
      noCli,
      async (ms) => {
        clock += ms;
      },
      () => clock,
    );
    await expect(driver.start("review-task-09", "/wt/a", ["claude", "go"])).rejects.toThrow(
      /not auto-detected/,
    );
    expect(clock).toBeLessThanOrEqual(31_500);
    expect(listCalls).toBeLessThan(25);
  });

  it("start() SANDBOXED: a cancel after the run rolls the tab back, registering nothing", async () => {
    // Socket sibling of the CLI driver's checkpoint test: the sandboxed branch resolves through a
    // quick registration, so without a check right after the run it would hand back a live agent
    // for a spawn the operator had already cancelled.
    const controller = new AbortController();
    const { rec, client } = mkClient({ onSendText: () => controller.abort() });
    const driver = new SocketHerdrDriver(client, noCli, async () => {});

    await expect(
      driver.start("review-task-09", "/wt/a", ["bwrap", "--", "claude", "go"], undefined, {
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(SpawnCanceled);

    expect(rec.some((r) => r.method === "pane.report_agent_session")).toBe(false);
    expect(rec.some((r) => r.method === "tab.close")).toBe(true);
  });

  it("start(): a cancel before anything is created never reaches tab.create", async () => {
    const controller = new AbortController();
    controller.abort();
    const { rec, client } = mkClient();
    const driver = new SocketHerdrDriver(client, noCli, async () => {});

    await expect(
      driver.start("review-task-09", "/wt/a", ["claude", "go"], undefined, {
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(SpawnCanceled);

    expect(rec.some((r) => r.method === "tab.create")).toBe(false);
  });

  it("start() SANDBOXED: rolls back the freshly created tab when registration fails", async () => {
    const { rec, client } = mkClient({
      onReport: () => {
        throw new HerdrSocketError("report_failed", "boom");
      },
    });
    const driver = new SocketHerdrDriver(client, noCli, async () => {});

    await expect(driver.start("t", "/wt/a", ["bwrap", "--", "claude"])).rejects.toThrow();
    expect(rec).toContainEqual({ method: "tab.close", params: { tab_id: "t_075" } });
  });

  // ── agent_name_taken squatter eviction keys on the TAB label too (#2033) ──────
  //
  // Socket sibling of the CLI driver's coverage. 0.7.5 sends no `agent.name`, so the old
  // `a.name === agentName` filter selected the empty set: nothing evicted, all three attempts
  // re-collided, and the spawn failed with `agent_name_taken` instead of self-healing.

  /** The squatter (`t_sq`), plus OUR OWN freshly-created pane — both tabs carry the same label. */
  const collidingAgents = () => [
    {
      agent: "review-task-09",
      agent_status: "working",
      cwd: "/wt/a",
      pane_id: "p_sq",
      tab_id: "t_sq",
      terminal_id: "term_sq",
      workspace_id: "w1",
    },
    {
      agent: "review-task-09",
      agent_status: "working",
      cwd: "/wt/a",
      pane_id: "p_075",
      tab_id: "t_075",
      terminal_id: "term_075",
      workspace_id: "w1",
    },
  ];
  const collidingTabs = () => [
    { tab_id: "t_sq", label: "review TASK-09", workspace_id: "w1" },
    { tab_id: "t_075", label: "review TASK-09", workspace_id: "w1" },
  ];

  it("start() SANDBOXED: a register collision evicts the squatter by TAB label, then retries", async () => {
    let reports = 0;
    const { rec, client } = mkClient({
      agents: collidingAgents,
      tabs: collidingTabs,
      onReport: () => {
        if (++reports === 1) throw new HerdrSocketError("agent_name_taken", "name in use");
      },
    });
    const driver = new SocketHerdrDriver(client, noCli, async () => {});

    const agent = await driver.start("review TASK-09", "/wt/a", ["bwrap", "--", "claude", "go"]);

    // The squatter is resolvable ONLY via its tab label — `agent.name` is absent on every record.
    expect(rec).toContainEqual({ method: "tab.close", params: { tab_id: "t_sq" } });
    expect(reports).toBe(2); // the retry actually made progress
    expect(agent.terminalId).toBe("term_075");
  });

  it("start() SANDBOXED: the eviction never closes the tab the spawn just created", async () => {
    // Our own tab was labelled with the same name moments earlier, so it matches by construction.
    let reports = 0;
    const { rec, client } = mkClient({
      agents: collidingAgents,
      tabs: collidingTabs,
      onReport: () => {
        if (++reports === 1) throw new HerdrSocketError("agent_name_taken", "name in use");
      },
    });
    const driver = new SocketHerdrDriver(client, noCli, async () => {});

    await driver.start("review TASK-09", "/wt/a", ["bwrap", "--", "claude", "go"]);

    const closed = rec
      .filter((r) => r.method === "tab.close")
      .map((r) => (r.params as { tab_id: string }).tab_id);
    expect(closed).toContain("t_sq");
    expect(closed).not.toContain("t_075");
  });

  it("start() records the spawn handle: a later stop() closes the recorded tab (agent-list-free)", async () => {
    // tab.list label matches the start name so the recorded-tab-first close fires without agent.list
    const { rec, client } = mkClient({
      tabs: () => [{ tab_id: "t_075", label: "review-task-09" }],
    });
    const driver = new SocketHerdrDriver(client, noCli);
    await driver.start("review-task-09", "/wt/a", ["claude"]);
    const startEnd = rec.length;

    await driver.stop("term_075");

    // Second `tab.list` = closeTab's last-tab check (#2039). The tab IS its workspace's sole one,
    // so the trailing `workspace.list` is the rebuild probe; this fixture reports a surviving
    // workspace, so no `workspace.create` follows.
    expect(rec.slice(startEnd).map((r) => r.method)).toEqual([
      "tab.list",
      "tab.list",
      "tab.close",
      "workspace.list",
    ]);
    expect(rec.find((r) => r.method === "tab.close")!.params).toEqual({ tab_id: "t_075" });
  });

  it("send() writes literal text to the resolved pane via pane.send_text", async () => {
    const { rec, client } = mkClient();
    const driver = new SocketHerdrDriver(client, noCli);

    await driver.send("term_075", "hello");

    expect(rec.map((r) => r.method)).toEqual(["agent.list", "pane.send_text"]);
    expect(rec[1]!.params).toEqual({ pane_id: "p_075", text: "hello" });
  });

  it("send() maps a lone CR to pane.send_keys Enter", async () => {
    const { rec, client } = mkClient();
    const driver = new SocketHerdrDriver(client, noCli);

    await driver.send("term_075", "\r");

    expect(rec.map((r) => r.method)).toEqual(["agent.list", "pane.send_keys"]);
    expect(rec[1]!.params).toEqual({ pane_id: "p_075", keys: ["Enter"] });
  });

  it("send() throws when the terminal has no live pane (never a silent drop)", async () => {
    const { client } = mkClient({ agents: () => [] });
    const driver = new SocketHerdrDriver(client, noCli);

    await expect(driver.send("gone", "hi")).rejects.toThrow(/no live pane/);
  });

  it("readAsync() resolves the pane_id and reads it", async () => {
    const { rec, client } = mkClient();
    const driver = new SocketHerdrDriver(client, noCli);

    const text = await driver.readAsync("term_075", "visible", 50);

    expect(text).toBe("● Ready.\n> ");
    expect(rec.map((r) => r.method)).toEqual(["agent.list", "agent.read"]);
    expect(rec[1]!.params).toEqual({
      target: "p_075",
      source: "visible",
      lines: 50,
      format: "text",
    });
  });

  it("readAsync() returns '' when the pane is gone", async () => {
    const { client } = mkClient({ agents: () => [] });
    const driver = new SocketHerdrDriver(client, noCli);

    expect(await driver.readAsync("gone")).toBe("");
  });

  it("relabel() renames the pane with a sanitized label and the tab with the raw label", async () => {
    const { rec, client } = mkClient();
    const driver = new SocketHerdrDriver(client, noCli);

    await driver.relabel("term_075", "Fresh Name!");

    expect(rec.map((r) => r.method)).toEqual(["agent.list", "agent.rename", "tab.rename"]);
    expect(rec[1]!.params).toEqual({
      target: "p_075",
      name: sanitizeHerdrAgentName("Fresh Name!"),
    });
    expect(rec[2]!.params).toEqual({ tab_id: "t_075", label: "Fresh Name!" });
  });
});

// ── #1944: the socket path cannot surface a kernel E2BIG ─────────────────────
//
// The argv crosses a socket to the daemon, which execs it out of our reach and fails opaquely —
// so both chokepoints check the per-element limit PROACTIVELY, before their retry loops.
describe.skipIf(process.platform !== "linux")("SocketHerdrDriver — #1944 argv ceiling", () => {
  let prevNcc: string | undefined;
  beforeEach(() => {
    setDetectedHerdrVersion("0.7.5");
    prevNcc = process.env.SHEPHERD_NODE_COMPILE_CACHE;
    process.env.SHEPHERD_NODE_COMPILE_CACHE = "/disk/ncc";
  });
  afterEach(() => {
    setDetectedHerdrVersion(null);
    if (prevNcc === undefined) delete process.env.SHEPHERD_NODE_COMPILE_CACHE;
    else process.env.SHEPHERD_NODE_COMPILE_CACHE = prevNcc;
  });

  const huge = () => "x".repeat(200_000);

  it("0.7.5 pane.send_text path: refuses ONCE, before typing anything", async () => {
    const { rec, client } = mkClient();
    const driver = new SocketHerdrDriver(client, noCli, async () => {});

    await expect(
      driver.start("review-task-09", "/wt/a", ["bwrap", "--", "claude", "-p", huge()]),
    ).rejects.toBeInstanceOf(OversizedArgvError);

    // Nothing was typed into the pane, and the bounded retry never spun.
    expect(rec.filter((r) => r.method === "pane.send_text")).toHaveLength(0);
    expect(rec.some((r) => r.method === "pane.send_keys")).toBe(false);
  });

  it("≤0.7.4 agent.start path: refuses ONCE, without burning collision retries", async () => {
    setDetectedHerdrVersion("0.7.4");
    const { rec, client } = mkClient();
    const driver = new SocketHerdrDriver(client, noCli, async () => {});

    await expect(
      driver.start("review-task-09", "/wt/a", ["claude", "-p", huge()]),
    ).rejects.toBeInstanceOf(OversizedArgvError);

    expect(rec.filter((r) => r.method === "agent.start")).toHaveLength(0);
  });

  it("an argv UNDER the limit is untouched on both paths", async () => {
    const { client } = mkClient();
    const driver = new SocketHerdrDriver(client, noCli, async () => {});
    await expect(driver.start("t", "/wt/a", ["bwrap", "--", "claude", "go"])).resolves.toBeTruthy();
  });
});

describe("selectHerdrDriver — protocol 17", () => {
  it("activates the socket driver on protocol 17 via the default supported set", async () => {
    const client = {
      ping: mock(() => Promise.resolve({ protocol: 17 })),
      close: mock(() => undefined),
    };
    const driver = await selectHerdrDriver({
      enabled: true,
      makeCli: () => noCli,
      makeClient: () => client as unknown as HerdrSocketClient,
    });

    expect(driver).toBeInstanceOf(SocketHerdrDriver);
    expect(client.close).not.toHaveBeenCalled();
  });
});
