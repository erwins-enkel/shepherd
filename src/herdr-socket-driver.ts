import { HerdrSocketClient } from "./herdr-socket-client";
import { assertArgvWithinLimit, isArgvTooLarge, oversizedFromArgv } from "./argv-limit";
import { recordPowerPane } from "./power-panes";
import {
  HerdrDriver,
  HerdrSpawnUnsupportedError,
  TabLedger,
  agentsHoldingName,
  awaitPaneLeftShell,
  buildWrappedArgv,
  classifyPaneWrite,
  createSerializer,
  isHeadlessCodexExec,
  isLastTabInWorkspace,
  isNameTakenError,
  parseAgentInfo,
  parseAgents,
  parseProcs,
  parseReadText,
  parseTabs,
  readTabLabels,
  resolvePaneId,
  refuseUnreservedPlanDecision,
  type GuardedPlanDecisionStart,
  type PlanDecisionStartGuard,
  sanitizeHerdrAgentName,
  stopViaRecordedTab,
  type HerdrAgent,
  type HerdrStartOptions,
  type HerdrTab,
  type IHerdrDriver,
  type PositionedPaneHistory,
} from "./herdr";
import type { RequestPaneAgentState } from "./generated/herdr-protocol";
import { config, HERDR_SOCKET_SUPPORTED_PROTOCOLS } from "./config";
import {
  detectedHerdrVersion,
  herdrSpawnSupported,
  herdrUsesExternalRegistrationSpawn,
} from "./herdr-capabilities";
import { prepareSpawnScript } from "./spawn-script";
import { SpawnCanceled } from "./spawn-progress";
import { sleep as defaultSleep } from "./async";

/**
 * Socket-backed `IHerdrDriver` (issues #1529, #1553, #1567): routes the async read surface —
 * `listAsync`/`readAsync`/`paneForegroundProcs` (#1529) — and the entire async write surface —
 * `start`/`stop`/`relabel`/`closeTab` (#1553) plus `send` (#1567) — over herdr's Unix-socket
 * JSON-RPC transport (`HerdrSocketClient`, one connection per request), avoiding a CLI spawn
 * per call.
 *
 * `panesAsync` and `startShellTab` delegate to a wrapped CLI `HerdrDriver` (see each method).
 */
export class SocketHerdrDriver implements IHerdrDriver {
  /** Serializes `start` so concurrent spawns can't race the workspace/tab orchestration
   *  across the socket round-trips' async yield points (issue #1553). */
  private serializeStart = createSerializer();

  /** Serializes `closeTab` so concurrent reapers can't both clear the last-tab check and
   *  delete the workspace between them (#2039). Separate from `serializeStart` — a spawn
   *  rollback calls `closeTab` from inside that chain. */
  private serializeClose = createSerializer();

  /** Spawn-handle registry: authoritative tabId per started terminalId (#1852). Owned
   *  here, not shared with the wrapped CLI driver — all starts/stops route through
   *  this driver when the socket transport is active. */
  private ledger = new TabLedger();

  constructor(
    private client: HerdrSocketClient,
    private cli: HerdrDriver,
    /** Injectable delay for the trusted-spawn auto-detect poll; overridden in tests to run instantly. */
    private sleep: (ms: number) => Promise<void> = (ms) => defaultSleep(ms, { unref: true }),
    /** Injectable clock for the auto-detect deadline; tests pair it with a fake `sleep`. */
    private now: () => number = Date.now,
  ) {}

  // ── Socket-backed async reads ────────────────────────────────────────────

  async listAsync(): Promise<HerdrAgent[]> {
    return parseAgents(await this.client.request("agent.list", {}));
  }

  async readAsync(
    target: string,
    source: "visible" | "recent" = "visible",
    lines = 200,
  ): Promise<string> {
    // 0.7.5 addresses reads by pane_id (terminal_id/label are rejected as agent_not_found — #1890);
    // ≤0.7.4 is identity. A gone pane resolves to null → "" (matches the CLI readAsync).
    const resolved = await this.resolveTarget(target);
    if (resolved === null) return "";
    return parseReadText(
      await this.client.request("agent.read", { target: resolved, source, lines, format: "text" }),
    );
  }

