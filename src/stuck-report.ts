/**
 * Stuck report service (#4600): the I/O half. Reads the window's operator-touch signals with one
 * bounded query, has a transient helper GROUP the operator's own steers, ranks every category with
 * src/stuck-report-core.ts, and persists the report. Never throws: a failure persists a `failed`
 * report with its reason; a helper failure only leaves the steers ungrouped.
 *
 * Shape and helper lifecycle mirror src/steering.ts: single-flight and in memory, a fresh temp dir,
 * the `writer-only` argv with NO `--add-dir` (everything the helper needs is in its prompt), a poll
 * for the result file, pane + dir reaped in a `finally`. The steers are operator text, fenced as
 * untrusted all the same: a pasted issue or log can ride in one.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RoleEnvironment } from "./default-model";
import type { HerdrDriver } from "./herdr";
import type { OperatorLanguage } from "./operator-language";
import { fitAssembledPrompt } from "./prompt-fit";
import { apiKeyFailClosed, apiKeyPassthroughEnv } from "./spawn-auth";
import { spawnBudget } from "./spawn-budget";
import type { SessionStore } from "./store";
import {
  MAX_STEERS_LABELLED,
  STUCK_RESULT_FILE,
  buildStuckSteerPrompt,
  parseStuckSteerResult,
  rankStuck,
  steerInputs,
  stuckReportDue,
  stuckRows,
  type StuckReport,
  type StuckReportBody,
  type StuckReportTrigger,
  type StuckSteerGroup,
  type StuckSteerInput,
} from "./stuck-report-core";
import {
  cleanupHelperDir,
  makeHelperTmpDir,
  reapHelperRun,
  realSleep,
} from "./transient-helper-lifecycle";
import { buildTransientAgentArgv } from "./transient-agent-argv";
import { isOperatorAssistant } from "./operator-assistant-core";

/** Label prefix for the grouping helper (`stuck-report <hex>`). Space-prefixed so a prompt-derived
 *  `[a-z0-9-]` session slug can never collide; registered with the tab reaper + boot reap. */
export const STUCK_REPORT_LABEL = "stuck-report ";

const DAY_MS = 24 * 60 * 60 * 1000;
/** The row read's bound: a week of a busy install is ~5k rows. */
const ROW_LIMIT = 20_000;
const TIMEOUT_MS = 10 * 60 * 1000;
const POLL_MS = 3000;
/** Linux caps ONE argv element at 128 KiB regardless of the whole-argv budget (as steering.ts). */
const ARG_ELEMENT_MAX = 128 * 1024 - 1;

/** A status signal only, never the report body: the `/events` stream reaches read-scope tokens
 *  while GET /api/stuck/report is full-scope. Clients re-GET the report on finish. */
export type StuckReportEvent =
  { running: true } | { running: false; id: string; status: StuckReport["status"] };

export interface StuckReportDeps {
  store: Pick<SessionStore, "listStuckSignals" | "insertStuckReport" | "latestStuckReport" | "get">;
  herdr: Pick<HerdrDriver, "start" | "stop">;
  /** The helper's CLI/model/effort — the recap role environment. */
  env: () => RoleEnvironment;
  /** Days per period: the cadence of the periodic run and the window every run reads. */
  intervalDays: () => number;
  operatorLanguage?: () => OperatorLanguage;
  now?: () => number;
  emit?: (event: StuckReportEvent) => void;
  /** True while the usage hold is active: the periodic tick defers instead of spawning. */
  usageHeld?: () => boolean;
  makeTmpDir?: () => string;
  readResult?: (cwd: string) => Promise<unknown>;
  cleanup?: (cwd: string) => void;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  pollMs?: number;
}

type GroupOutcome = { groups: StuckSteerGroup[]; model: string | null } | { error: string };

async function defaultReadResult(cwd: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(join(cwd, STUCK_RESULT_FILE), "utf8")) as unknown;
  } catch {
    return null; // not written yet, or a partial write; try again next poll
  }
}