  async readRecentHistory(
    target: string,
    visible: string,
    menuRow: number,
    previousBoundary?: number,
  ): Promise<PositionedPaneHistory | null> {
    const paneId = await this.resolveTarget(target);
    if (!paneId) return null;
    const revision = await this.paneHistoryRevision(paneId, 0);
    const frame = await this.paneHistoryGeometry(paneId);
    if (!frame || frame.scroll.offset_from_bottom !== 0 || menuRow >= frame.scroll.viewport_rows)
      return null;
    const snapshot = await this.client.request("agent.read", {
      target: paneId,
      source: "visible",
      format: "text",
    });
    if (
      snapshot.type !== "pane_read" ||
      snapshot.read.pane_id !== paneId ||
      snapshot.read.text !== visible
    )
      return null;
    const boundary = frame.scroll.max_offset_from_bottom + menuRow;
    const start = previousBoundary ?? boundary;
    if (start < 1 || boundary < start || boundary - start > 200) return null;
    const select = (from: number, until: number) =>
      this.readPaneHistoryRows(paneId, revision, from, until);
    const [origin, preceding, previous] = await Promise.all([
      select(0, 1),
      select(Math.max(0, boundary - 8), boundary),
      previousBoundary === undefined
        ? null
        : Promise.all([select(Math.max(0, start - 8), start), select(start, boundary)]),
    ]);
    const finalFrame = await this.paneHistoryGeometry(paneId);
    const finalRevision = await this.paneHistoryRevision(paneId, 0);
    if (
      !origin.trim() ||
      !preceding.trim() ||
      revision !== finalRevision ||
      JSON.stringify(frame) !== JSON.stringify(finalFrame)
    )
      return null;
    return {
      paneId,
      terminalId: frame.terminalId,
      width: frame.width,
      boundary,
      origin,
      preceding,
      previous: previous ? { preceding: previous[0], appended: previous[1] } : null,
    };
  }

  private async paneHistoryGeometry(paneId: string) {
    const info = await this.client.request("pane.get", { pane_id: paneId });
    const layout = await this.client.request("pane.layout", { pane_id: paneId });
    if (info.type !== "pane_info" || !info.pane.scroll || layout.type !== "pane_layout")
      return null;
    const pane = layout.layout.panes.find((candidate) => candidate.pane_id === paneId);
    return pane
      ? { terminalId: info.pane.terminal_id, scroll: info.pane.scroll, width: pane.rect.width }
      : null;
  }

  private async paneHistoryRevision(paneId: string, row: number): Promise<number> {
    const result = await this.client.request("pane.copy_motion", {
      pane_id: paneId,
      cursor: { row, col: 0 },
      motion: "line_end",
    });
    if (result.type !== "pane_copy_motion") throw new Error("invalid pane revision");
    return result.content_revision;
  }

  private async readPaneHistoryRows(
    paneId: string,
    revision: number,
    from: number,
    until: number,
  ): Promise<string> {
    if (from === until) return "";
    const last = await this.client.request("pane.copy_motion", {
      pane_id: paneId,
      content_revision: revision,
      cursor: { row: until - 1, col: 0 },
      motion: "line_end",
    });
    if (last.type !== "pane_copy_motion" || last.cursor.row !== until - 1)
      throw new Error("invalid pane history boundary");
    const result = await this.client.request("pane.selection.read", {
      pane_id: paneId,
      content_revision: revision,
      anchor: { row: from, col: 0 },
      cursor: last.cursor,
    });
    if (result.type !== "pane_selection") throw new Error("invalid pane history selection");
    return result.text;
  }

  /**
   * Map a session `terminal_id` to the target the current herdr wants for read/rename. ≤0.7.4:
   * identity. 0.7.5: the agent's `pane_id`, resolved from a fresh `agent list` (null when the pane
   * is gone, so callers can no-op). Mirrors `HerdrDriver.resolveTargetAsync`.
   */
  private async resolveTarget(terminalId: string): Promise<string | null> {
    if (!herdrUsesExternalRegistrationSpawn()) return terminalId;
    return resolvePaneId(await this.listAsync(), terminalId);
  }

  /**
   * A rejected `request()` (socket/herdr error) propagates — matches the CLI
   * `paneForegroundProcs` contract, where callers must distinguish a shell-only pane
   * (`["zsh"]`) from a genuinely failed lookup. `parseProcs` already returns `[]` for a
   * well-formed-but-empty reply, so no separate empty-case handling is needed here.
   */
  async paneForegroundProcs(paneId: string): Promise<string[]> {
    return parseProcs(await this.client.request("pane.process_info", { pane_id: paneId }));
  }

  /** Socket-backed async tab list — feeds the recorded-tab verification in `stop()` (#1852). */
  async tabsAsync(): Promise<HerdrTab[]> {
    return parseTabs(await this.client.request("tab.list", {}));
  }

  // ── Delegated to the CLI driver (unchanged) ──────────────────────────────

  /** Delegates to the CLI driver's async runner — already non-blocking, and pane liveness is a
   *  low-rate poller read, so a socket-native pane list buys nothing here. */
  panesAsync() {
    return this.cli.panesAsync();
  }

  /** Clean-terminal spawn (pane-direct `tab create`, no agent) — delegates to the CLI driver:
   *  that exact path is live-probe-verified, and a bare tab create involves none of the
   *  agent-registration machinery the socket transport exists to accelerate. */
  startShellTab(cwd: string, label: string, env?: Record<string, string>) {
    return this.cli.startShellTab(cwd, label, env);
  }

  // ── Socket-backed async writes (issues #1553, #1567) ─────────────────────

  /**
   * Write literal text to an agent's PTY (issue #1567). A rejected `request()` propagates —
   * `send` has never been best-effort: `haltAll` catches per-agent so one dead pane can't abort
   * the e-stop sweep, and a failed steer must report "not delivered" rather than silently drop.
   * Deliberately NOT serialized here: ordering a multi-send sequence is the caller's contract
   * (`SessionService.sendSteerTo` serializes its bracket-paste + CR pair), and serializing at the
   * driver would also stall unrelated panes behind a slow one.
   */
  async send(target: string, text: string): Promise<void> {
    if (!herdrUsesExternalRegistrationSpawn()) {
      // ≤0.7.4: `agent.send` was removed from the vendored protocol-17 types (replaced by
      // `agent.send_keys`) but is still valid on a live ≤0.7.4 server, so reach it via the legacy
      // escape — keeps the ≤p16 wire behavior byte-identical. See `HerdrSocketClient.requestLegacy`.
      await this.client.requestLegacy("agent.send", { target, text });
      return;
    }
    // 0.7.5: `agent.send` returns `agent_not_ready` on a registered-but-undetected sandboxed agent,
    // so write to the resolved `pane_id` via `pane.send_text` / `pane.send_keys` (mirrors the CLI
    // `send`). Never best-effort: a gone pane throws rather than silently dropping the steer.
    const paneId = resolvePaneId(await this.listAsync(), target);
    if (!paneId) throw new Error(`herdr: no live pane for terminal ${target} (send)`);
    const write = classifyPaneWrite(text);
    if (write.kind === "keys") {
      await this.client.request("pane.send_keys", { pane_id: paneId, keys: write.keys });
    } else {
      await this.client.request("pane.send_text", { pane_id: paneId, text: write.text });
    }
  }

  /**
   * Spawn an agent over the socket, mirroring `HerdrDriver.start`'s orchestration:
   * ensure a workspace → create a dedicated tab → `agent.start` (with collision-retry) →
   * close the leftover shell pane → resolve the `HerdrAgent`. As on the CLI path, the
   * `agent.start` reply carries the started agent's full `AgentInfo` (terminal_id/tab_id/…),
   * so no post-start re-list is needed. Serialized to preserve start atomicity.
   */
  start(
    name: string,
    cwd: string,
    argv: string[],
    env?: Record<string, string>,
    opts?: HerdrStartOptions,
  ): Promise<HerdrAgent> {
    // Same unsupported-herdr guard as the CLI driver (defensive: the socket only activates on a
    // supported protocol, but the version ceiling is the source of truth). See #1889.
    if (!herdrSpawnSupported()) throw new HerdrSpawnUnsupportedError(detectedHerdrVersion());
    return this.serializeStart(() =>
      // 0.7.5 (protocol 17) can't launch the wrapped argv through `agent.start`; use the
      // external-registration path instead (#1892), mirroring `HerdrDriver.startImpl075`.
      // ≤0.7.4 keeps the legacy `agent.start` path.
      herdrUsesExternalRegistrationSpawn()
        ? this.startImpl075(name, cwd, argv, env, opts)
        : this.startImpl(name, cwd, argv, env, opts),
    );
  }