const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err || "error");

export class StuckReportService {
  private running = false;
  private readonly now: () => number;
  private readonly emit: (event: StuckReportEvent) => void;

  constructor(private readonly deps: StuckReportDeps) {
    this.now = deps.now ?? Date.now;
    this.emit = deps.emit ?? (() => {});
  }

  snapshot(): { running: boolean; report: StuckReport | null } {
    return { running: this.running, report: this.deps.store.latestStuckReport() };
  }

  private windowMs(): number {
    return this.deps.intervalDays() * DAY_MS;
  }

  /** The hourly periodic check: run when due, unless a run is in flight or usage is held. */
  async tickWeekly(): Promise<"ran" | "not-due" | "held" | "busy"> {
    if (this.running) return "busy";
    const last = this.deps.store.latestStuckReport("weekly");
    if (!stuckReportDue(last, this.now(), this.windowMs())) return "not-due";
    if (this.deps.usageHeld?.()) {
      console.log("[stuck-report] periodic run deferred: usage hold active");
      return "held";
    }
    return (await this.run("weekly")) ? "ran" : "busy";
  }

  /** Kick a run fire-and-forget. False when one is already in flight (the route's 409). */
  start(trigger: StuckReportTrigger): boolean {
    if (this.running) return false;
    void this.run(trigger);
    return true;
  }

  /** One single-flight run. Resolves false without doing anything when a run is in flight. */
  async run(trigger: StuckReportTrigger): Promise<boolean> {
    if (this.running) return false;
    this.running = true;
    this.emit({ running: true });
    const createdAt = this.now();
    let report: StuckReport;
    try {
      report = await this.generate(trigger, createdAt);
    } catch (err) {
      report = this.report(trigger, createdAt, { status: "failed", error: errorText(err) });
    }
    try {
      this.deps.store.insertStuckReport(report);
    } catch (err) {
      console.warn(`[stuck-report] could not persist report ${report.id}: ${errorText(err)}`);
    }
    this.running = false;
    this.emit({ running: false, id: report.id, status: report.status });
    return true;
  }

  private async generate(trigger: StuckReportTrigger, now: number): Promise<StuckReport> {
    const read = this.deps.store.listStuckSignals(now - this.windowMs(), ROW_LIMIT);
    const assistant = new Map<string, boolean>();
    const rows = stuckRows(read, (id) => {
      let v = assistant.get(id);
      if (v === undefined) assistant.set(id, (v = isOperatorAssistant(this.deps.store.get(id))));
      return v;
    });
    const steers = steerInputs(rows).slice(0, MAX_STEERS_LABELLED);
    const outcome: GroupOutcome | null = steers.length ? await this.group(steers) : null;
    const groups = outcome && "groups" in outcome ? outcome.groups : null;
    const body: StuckReportBody = rankStuck(rows, groups, (id) => this.desigOf(id), {
      rowsCapped: read.length >= ROW_LIMIT,
    });
    return this.report(trigger, now, {
      status: body.categories.length ? "ok" : "empty",
      steerError: outcome && "error" in outcome ? outcome.error : null,
      model: outcome && "groups" in outcome ? outcome.model : null,
      body,
    });
  }

  private desigOf(id: string): string | null {
    return this.deps.store.get(id)?.desig ?? null;
  }

  /** Spawn the grouping helper over `steers` (newest first) and validate its result. */
  private async group(steers: StuckSteerInput[]): Promise<GroupOutcome> {
    const env = this.deps.env();
    // Fail closed: api-key mode without a configured key must NOT bill the subscription.
    if (apiKeyFailClosed(env.provider)) return { error: "unavailable" };
    const spawnEnv = env.provider === "claude" ? apiKeyPassthroughEnv(false) : undefined;
    const sessionId = randomUUID();
    const argvFor = (prompt: string): string[] =>
      buildTransientAgentArgv("writer-only", {
        provider: env.provider,
        model: env.model,
        effort: env.effort ?? null,
        prompt,
        sessionId,
      }).argv;
    const prompt = this.fitPrompt(steers, (p) => ({ wrapped: argvFor(p), spawnEnv }));
    if (!prompt) return { error: "oversized" };
    const result = await this.spawnAndPoll(argvFor(prompt), spawnEnv);
    if ("error" in result) return result;
    const groups = parseStuckSteerResult(result.raw, steers.length);
    return groups ? { groups, model: env.model } : { error: "unparseable" };
  }

  /** Fit the prompt inside the argv budget by dropping the oldest steers (#1944), or null. The
   *  dropped ones are simply never grouped and land in `steer:other`; indices stay aligned because
   *  only the tail is cut. */
  private fitPrompt(
    steers: StuckSteerInput[],
    assemble: (p: string) => { wrapped: string[]; spawnEnv?: Record<string, string> },
  ): string | null {
    const language = this.deps.operatorLanguage?.() ?? "en";
    const budget = spawnBudget(assemble);
    const kept = (items: string[]) => items.filter((x) => /^\d+$/.test(x)).length;
    const fit = fitAssembledPrompt({
      ...budget,
      budget: Math.min(budget.budget, ARG_ELEMENT_MAX),
      specs: [
        { id: "steers", kind: "list", items: steers.map((s) => String(s.i)), noun: "steers" },
      ],
      compose: (v) => buildStuckSteerPrompt(steers.slice(0, kept(v.steers as string[])), language),
    });
    if (!fit.ok) {
      console.warn(`[stuck-report] refusing to spawn the grouping helper: ${fit.detail}`);
      return null;
    }
    const dropped = fit.clamps[0]?.droppedItems ?? 0;
    if (dropped) console.warn(`[stuck-report] prompt fitted to the argv limit: −${dropped} steers`);
    return fit.prompt;
  }

  private async spawnAndPoll(
    argv: string[],
    spawnEnv: Record<string, string> | undefined,
  ): Promise<{ raw: unknown } | { error: string }> {
    const cleanup = this.deps.cleanup ?? cleanupHelperDir;
    let cwd: string | null = null;
    let terminalId: string | null = null;
    try {
      cwd = (this.deps.makeTmpDir ?? (() => makeHelperTmpDir("shepherd-stuck-")))();
      const label = `${STUCK_REPORT_LABEL}${randomUUID().slice(0, 8)}`;
      try {
        terminalId = (await this.deps.herdr.start(label, cwd, argv, spawnEnv)).terminalId;
      } catch (err) {
        return { error: `spawn-failed: ${errorText(err)}` };
      }
      const raw = await this.poll(cwd);
      return raw === null ? { error: "timeout" } : { raw };
    } finally {
      await reapHelperRun(this.deps.herdr, terminalId, cwd, cleanup);
    }
  }

  private async poll(cwd: string): Promise<unknown> {
    const readResult = this.deps.readResult ?? defaultReadResult;
    const sleep = this.deps.sleep ?? realSleep;
    const timeoutMs = this.deps.timeoutMs ?? TIMEOUT_MS;
    const pollMs = this.deps.pollMs ?? POLL_MS;
    const start = this.now();
    while (this.now() - start <= timeoutMs) {
      const raw = await readResult(cwd);
      if (raw !== null) return raw;
      await sleep(pollMs);
    }
    return null;
  }

  private report(
    trigger: StuckReportTrigger,
    createdAt: number,
    fields: Partial<Pick<StuckReport, "error" | "steerError" | "model" | "body">> &
      Pick<StuckReport, "status">,
  ): StuckReport {
    return {
      id: randomUUID(),
      createdAt,
      windowStart: createdAt - this.windowMs(),
      windowEnd: createdAt,
      trigger,
      status: fields.status,
      error: fields.error ?? null,
      steerError: fields.steerError ?? null,
      model: fields.model ?? null,
      body: fields.body ?? null,
    };
  }
}