  readonly startPlanDecision: GuardedPlanDecisionStart = this.start;

  /**
   * herdr 0.7.5 (protocol 17) spawn via EXTERNAL REGISTRATION — the socket sibling of
   * `HerdrDriver.startImpl075` (#1892). `agent.start` can't express Shepherd's `env`-shim + `bwrap`
   * argv wrap, so instead: `tab.create` → run the wrapped argv in the tab's root pane → register the
   * agent (`pane.report_agent_session` + `pane.report_agent`) so `agent.list` surfaces it → resolve
   * the started `HerdrAgent` from the live list by `pane_id`. Preserves the dedicated-tab +
   * `TabLedger` teardown semantics of the ≤0.7.4 path; the wrapped argv flows in byte-identically.
   * Unlike the ≤0.7.4 path there is NO leftover shell pane to close — the run reuses the root pane.
   */
  private async startImpl075(
    name: string,
    cwd: string,
    argv: string[],
    env?: Record<string, string>,
    opts?: HerdrStartOptions,
  ): Promise<HerdrAgent> {
    await this.ensureWorkspace(cwd);
    // Checked at DEFINED points only — here (nothing created yet) and once per auto-detect poll —
    // so a cancel can never strand half a spawn. Mirrors `HerdrDriver.startImpl075`.
    if (opts?.signal?.aborted) throw new SpawnCanceled();
    const created = await this.client.request("tab.create", { cwd, label: name, focus: false });
    const tabId = created?.tab?.tab_id;
    const rootPaneId = created?.root_pane?.pane_id;
    if (!tabId) throw new Error(`herdr: tab.create returned no tab_id for ${name}`);

    // The tab already exists, so on ANY post-create failure we must close it (mirrors the ≤0.7.4
    // rollback). A missing root pane is such a failure — on 0.7.5 that pane IS the agent pane.
    try {
      if (!rootPaneId) throw new Error(`herdr: tab.create returned no root pane for ${name}`);
      recordPowerPane(rootPaneId);
      await this.runInReadyPane(
        rootPaneId,
        buildWrappedArgv(argv, env, opts?.unsetEnv),
        opts?.planDecision,
      );
      // Second defined checkpoint — same rationale as the CLI driver: the sandboxed branch below
      // resolves without a poll loop, so this is where a cancel catches it. The catch closes the
      // tab, taking the just-launched process with it.
      if (opts?.signal?.aborted) throw new SpawnCanceled();
      // Sandboxed spawns (bwrap in argv) hide `claude` from herdr's detection → must be externally
      // registered + Shepherd-owned. Trusted spawns are auto-detected by herdr → register nothing and
      // let herdr own the status (≤0.7.4 parity); a register/pin would freeze it. Mirrors
      // `HerdrDriver.startImpl075`.
      const sandboxed = argv.includes("bwrap");
      const agent = sandboxed
        ? await this.resolveByRegistration(rootPaneId, name, opts?.signal)
        : await this.resolveByAutoDetect(rootPaneId, name, opts?.signal);
      // Retain the authoritative spawn handle (#1852) — the tab is ours even if the process inside
      // dies before it next appears in `agent.list`.
      this.ledger.record(agent.terminalId, tabId, name);
      recordPowerPane(agent.paneId);
      return agent;
    } catch (err) {
      await this.closeTab(tabId, { allowLastTab: true }); // roll back OUR just-created tab fully (#2039)
      throw err;
    }
  }

  /** Sandboxed resolve: externally register (surfaces the bwrap'd agent + establishes Shepherd's
   *  lifecycle authority) then resolve from the live list. Socket sibling of the CLI driver's —
   *  including its RAW-name contract: the sanitize happens at the RPC boundary below (#2033), and
   *  registering only once the pane has left its shell (`awaitPaneLeftShell`, herdr #4687). */
  private async resolveByRegistration(
    paneId: string,
    rawName: string,
    signal?: AbortSignal,
  ): Promise<HerdrAgent> {
    const left = await awaitPaneLeftShell({
      procs: () => this.paneForegroundProcs(paneId),
      sleep: this.sleep,
      now: this.now,
      signal,
    });
    if (!left) {
      console.warn(`[herdr] pane ${paneId} (${rawName}) never left its shell; registering anyway`);
    }
    await this.registerAgentWithCollisionRetry(paneId, rawName);
    const agent = (await this.listAsync()).find((a) => a.paneId === paneId);
    if (!agent || !agent.terminalId) {
      throw new Error(`herdr: agent list has no registered agent for pane ${paneId} (${rawName})`);
    }
    return agent;
  }

  /** Trusted resolve: register nothing; wait (bounded) for herdr's own detection to surface the
   *  agent, handing it full status ownership (≤0.7.4 parity). Socket sibling of the CLI driver's —
   *  including the per-round `signal` check that lets the operator escape this wait. */
  private async resolveByAutoDetect(
    paneId: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<HerdrAgent> {
    const DEADLINE_MS = 30_000;
    const POLL_MS = 500;
    // Wall-clock deadline: each `listAsync` is a real round-trip, so counting only the sleeps
    // would stretch the budget by every list call's latency.
    const deadline = this.now() + DEADLINE_MS;
    for (;;) {
      if (signal?.aborted) throw new SpawnCanceled();
      const agent = (await this.listAsync()).find((a) => a.paneId === paneId);
      if (agent?.terminalId) return agent;
      if (this.now() >= deadline) break;
      await this.sleep(POLL_MS);
    }
    throw new Error(`herdr: agent for pane ${paneId} (${name}) not auto-detected within 30s`);
  }

  /**
   * Launch `wrapped` in `paneId`'s shell. herdr's protocol-17 socket API exposes NO direct pane-run
   * RPC (unlike the CLI `pane run`, #1892), so the command is TYPED into the pane's ready shell
   * (`pane.send_text`) then submitted with Enter (`pane.send_keys`). What gets typed is `sh
   * '<script>'` — the wrapped argv itself rides a throwaway script (`spawnCommandLine`, #1967), so
   * the line can never outgrow the tty's canonical-mode `MAX_INPUT`.
   * `send_text` is bounded-retried on ANY failure to ride out shell-not-ready without hinging on an
   * unverified busy-error code: a rejected `send_text` means herdr didn't write it, so a retry never
   * double-types (mirrors the CLI `runInReadyPane` reject-before-exec contract). The Enter is sent
   * once, OUTSIDE that loop, so a delivered command is never re-typed. NOTE: this routes through the
   * interactive shell rather than a direct exec — the script's per-token quoting keeps it robust;
   * only the 0.7.5 socket spawn path (default-off) reaches it.
   */
  private async runInReadyPane(
    paneId: string,
    wrapped: string[],
    guard?: PlanDecisionStartGuard,
  ): Promise<void> {
    // #1944: the socket path cannot surface a kernel `E2BIG` — the argv crosses a socket to the
    // daemon, which execs it out of our reach and fails opaquely. So the per-element limit is
    // checked PROACTIVELY here, before the retry loop, so an argv that can never exec fails once
    // with a named cause instead of three times with a shell-not-ready-looking error. The spawn
    // script's `exec` reconstructs the exact argv, so each `wrapped` token becomes one argv element
    // and is the right thing to measure.
    assertArgvWithinLimit(wrapped, "herdr socket pane.send_text");
    // The typed line goes through the pane's tty in CANONICAL mode, where `MAX_INPUT` (~1024 bytes
    // on Darwin) truncates our multi-KB spawn line mid-flight — so the argv rides a throwaway script
    // and only `sh '<path>'` is typed (#1967). Written ONCE, before the retry loop: a rejected
    // `send_text` never delivered the line, so the script is still on disk for the next attempt.
    const script = await prepareSpawnScript(wrapped);
    if (guard) await refuseUnreservedPlanDecision(guard).finally(script.discard);
    const cmdline = script.command;
    const MAX_ATTEMPTS = 3;
    let lastErr: unknown;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        await this.client.request("pane.send_text", { pane_id: paneId, text: cmdline });
        lastErr = undefined;
        break;
      } catch (err) {
        if (isArgvTooLarge(err)) throw oversizedFromArgv(err, wrapped) ?? err;
        lastErr = err;
      }
    }
    if (lastErr) throw lastErr;
    await this.client.request("pane.send_keys", { pane_id: paneId, keys: ["Enter"] });
  }

  /**
   * Register an externally-launched agent so `agent.list` surfaces it — the socket sibling of
   * `HerdrDriver.registerAgentWithCollisionRetry`: `pane.report_agent_session` (establishes the
   * agent session) then `pane.report_agent` (`state: "working"`). Bounded collision-retry at the
   * REGISTER step: the `agent` name is bound here, and our tab/pane are already live, so a
   * collision re-runs ONLY the register pair after evicting same-named squatters (never
   * tab-create/pane-run). The opaque per-pane `agent_session_id` (`shepherd-<paneId>`) is stable +
   * unique per spawn (one pane per spawn).
   */
  private async registerAgentWithCollisionRetry(paneId: string, rawName: string): Promise<void> {
    // The name grammar is bound HERE, so this is the sanitize boundary; the raw name is kept for
    // the TAB-label collision lookup below (#2033). Mirrors the CLI driver.
    const agentName = sanitizeHerdrAgentName(rawName);
    const agentSessionId = `shepherd-${paneId}`;
    const MAX_ATTEMPTS = 3;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        await this.client.request("pane.report_agent_session", {
          pane_id: paneId,
          source: "shepherd",
          agent: agentName,
          agent_session_id: agentSessionId,
        });
        await this.client.request("pane.report_agent", {
          pane_id: paneId,
          source: "shepherd",
          agent: agentName,
          state: "working",
        });
        return;
      } catch (err) {
        if (!isNameTakenError(err) || attempt === MAX_ATTEMPTS - 1) throw err;
        // Evict squatter(s) by name — never by regex-parsing the error string — then re-run the
        // register pair against our existing pane. Keyed on the RAW name through
        // `agentsHoldingName`, so a 0.7.5 `agent.list` without `name` still resolves them by TAB
        // label (#2033). OUR OWN pane is excluded — its tab carries the same label.
        const labels = await readTabLabels(this);
        const squatters = agentsHoldingName(await this.listAsync(), rawName, () => labels).filter(
          (a) => a.paneId !== paneId,
        );
        for (const sq of squatters) await this.closeTab(sq.tabId, { allowLastTab: true });
      }
    }
  }

  private async startImpl(
    name: string,
    cwd: string,
    argv: string[],
    env?: Record<string, string>,
    opts?: HerdrStartOptions,
  ): Promise<HerdrAgent> {
    await this.ensureWorkspace(cwd);
    const created = await this.client.request("tab.create", { cwd, label: name, focus: false });
    const tabId = created?.tab?.tab_id;
    const rootPaneId = created?.root_pane?.pane_id;
    if (!tabId) throw new Error(`herdr: tab.create returned no tab_id for ${name}`);

    // The tab already exists, so on ANY post-create failure we must close it — otherwise it
    // lingers forever as an empty husk with no agent in it.
    try {
      if (opts?.planDecision) await refuseUnreservedPlanDecision(opts.planDecision);
      const agent = await this.startAgentWithCollisionRetry(
        name,
        tabId,
        cwd,
        buildWrappedArgv(argv, env, opts?.unsetEnv),
      );
      const started = parseAgentInfo(agent);
      // Retain the authoritative spawn handle (#1852) — see the CLI driver's startImpl.
      this.ledger.record(started.terminalId, tabId, name);
      recordPowerPane(started.paneId);
      if (rootPaneId && !isHeadlessCodexExec(argv)) {
        try {
          await this.client.request("pane.close", { pane_id: rootPaneId });
        } catch {
          /* best-effort: agent still runs if the shell pane lingers, just at split width */
        }
      }
      return started;
    } catch (err) {
      await this.closeTab(tabId, { allowLastTab: true }); // roll back OUR just-created tab fully (#2039)
      throw err;
    }
  }

  /** herdr refuses `tab.create` without an active workspace; create a "shepherd" one on
   *  demand. Idempotent: skips when any workspace already exists. Mirrors the CLI path. */
  private async ensureWorkspace(cwd: string | null): Promise<void> {
    let workspaces: unknown[];
    try {
      const res = await this.client.request("workspace.list", {});
      workspaces = res?.workspaces ?? [];
    } catch {
      workspaces = []; // unreachable/error reply → treat as "none", create one
    }
    if (workspaces.length === 0) {
      // `cwd` is nullable in the protocol (`WorkspaceCreateParams`), so a null still creates —
      // see `HerdrDriver.ensureWorkspace` for why the restore must never skip the create.
      await this.client.request("workspace.create", { cwd, label: "shepherd", focus: false });
    }
  }

  /** Bounded-retry `agent.start` that evicts same-named squatters on `agent_name_taken`
   *  (confirmed the literal socket error `code` against live herdr 0.7.3). Returns the
   *  started agent's raw `AgentInfo` for `parseAgentInfo`. Up to 3 attempts. */
  private async startAgentWithCollisionRetry(
    name: string,
    tabId: string,
    cwd: string,
    wrapped: string[],
  ): Promise<unknown> {
    // #1944: proactive per-element check — see runInReadyPane. Before the retry loop so an
    // over-limit argv fails once, named, rather than burning three collision-retry attempts.
    assertArgvWithinLimit(wrapped, "herdr socket agent.start");
    const MAX_ATTEMPTS = 3;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        // ≤0.7.4 only: `agent.start` was reshaped incompatibly in protocol 17 (`{ kind, pane_id, …}`),
        // so the p16 request shape lives outside the vendored types — call it via the legacy escape.
        const res = await this.client.requestLegacy<{ agent?: unknown }>("agent.start", {
          name,
          argv: wrapped,
          cwd,
          tab_id: tabId,
          focus: false,
        });
        return res?.agent;
      } catch (err) {
        if (!isNameTakenError(err) || attempt === MAX_ATTEMPTS - 1) throw err;
        // Evict squatter(s) by name — never by regex-parsing the error string. Via
        // `agentsHoldingName` so an `agent.list` without `name` still identifies them by TAB label
        // (#2033); OUR just-created tab is excluded — it carries the same label.
        const labels = await readTabLabels(this);
        const squatters = agentsHoldingName(await this.listAsync(), name, () => labels).filter(
          (a) => a.tabId !== tabId,
        );
        for (const sq of squatters) await this.closeTab(sq.tabId, { allowLastTab: true });
      }
    }
    // Unreachable: the final attempt either returns or throws above.
    throw new Error(`herdr: agent.start exhausted retries for ${name}`);
  }

  /** Best-effort teardown of the agent backing a terminal id. Recorded-handle-first,
   *  agent-list fallback, observable full miss — mirrors the CLI driver; the shared
   *  body is {@link stopViaRecordedTab} (#1852). */
  async stop(terminalId: string): Promise<void> {
    await stopViaRecordedTab(this, this.ledger, terminalId);
  }

  /** Rename a live agent and its dedicated tab. Resolves FRESH from the live list;
   *  best-effort — a dead/already-renamed agent must never crash the caller. */
  async relabel(terminalId: string, newName: string): Promise<void> {
    let agent;
    try {
      agent = (await this.listAsync()).find((a) => a.terminalId === terminalId);
    } catch {
      return;
    }
    if (!agent) return;
    // 0.7.5: `agent.rename` must target the pane_id and the agent label must satisfy herdr's name
    // grammar (#1890). ≤0.7.4: target the terminal_id with the raw name. The TAB rename below always
    // uses the raw, human-facing label (tab labels are unconstrained). Mirrors the CLI relabel.
    const external = herdrUsesExternalRegistrationSpawn();
    const renameTarget = external ? agent.paneId : terminalId;
    const agentLabel = external ? sanitizeHerdrAgentName(newName) : newName;
    if (renameTarget) {
      try {
        await this.client.request("agent.rename", { target: renameTarget, name: agentLabel });
      } catch {
        /* best-effort: agent rename is cosmetic; a failure keeps the old label */
      }
    }
    if (agent.tabId) {
      try {
        await this.client.request("tab.rename", { tab_id: agent.tabId, label: newName });
        // Mirror the successful TAB rename into the ledger — see the CLI driver (#1852).
        this.ledger.relabel(terminalId, newName);
      } catch {
        /* best-effort: tab rename is cosmetic; the ledger keeps the old, still-matching label */
      }
    }
  }

  /** Best-effort: close a tab by id (takes its panes + any agent down with it), declining the close
   *  when it would be the last tab in its workspace. Serialized on its own chain, fails open on a
   *  `tabsAsync()` throw — same contract and rationale as `HerdrDriver.closeTab` (#2039). */
  async closeTab(tabId: string, opts: { allowLastTab?: boolean } = {}): Promise<void> {
    return this.serializeClose(async () => {
      // See `HerdrDriver.closeTab`: the rebuild is unconditional, a null cwd only omits the seed.
      let restore: { cwd: string | null } | null = null;
      try {
        if (isLastTabInWorkspace(await this.tabsAsync(), tabId)) {
          if (!opts.allowLastTab) return;
          restore = { cwd: await this.tabCwd(tabId) };
        }
      } catch {
        // See `HerdrDriver.closeTab`: arm the rebuild on a read failure for bypass callers, so a
        // transient `tab.list` error can't cost the operator their workspace.
        if (opts.allowLastTab) restore = { cwd: null };
      }
      try {
        await this.client.request("tab.close", { tab_id: tabId });
      } catch {
        /* best-effort: tab may already be gone */
      }
      if (restore) {
        await this.ensureWorkspace(restore.cwd).catch((err) => {
          console.warn("[herdr] workspace restore after tab close failed:", err);
        });
      }
    });
  }

  /** See `HerdrDriver.tabCwd` — the cwd to rebuild a workspace with after closing its sole tab. */
  private async tabCwd(tabId: string): Promise<string | null> {
    try {
      const pane = (await this.panesAsync()).find((p) => p.tabId === tabId);
      return pane?.cwd || null;
    } catch {
      return null;
    }
  }

  /**
   * Lifecycle-state push (issue #1891) for externally-registered SANDBOXED 0.7.5 agents — the socket
   * driver DOES host the 0.7.5 external-registration spawn (`startImpl075`), so the poller pushes
   * here when this driver is active. A `pane.report_agent` request mirroring the CLI driver.
   */
  async reportAgentState(
    paneId: string,
    agentName: string,
    state: RequestPaneAgentState,
  ): Promise<void> {
    await this.client.request("pane.report_agent", {
      pane_id: paneId,
      source: "shepherd",
      agent: agentName,
      state,
    });
  }
}

/**
 * Boot-time driver selection (issue #1529), flag-gated behind `config.herdrSocket`
 * (default on, #2602). When enabled, pings herdr's socket once to confirm it speaks a
 * protocol version we support before committing to `SocketHerdrDriver` — any
 * mismatch or connection failure falls back to the plain CLI driver so a stale/absent
 * herdr socket never blocks boot. Pure function of its (all-optional, injectable)
 * args so it's unit-testable without a real socket.
 */
export async function selectHerdrDriver(opts?: {
  enabled?: boolean;
  supportedProtocols?: Set<number>;
  makeCli?: () => HerdrDriver;
  makeClient?: () => HerdrSocketClient;
  log?: (msg: string) => void;
}): Promise<IHerdrDriver> {
  const enabled = opts?.enabled ?? config.herdrSocket;
  const supportedProtocols = opts?.supportedProtocols ?? HERDR_SOCKET_SUPPORTED_PROTOCOLS;
  const makeCli = opts?.makeCli ?? (() => new HerdrDriver());
  const makeClient = opts?.makeClient ?? (() => new HerdrSocketClient());
  const log = opts?.log ?? console.warn;

  if (!enabled) return makeCli();

  const client = makeClient();
  try {
    const { protocol } = await client.ping();
    if (supportedProtocols.has(protocol)) {
      log(`[herdr] socket driver active (protocol ${protocol})`);
      return new SocketHerdrDriver(client, makeCli());
    }
    log(`[herdr] socket protocol ${protocol} not supported; using CLI driver`);
    client.close();
    return makeCli();
  } catch (err) {
    log(`[herdr] socket unavailable; using CLI driver: ${err}`);
    client.close();
    return makeCli();
  }
}
