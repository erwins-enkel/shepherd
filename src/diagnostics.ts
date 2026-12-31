import type { AndroidMissing, AndroidReadiness } from "./android-sdk";
import type { HostAdbGuardStatus } from "./host-adb-guard";
import { maintenance } from "./maintenance";
import { probeHerdrRuntime } from "./herdr-runtime";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { cpus } from "node:os";
import {
  BUN_MIN_VERSION,
  DIAGNOSTICS_PROBE_TIMEOUT_MS,
  DIAGNOSTICS_TTL_MS,
  GH_PROBE_ATTEMPTS,
  GH_PROBE_RETRY_DELAY_MS,
  GH_PROBE_TIMEOUT_MS,
  HERDR_MIN_VERSION,
  HOST_PSI_IO_AVG10,
  HOST_PSI_MEMORY_AVG10,
  HOST_PSI_MEMORY_AVG10_CORROBORATED,
  HOST_SWAP_SATURATION_RATIO,
  NODE_MIN_VERSION,
  REMEDIATION_TIMEOUT_MS,
  config,
  findServedPort,
} from "./config";
import { LSOF_ARGV, parseLsofFields } from "./proc-probes-darwin";
import { parseCgroupUnit, parsePsiAvg10, parseSystemctlShow } from "./host-parse";
import { parseGitVersion, gitVersionAtLeast, MIN_GIT_MAJOR, MIN_GIT_MINOR } from "./forge/local";
import { compareSemver } from "./herdr-update";
import { HERDR_LAST_SUPPORTED_VERSION, setDetectedHerdrVersion } from "./herdr-capabilities";
import { autoFixCommandFor } from "./remediations";
import { resolveNodeHost } from "./tailscale";
import { readCodexAuthMode } from "./codex-auth";
import { claudeConfigPath, readRepoRootTrusted, trustRepoRoot } from "./claude-trust";
import { isApiKeyMode } from "./spawn-auth";
import {
  resolveRoleEnvironment,
  CHATGPT_INCOMPATIBLE_CODEX_MODELS,
  type CodexAuthMode,
  type RoleEnvironment,
} from "./default-model";
import { modelNeedingNewerCli } from "./claude-model-cli";
import { matchAgents, tabLabelMap, type IHerdrDriver } from "./herdr";
import { formatResidueSize, verdictFor, type MiseClaudeState } from "./mise-claude";
import { isShepherdHelperLabel } from "./tab-reaper";
import {
  readTmpPressureSignal,
  sweepClaudeTmp,
  tmpEntryBands,
  tmpInodeBands,
  type TmpPressureSignal,
} from "./tmp-sweep";
import { SHELLS } from "./json-tolerant";
import { BINARY_CANDIDATES, whichAsync } from "./shared-browser";
import type { SessionStore } from "./store";
import type { DiagnosticCheck, DiagnosticsSnapshot, DiagnosticState } from "./types";
import type { MembraneLaunchFacts } from "./membrane-launch";
import type { EgressProbeFacts } from "./egress";
import type { SandboxBackend } from "./sandbox";
import { AGENT_SLICE, agentScopeEnabled } from "./agent-scope";
import { execFileAsync } from "./instrument";
import { sleep } from "./async";
import type { EntireExpiry, EntireHostStatus } from "./entire-connection";
import type { PostgresStatus } from "./postgres";

/** Reused from herdr-update.ts's parsing discipline — a (major.minor.patch)
 *  capture. Kept local so the regex's lastIndex state is never shared. */
const SEMVER_RE = /(\d+\.\d+\.\d+)/;

/** True when a rejected probe was KILLED (timeout → SIGTERM) rather than having exited
 *  with its own status. execFile's timeout path sets `killed:true` + a `signal`; a normal
 *  non-zero exit sets neither. This is how `ghProbe` tells a transient stall (retry, then
 *  "couldn't verify") apart from a real auth verdict (error) — no stdout/stderr parsing. */
function isTransientProbeFailure(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
  return e.killed === true || (typeof e.signal === "string" && e.signal.length > 0);
}

/** A spawn that failed because the binary isn't on PATH. */
function isEnoent(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as NodeJS.ErrnoException).code === "ENOENT";
}

/** Map a non-ok gh outcome: the given (state, hintKey) when a forge-mode repo needs gh,
 *  else a soft `not_required` warning (gh is optional when all repos are lightweight). */
function ghFailure(forge: boolean, state: DiagnosticState, hintKey: string): DiagnosticCheck {
  return forge
    ? { id: "gh", state, hintKey }
    : { id: "gh", state: "warning", hintKey: "diagnostics_hint_gh_not_required" };
}

/** Log a timed-out gh probe using ONLY its disposition — never stderr/stdout/message,
 *  which can carry the logged-in account identity. */
function logGhUnverified(err: unknown, attempts: number): void {
  const e = (err ?? {}) as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
  console.warn(
    `[diagnostics] gh auth status could not be verified after ${attempts} attempts` +
      ` (timed out; code=${String(e.code)} killed=${String(e.killed)} signal=${String(e.signal)})`,
  );
}

/**
 * Injectable child-process runners. Each defaults to an async `execFile` with a
 * per-probe timeout (`DIAGNOSTICS_PROBE_TIMEOUT_MS`) — **never** `execFileSync`,
 * so a hung binary can't block Bun's single thread. Tests override these so no
 * real binaries are needed.
 */
export interface DiagnosticsDeps {
  /** Run `<bin> <args...>` and return stdout. Used for every `--version` probe
   *  plus the `which`/presence checks. Reject (incl. timeout) ⇒ binary absent. */
  runVersion?: (bin: string, args: string[]) => Promise<string>;
  /** Probe herdr **server liveness** (not just binary presence): run `herdr agent
   *  list`, resolving on a zero exit (daemon reachable), rejecting on
   *  connection-refused / timeout (daemon offline). Exit code only — the agent
   *  listing is discarded (routed to /dev/null, never buffered), so nothing but a
   *  state crosses into the snapshot. This is the same reachability signal
   *  `herdr-update` relies on. Default `spawn(config.herdrBin, ["agent","list"], {
   *  stdio:"ignore" })` with the shared probe timeout. Injected in tests (resolve =
   *  live, reject = offline). */
  runHerdrLiveness?: () => Promise<void>;
  /** Run `gh auth status`; resolves on a zero exit, rejects on non-zero / timeout.
   *  Its stdout is intentionally discarded (it carries account identity). On rejection
   *  the error's `code` / `killed` / `signal` classify the failure (see `ghProbe`):
   *  a killed/signalled reject = a transient timeout, a plain non-zero exit = a real
   *  auth verdict. */
  runGhAuth?: () => Promise<void>;
  /** Attempts for the gh probe's bounded retry loop (default `GH_PROBE_ATTEMPTS`).
   *  Injected so tests exercise the retry/exhaustion paths deterministically. */
  ghProbeAttempts?: number;
  /** Delay between gh probe retries in ms (default `GH_PROBE_RETRY_DELAY_MS`). Tests
   *  pass 0 so a retried-failure case adds no real wall-time. */
  ghProbeRetryDelayMs?: number;
  /** This node's tailnet hostname, or null when tailscale is absent / not logged
   *  in. Defaults to the shared `resolveNodeHost`. */
  resolveHost?: () => Promise<string | null>;
  /** Raw `tailscale serve status --json` output, parsed into a served-port via
   *  `findServedPort`. Both a direct `tailscale serve` mapping and a Tailscale
   *  Service mapping are detected. Reject ⇒ treated as "not serving". */
  runServeStatus?: () => Promise<string>;
  /** True when `tailscale serve` refused a preview registration for lack of
   *  operator/root rights. Asked fresh on every run and may answer asynchronously: the
   *  wired implementation (`TailscaleServeService.revalidatePermission`) re-verifies its
   *  latched verdict against tailscaled, so a denial the operator has since fixed clears
   *  on a re-check instead of persisting until someone opens a preview. Default
   *  `() => false` so an unwired service keeps today's behavior. */
  previewServeDenied?: () => boolean | Promise<boolean>;
  /** Run a verbatim remediation command (a shell pipeline like `curl … | bash`).
   *  Resolves on exit 0; rejects on non-zero exit or timeout. Default spawns a
   *  detached process group and SIGKILLs the whole group on timeout. Injected in tests. */
  runRemediation?: (cmd: string) => Promise<void>;
  /** Returns true when at least one configured repo has repoMode "forge".
   *  Default `() => true` preserves today's behavior (gh failure = error). */
  anyForgeRepo?: () => boolean;
  /** Returns true when at least one configured repo has repoMode "lightweight".
   *  Default `() => false` (no extra git capability warning unless opted in). */
  anyLightweightRepo?: () => boolean;
  /** Detect the Codex CLI auth mode (chatgpt / apikey / unknown). Default reads
   *  `~/.codex/auth.json`. Injected in tests to exercise the codex_model_auth check. */
  readCodexAuthMode?: () => CodexAuthMode;
  /** Additional live Codex models configured outside role/global settings (repo defaults, epics). */
  configuredCodexModels?: () => readonly (string | null)[];
  /** Additional live Claude models configured outside role/global settings (repo defaults, epics).
   *  Feeds the `claude_model_cli` CLI-floor advisory, the Claude twin of the codex list above. */
  configuredClaudeModels?: () => readonly (string | null)[];
  /** True iff Claude Code trusts `config.repoRoot` (`hasTrustDialogAccepted`). Default reads the
   *  config-dir-aware `.claude.json`. Injected in tests to drive the `claude_trust` check. */
  readClaudeTrusted?: () => Promise<boolean>;
  /** Mise-vs-native claude install facts for the `claude_install` row (#2052). NO functional
   *  default: the real read is `refreshMiseClaude`, wired in `index.ts`, which probes the host on
   *  EVERY call and carries no cache of its own — `check()` promises a forced fresh run, and this
   *  service's snapshot TTL is the only cache in the path. A ctor default would also make every
   *  existing diagnostics test spawn `mise which claude` against the real host.
   *  Unwired (or rejecting) ⇒ the row is omitted entirely, exactly like a non-mise host. */
  readMiseClaude?: () => Promise<MiseClaudeState>;
  /** Seed `config.repoRoot`'s trust flag — the `claude_trust` code fix. Default writes the same
   *  `.claude.json`. Injected in tests to spy the one-click fix without touching a real config. */
  trustClaude?: () => Promise<void>;
  /** True when the operator selected api-key auth mode. Module-level `isApiKeyMode` wrapped as a
   *  dep so the subscription-only `claude_trust` gate is deterministic in tests. */
  isApiKeyAuth?: () => boolean;
  /** Gather non-secret host-resource facts for the `host_capacity` check (#1732): the cgroup
   *  unit + its systemd limits, swap totals, and memory/io PSI. Default reads `/proc` +
   *  `systemctl show`; injected in tests so no real host state is touched. Reject ⇒ the probe
   *  falls back to `optional`/uninspectable (its `onTimeout`). */
  readHostResources?: () => Promise<HostCapacityFacts>;
  /** Reconcile active sessions vs the herdr fleet for the `herdr_health` check (#1835): count
   *  unclaimed, non-helper panes by foreground-process liveness. NO in-constructor functional
   *  default — it needs the store + herdr driver, which the service does not hold; the ctor default
   *  is a fail-safe reject so an unwired service resolves to `optional`/uninspectable rather than a
   *  false `ok`. Wired in `index.ts` via `defaultReadHerdrFleet`; injected in tests. */
  readHerdrFleet?: () => Promise<HerdrFleetFacts>;
  /** Read-only count of orphaned worktree Compose projects; null/unwired means uninspectable.
   *  Wired to the shared cleanup instance in index.ts; never starts Docker in unit tests. */
  readComposeOrphans?: () => Promise<number | null>;
  /** On-demand Postgres status (#4232) for the conditional `postgres` row; absent ⇒ no row.
   *  Wired to `PostgresService.status` in index.ts; never starts Docker in unit tests. */
  readPostgres?: () => Promise<PostgresStatus>;
  /** The configured Entire hosts with their secret's expiry (#4763) for the conditional
   *  `entire_secret` row; absent or no host ⇒ no row. Rejects when `forges.json` can't be read. */
  readEntireHosts?: () => Promise<EntireSecretFacts[]>;
  /** Read temp-filesystem inode facts for the `tmp_inodes` check (#1862). Default statfs's
   *  `tmpdir()` and pairs the result with the live bands; injected in tests so band boundaries are
   *  asserted without touching a real filesystem. Reject ⇒ the probe falls back to
   *  `optional`/uninspectable (its `onTimeout`). */
  readTmpInodes?: () => Promise<TmpInodeFacts>;
  /** Run the `tmp_inodes` one-click forced sweep (#1862). Default is functional
   *  (`sweepClaudeTmp({ thresholdPct: 0 })`), so no `index.ts` wiring is needed; injected in tests
   *  to spy the fix without sweeping. */
  runTmpSweep?: () => Promise<void>;
  /** Apply the `host_capacity` one-click fix (#1839): `systemctl --user set-property <unit>
   *  MemoryHigh=… CPUQuota=…` on each unbounded unit (live + persistent, no restart). Default runs
   *  the real command; injected in tests to spy the fix without touching a real unit. */
  applyHostLimits?: (
    units: string[],
    limits: { memoryHigh: string; cpuQuota: string },
  ) => Promise<void>;
  /** Standalone health probe for the process-detection backend (#1912): re-runs the
   *  backend's own argv through its own parser (linux: `/proc` + `/proc/net/tcp`
   *  readable; darwin: `lsof` spawns and parses ≥1 process; else unsupported). Async
   *  so a hung binary can't block the loop. Default reads live; injected in tests.
   *  Reject ⇒ the probe falls back to `optional`/uninspectable (its `onTimeout`). */
  runPreviewProbe?: () => Promise<"ok" | "unavailable" | "unsupported">;
  /** Launch facts for the `sandbox_membrane` row (#2111): does each agent binary on PATH actually
   *  START inside the bwrap membrane? NO functional default (like `readHerdrFleet`) — the real read
   *  spawns bwrap, so an unwired/test run must never reach it; the fail-safe reject resolves the
   *  probe to its `optional`/uninspectable `onTimeout`, never a false ok. Wired in `index.ts`. */
  readMembraneLaunch?: () => Promise<MembraneLaunchFacts>;
  /** Facts for the `sandbox_egress` row (#3459): bwrap backend, a FRESH async egress re-probe (which
   *  refills the cache the spawn paths read) and the effectively-autonomous repo names. NO functional
   *  default (the real read spawns the firewall stack); unwired ⇒ `optional`/uninspectable. Wired in
   *  `index.ts`. */
  readSandboxEgress?: () => Promise<SandboxEgressFacts>;
  /** Facts for the `android_sdk` row; absent ⇒ no row. */
  readAndroidSdk?: () => Promise<AndroidSdkFacts>;
  /** The host adb guard's self-test result for the `host_adb_guard` row, null when nothing is
   *  sandboxed on this host; absent ⇒ no row. */
  readHostAdbGuard?: () => Promise<HostAdbGuardStatus | null>;
  /** LIVE freshness of the reaper's snapshot cell — a pure read, never a spawn.
   *  `DIAGNOSTICS_PROBE_TIMEOUT_MS` (5s) exceeds the refresh bound (3s), so the
   *  standalone probe alone would report `ok` on a host whose cell is frozen by
   *  refresh timeouts; this second input catches that. Default `() => "fresh"`
   *  (linux/unwired); wired in `index.ts` to the shared `reaper.health().state`. */
  probeHealth?: () => { state: "none" | "stale" | "fresh"; driven: boolean };
  /** Resolve the Shared Browser's Chromium for the `chromium` row: its path, or null when none
   *  resolves. Default {@link resolveChromiumBinary} (async `access` only — never a sync exec/fs).
   *  Injected in tests so the row never depends on the test host's browsers. */
  resolveChromium?: () => Promise<string | null>;
  /** True when at least one configured repo has `sharedBrowserEnabled` — a missing Chromium is then
   *  a `warning`, else `optional`. Default `() => false`; wire in `index.ts` alongside
   *  `anyForgeRepo` once the repo setting exists. */
  anySharedBrowserEnabled?: () => boolean;
  /** Read the operator's accepted checks (#4313) as `{ [checkId]: hintKey }`. Default: an in-memory
   *  map (tests / unwired); `index.ts` persists it in the settings table. */
  readAccepted?: () => AcceptedChecks;
  /** Persist the accepted-checks map. Called only when it actually changes. */
  writeAccepted?: (accepted: AcceptedChecks) => void;
}

/** #4313: operator-accepted checks, `checkId → hintKey`. One entry per check id; it applies only
 *  while the live check still carries that hintKey, so a different cause resurfaces. */
export type AcceptedChecks = Record<string, string>;

/** Settings-table key holding the JSON-encoded {@link AcceptedChecks}. */
export const DIAGNOSTICS_ACCEPTED_SETTING = "diagnosticsAccepted";

/** Parse the persisted accepted-checks JSON; anything but a string→string object reads as none. */
export function parseAcceptedChecks(raw: string | null): AcceptedChecks {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: AcceptedChecks = {};
  for (const [id, hint] of Object.entries(parsed)) if (typeof hint === "string") out[id] = hint;
  return out;
}

/** Why `accept()` refused: `unknown` — no such check in the snapshot; `not-acceptable` — the check is
 *  `ok`/`optional`, so there is nothing to accept. */
export class DiagnosticsAcceptError extends Error {
  constructor(readonly reason: "unknown" | "not-acceptable") {
    super(`cannot accept diagnostics check: ${reason}`);
  }
}

/** Only a real problem can be accepted — never `ok` or the informational `optional`. */
function isAcceptableState(state: DiagnosticState): boolean {
  return state === "warning" || state === "error";
}

/**
 * Derive the operator-facing view of a probe result (#4313): mark each acceptable check whose
 * accepted hintKey still matches as `accepted: true`, and compute `overall` over the rest only.
 * Display-only — every `state` is passed through unchanged. Returns fresh check objects; the input
 * is never mutated.
 */
export function applyAcceptance(
  checks: readonly DiagnosticCheck[],
  accepted: AcceptedChecks,
): { checks: DiagnosticCheck[]; overall: DiagnosticState } {
  const out = checks.map((c) => {
    const next: DiagnosticCheck = { ...c };
    delete next.accepted; // a stale flag from an earlier derivation never survives
    if (isAcceptableState(c.state) && accepted[c.id] === c.hintKey) next.accepted = true;
    return next;
  });
  return { checks: out, overall: worstOf(out.filter((c) => !c.accepted)) };
}

/** Drop the acceptance of every check that probed `ok` — the problem is fixed, so a later recurrence
 *  alerts again. Absent rows and `optional` (couldn't check) keep theirs. Returns the input map
 *  itself when nothing changed, so callers can skip the write by identity. */
export function pruneAccepted(
  checks: readonly DiagnosticCheck[],
  accepted: AcceptedChecks,
): AcceptedChecks {
  const fixed = checks.filter((c) => c.state === "ok" && c.id in accepted).map((c) => c.id);
  if (fixed.length === 0) return accepted;
  const next = { ...accepted };
  for (const id of fixed) delete next[id];
  return next;
}

/** Resolve the accepted-checks store: the injected read/write, else an in-memory map (tests /
 *  unwired). Kept out of the constructor like the other `resolve*Deps` helpers. */
function resolveAcceptedDeps(deps: DiagnosticsDeps): {
  readAccepted: () => AcceptedChecks;
  writeAccepted: (accepted: AcceptedChecks) => void;
} {
  let current: AcceptedChecks = {};
  return {
    readAccepted: deps.readAccepted ?? (() => current),
    writeAccepted: deps.writeAccepted ?? ((a) => (current = a)),
  };
}

/**
 * The fail-safe stand-in for a dep with NO functional default — one whose real read needs wiring
 * only `index.ts` can supply, and whose default would otherwise touch the host from a test
 * (`readHerdrFleet` needs the store + herdr driver; `readMembraneLaunch` spawns bwrap). Unwired, the
 * rejection resolves that probe to its `optional`/uninspectable `onTimeout` — never a false ok.
 */
function unwired<T>(name: string): () => Promise<T> {
  return () => Promise.reject(new Error(`${name} unwired`));
}

/** Resolve the no-functional-default reads in one place (same shape as `resolveTmpSweepDeps` /
 *  `resolvePreviewProbeDeps`), keeping their fallbacks out of the constructor's complexity. */
function resolveUnwiredReads(deps: DiagnosticsDeps): {
  readHerdrFleet: () => Promise<HerdrFleetFacts>;
  readMembraneLaunch: () => Promise<MembraneLaunchFacts>;
  readSandboxEgress: () => Promise<SandboxEgressFacts>;
  readComposeOrphans: () => Promise<number | null>;
} {
  return {
    readHerdrFleet: deps.readHerdrFleet ?? unwired("readHerdrFleet"),
    readMembraneLaunch: deps.readMembraneLaunch ?? unwired("readMembraneLaunch"),
    readSandboxEgress: deps.readSandboxEgress ?? unwired("readSandboxEgress"),
    readComposeOrphans: deps.readComposeOrphans ?? unwired("readComposeOrphans"),
  };
}

/** A single probe: an async fn returning ONLY `{ id, state, hintKey }`. */
type Probe = () => Promise<DiagnosticCheck>;

const STATE_RANK: Record<DiagnosticState, number> = { ok: 0, optional: 0, warning: 1, error: 2 };

/** worst-of: error > warning > ok/optional. Empty ⇒ ok. */
function worstOf(checks: DiagnosticCheck[]): DiagnosticState {
  let worst: DiagnosticState = "ok";
  for (const c of checks) {
    if (STATE_RANK[c.state] > STATE_RANK[worst]) worst = c.state;
  }
  return worst;
}

/** Error checks that are steady-state rather than transient, so they must NOT accelerate the
 *  background re-check. `host_capacity` pressure can persist for hours; fast-polling the full
 *  probe fan-out (`diagnosticsTick` → `check()`) every `recheckMs` would pile ~10 fork/execs a
 *  minute onto a host already under memory/IO pressure — the manual Diagnose "Re-run" is the
 *  on-demand live path instead.
 *
 *  `tmp_inodes` (#1862) qualifies twice over. Its error is PERMANENT, not transient: the one-click
 *  fix sweeps only the caches this release knows how to drop, and the two largest consumers (a
 *  forked pnpm store, an abandoned tmp worktree) are not reclaimed yet — so the row commonly stays
 *  in error and would fast-poll forever. Worse, the amplification is self-inflicted: process
 *  spawning is exactly what starts failing once a tmpfs inode table is exhausted, so answering that
 *  condition with ~10 extra fork/execs a minute attacks the very resource the row is reporting. */
//
//  `sandbox_membrane` (#2111) is steady-state for the same reason: a launcher broken under the
//  membrane stays broken until a human repairs the toolchain, and each re-check costs a real
//  `bwrap` + `<agent> --version` spawn. Accelerating would fast-poll that forever with no path back.
//  `sandbox_egress` (#3459) likewise: missing host packages never install themselves, and each
//  re-check runs the full netns + slirp4netns + dnsmasq + nft self-test.
//  `android_sdk` too: a missing SDK, JDK or `/dev/kvm` access stays missing until someone adds it.
const STEADY_STATE_ERROR_CHECK_IDS = new Set<string>([
  "host_capacity",
  "tmp_inodes",
  "sandbox_membrane",
  "sandbox_egress",
  "android_sdk",
]);

/**
 * Adaptive delay until the next background diagnostics re-check, chosen from the checks just
 * produced. A NON-steady-state `error` accelerates to `recheckMs`: a hard error (canonically
 * herdr `offline`) is expected to be transient/recoverable, and the client only learns it
 * cleared from the next `diagnostics:status` push — so re-checking every `recheckMs` while it
 * persists lets a healthy-again host self-correct within ~one recheck instead of staying pinned
 * until the next `intervalMs`. `warning` deliberately stays on `intervalMs` (steady-state by
 * design: advisory version floors, gh-not-required on lightweight hosts), and a
 * `STEADY_STATE_ERROR_CHECK_IDS` error (host_capacity pressure) is likewise exempt — accelerating
 * on either would fast-poll forever with no path back to the steady cadence.
 */
export function nextDiagnosticsDelay(
  checks: readonly DiagnosticCheck[],
  intervalMs: number,
  recheckMs: number,
): number {
  const accelerate = checks.some(
    (c) => c.state === "error" && !STEADY_STATE_ERROR_CHECK_IDS.has(c.id),
  );
  return accelerate ? recheckMs : intervalMs;
}

/** Cap on drained child output: just enough to keep a noisy `curl | bash` install
 *  from blocking on a full pipe, then dropped. NEVER surfaced to the client. */
const REMEDIATION_DRAIN_CAP = 1 << 20; // 1 MiB

/** Default `runRemediation`: spawn the verbatim command in its OWN process group
 *  (`detached`), drain stdout/stderr into a bounded sink (so a noisy install can't
 *  ENOBUFS or block on a full pipe), and SIGKILL the whole group on timeout. Resolves
 *  on exit 0, rejects otherwise — the rejection message is generic (no captured
 *  output / paths / identity ever reaches the caller). `timeoutMs` is injectable so
 *  tests can exercise the timeout/group-kill path without waiting the real budget. */
export function defaultRunRemediation(
  cmd: string,
  timeoutMs: number = REMEDIATION_TIMEOUT_MS,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn("sh", ["-c", cmd], { detached: true });
    let drained = 0;
    const drain = (chunk: Buffer) => {
      if (drained < REMEDIATION_DRAIN_CAP) drained += chunk.length; // count then drop
    };
    child.stdout?.on("data", drain);
    child.stderr?.on("data", drain);
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      try {
        process.kill(-child.pid!, "SIGKILL"); // negative pid ⇒ kill the whole group
      } catch {
        /* best-effort: group already gone */
      }
      reject(new Error("remediation timed out"));
    }, timeoutMs);
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`remediation exited ${code}`));
    });
  });
}

/** The runtime probe distinguishes a live old daemon from an absent one. */
async function defaultHerdrLiveness(bin: string, timeoutMs: number): Promise<void> {
  const runtime = await probeHerdrRuntime({ bin, timeoutMs });
  if (runtime.state !== "ready") {
    throw Object.assign(new Error("herdr runtime unavailable"), { runtimeState: runtime.state });
  }
}

/** The hintKey the `claude_trust` check emits when untrusted. Shared by the check emission and
 *  the `fix()` code-fix dispatch guard so a rename can't silently break dispatch (they must agree). */
const CLAUDE_TRUST_UNTRUSTED_HINT = "diagnostics_hint_claude_trust_untrusted";

/** One agent-runtime presence row. claude and codex are interchangeable: whichever is missing is
 *  an `error` only when NEITHER is present, else `optional`. Both rows are built from this one
 *  shape so the branch lives in a single place. */
function agentCliCheck(
  id: "claude" | "codex",
  present: boolean,
  anyPresent: boolean,
): DiagnosticCheck {
  if (present) return { id, state: "ok", hintKey: `diagnostics_hint_${id}_ok` };
  return {
    id,
    state: anyPresent ? "optional" : "error",
    hintKey: anyPresent ? `diagnostics_hint_${id}_optional` : `diagnostics_hint_${id}_missing`,
  };
}

/** The `claude_install` row (#2052) — mise-managed claude vs the native copy Claude Code's own
 *  auto-updater plants. GUIDANCE-ONLY by design: no `remediation`, no `fixActionKey`. Repointing
 *  `~/.local/bin/claude` would clobber an operator's mise launcher script, and deleting a
 *  several-hundred-MB install tree is not a decision Shepherd gets to make behind a button.
 *  `null` ⇒ push nothing, so a non-mise host's snapshot stays byte-identical to before. */
function miseClaudeCheck(state: MiseClaudeState): DiagnosticCheck | null {
  const { pathVersion, miseVersion, nativeResidue } = state;
  switch (verdictFor(state)) {
    case "diverged":
      // verdictFor only returns this with both versions read; the guard keeps that true for TS.
      if (!pathVersion || !miseVersion) return null;
      return {
        id: "claude_install",
        state: "warning",
        hintKey: "diagnostics_hint_claude_install_diverged",
        hintParams: { running: pathVersion, managed: miseVersion },
      };
    case "native":
      // Versions agree TODAY, but what we spawn is the native copy mise cannot advance — so the
      // pin is off (see `pinFor`) and the two will drift the moment either side moves.
      if (!pathVersion) return null;
      return {
        id: "claude_install",
        state: "warning",
        hintKey: "diagnostics_hint_claude_install_native_on_path",
        hintParams: { running: pathVersion },
      };
    case "residue":
      if (!nativeResidue) return null;
      return {
        id: "claude_install",
        state: "warning",
        hintKey: "diagnostics_hint_claude_install_native_residue",
        hintParams: {
          size: formatResidueSize(nativeResidue.bytes),
          count: String(nativeResidue.count),
        },
      };
    case "ok":
      return { id: "claude_install", state: "ok", hintKey: "diagnostics_hint_claude_install_ok" };
    default:
      return null;
  }
}

/** Resolve the claude folder-trust deps for the `claude_trust` check + code fix (#1683),
 *  applying test overrides. Kept out of the constructor so its config-dir resolution and
 *  fallbacks don't inflate the constructor's complexity. Defaults target the SAME
 *  config-dir-aware `.claude.json` Claude reads, scoped to `config.repoRoot` (the /usage
 *  probe's cwd) — see claude-trust.ts / usage-probe.ts. */
function resolveClaudeTrustDeps(deps: DiagnosticsDeps): {
  readClaudeTrusted: () => Promise<boolean>;
  trustClaude: () => Promise<void>;
  isApiKeyAuth: () => boolean;
  readMiseClaude: () => Promise<MiseClaudeState>;
} {
  const cfg = claudeConfigPath(process.env.HOME ?? "", config.claudeDir);
  return {
    readClaudeTrusted: deps.readClaudeTrusted ?? (() => readRepoRootTrusted(cfg, config.repoRoot)),
    trustClaude: deps.trustClaude ?? (() => trustRepoRoot(cfg, config.repoRoot)),
    isApiKeyAuth: deps.isApiKeyAuth ?? isApiKeyMode,
    // Unwired ⇒ fail-safe reject, which `agentCliProbes` turns into "no claude_install row" (see
    // the dep's doc): never a false ok, and never a host spawn from a test. Resolved HERE, not
    // inline in the ctor, for the reason this helper exists — one more `??` there trips the gate.
    readMiseClaude:
      deps.readMiseClaude ?? (() => Promise.reject(new Error("readMiseClaude unwired"))),
  };
}

/** Default `previewServeDenied`: an unwired service never reports a denial, so a caller that
 *  doesn't pass the tailscale serve service keeps the pre-existing behavior. Resolved here
 *  rather than inline in the constructor for the same reason `resolveClaudeTrustDeps` exists —
 *  the ctor sits at the repo's complexity ceiling, and one more inline `??` trips the health
 *  gate. */
function resolvePreviewServeDenied(deps: DiagnosticsDeps): () => boolean | Promise<boolean> {
  return deps.previewServeDenied ?? (() => false);
}

// ── host_capacity check (#1732) ──────────────────────────────────────────────
// Warns when a systemd-managed Shepherd host has no resource guardrails, or errors
// when the host is under dangerous live memory/IO pressure. Every field below drives
// a `classifyHostCapacity` decision — nothing is wired speculatively (systemd-oomd and
// CPU PSI were deliberately left out of v1; see the plan / issue). The struct carries
// only parsed booleans/numbers, never raw command output, so payload purity is trivial.

/** Non-secret host-resource facts, produced by `readHostResources`, classified by
 *  `classifyHostCapacity`. */
export interface HostCapacityFacts {
  /** The `*.service` this process runs under (from `/proc/self/cgroup`), else null when
   *  not run as a managed service (a `bun run` in a login `*.scope`, or non-systemd). */
  unit: string | null;
  /** Whether the process runs under a systemd `user@…` manager (⇒ `systemctl --user`, and the
   *  server can `set-property` without root). Gates whether the one-click fix (#1839) is offered. */
  userScope: boolean;
  /** Whether `unit` OR its custom slice has a meaningful limit (MemoryHigh/MemoryMax/CPUQuota).
   *  null when `unit` is null OR the unit was found but its limits couldn't be read — either
   *  way the guardrail verdict is unknown and `classify` falls through to uninspectable. */
  limited: boolean | null;
  /** Whether `herdr.service` (the sibling user unit running agent sessions) OR its custom slice has a
   *  meaningful limit. `null` when it is not a *loaded user* unit (absent / masked / system-scoped) or
   *  is unreadable — either way it is excluded from the verdict and the fix. Read only on the
   *  `userScope` path (the only scope the `--user` fix can act on). */
  herdrLimited: boolean | null;
  /** Swap totals in bytes, or null when `/proc/meminfo` is unreadable. `total: 0` ⇒ no swap. */
  swap: { total: number; used: number } | null;
  /** PSI avg10 (% of the last 10s tasks were stalled) for memory/io; a field is null when that
   *  `/proc/pressure/<res>` is absent, and the whole struct is null when neither exists. */
  pressure: { memory: number | null; io: number | null } | null;
  /** Total RAM in bytes (`/proc/meminfo` MemTotal), or null when unreadable. Drives `proposeHostLimits`. */
  memTotal: number | null;
  /** Host logical core count (`os.cpus().length`) — the box's total cores for CPUQuota headroom
   *  sizing, deliberately NOT the affinity-masked `os.availableParallelism()`. */
  cpuCount: number;
}

// ── host_capacity one-click fix (#1839) ──────────────────────────────────────
// The fix dispatches on HOST_CAPACITY_FIX_ACTION (a `fixActionKey`), NOT a hintKey, because both the
// Shepherd-unbounded and the herdr-gap warnings can carry it — hintKey alone can't discriminate.
// HERDR_UNIT is the sibling user unit that runs agent sessions (deploy/herdr.service). MIN_TUNABLE
// guards auto-tuning implausibly small hosts (the boundary yields MemoryHigh=4G, still conservative).
const HOST_CAPACITY_UNBOUNDED_HINT = "diagnostics_hint_host_capacity_unbounded";
const HOST_CAPACITY_HERDR_UNBOUNDED_HINT = "diagnostics_hint_host_capacity_herdr_unbounded";
const HOST_CAPACITY_FIX_ACTION = "diagnostics_fix_action_host_capacity";
const HERDR_UNIT = "herdr.service";
const GIB = 1024 ** 3;
const MIN_TUNABLE_MEMTOTAL = 6 * GIB;

/** Interpret a `systemctl --user show herdr.service` prop map into herdr's unit-level guardrail state.
 *  `systemctl show` EXITS 0 for an absent / non-user unit with `LoadState=not-found` (+
 *  `MemoryHigh=infinity`), so a bare `hasMeaningfulLimit` would read a spurious `false` (positively
 *  unbounded). Any non-`loaded` LoadState ⇒ `null` (unknown → excluded from verdict + fix); a loaded
 *  unit ⇒ its unit-level verdict (the caller folds in a custom slice, as for Shepherd's unit). */
export function herdrLimitFromProps(props: Record<string, string>): boolean | null {
  if (props.LoadState !== "loaded") return null;
  return hasMeaningfulLimit(props);
}

/** Does the shipped agents slice (#3128) bound herdr's workload? Only while agent spawns actually
 *  run in scopes under `shepherd_agents.slice` (`scoped` = `agentScopeEnabled()`): the slice is
 *  installed unconditionally, but on a host whose gate stays closed (systemd < 253, missing drop-in,
 *  failed probe) agents still run in herdr.service and the herdr warning + fix must stay. Then a
 *  bounded slice IS herdr's guardrail — limiting herdr.service itself would throttle the daemon
 *  again. Counts only with a unit file: a slice without one still reads `LoadState=loaded` (systemd
 *  loads slices fragment-less) and carries no limits Shepherd shipped. */
export function agentSliceLimitFromProps(props: Record<string, string>, scoped: boolean): boolean {
  return scoped && !!props.FragmentPath && hasMeaningfulLimit(props);
}

/** Conservative host-derived guardrail values for the one-click fix (#1839). `MemoryHigh` (soft cap,
 *  reclaim/throttle, never OOM-kills) leaves `clamp(15%, 2GiB, 8GiB)` headroom; `CPUQuota` leaves
 *  `min(1 core, 15% of cores)` for the OS — so a 2-core host keeps an 85% ceiling (`170%`), not a
 *  halved `100%`, while large hosts reserve just one core. Whole-GiB / integer-percent strings so
 *  systemd parses them unambiguously. */
export function proposeHostLimits(
  memTotal: number,
  cpuCount: number,
): { memoryHigh: string; cpuQuota: string } {
  const reserve = Math.min(Math.max(0.15 * memTotal, 2 * GIB), 8 * GIB);
  const memoryHigh = `${Math.floor((memTotal - reserve) / GIB)}G`;
  const headroomPct = Math.min(100, Math.round(15 * cpuCount));
  const cpuQuota = `${100 * cpuCount - headroomPct}%`;
  return { memoryHigh, cpuQuota };
}

/** True when the unit sets at least one meaningful resource guardrail. systemd shows `infinity`
 *  for an unset MemoryHigh / MemoryMax / CPUQuota; `CPUQuotaPerSecUSec` is the real show-property
 *  for `CPUQuota`. `TasksMax` is intentionally NOT counted — systemd assigns a large default, so
 *  its presence is no signal of an intentional limit. */
export function hasMeaningfulLimit(props: Record<string, string>): boolean {
  const set = (v: string | undefined): boolean => v !== undefined && v !== "" && v !== "infinity";
  return set(props.MemoryHigh) || set(props.MemoryMax) || set(props.CPUQuotaPerSecUSec);
}

/** Parse MemTotal (bytes) from `/proc/meminfo`; null when the field is missing. */
export function parseMemTotal(meminfo: string): number | null {
  const m = meminfo.match(/^MemTotal:\s+(\d+)\s+kB/m);
  return m ? Number(m[1]) * 1024 : null;
}

/** Parse swap totals (bytes) from `/proc/meminfo`; null when the fields are missing. */
export function parseSwap(meminfo: string): { total: number; used: number } | null {
  const kb = (key: string): number | null => {
    const m = meminfo.match(new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, "m"));
    return m ? Number(m[1]) * 1024 : null;
  };
  const total = kb("SwapTotal");
  const free = kb("SwapFree");
  if (total === null || free === null) return null;
  return { total, used: Math.max(0, total - free) };
}

/** Dangerous live pressure. PSI (kernel stall time) is authoritative; swap-used ALONE never
 *  fires (zram / proactive eviction sit at 90%+ swap with ~0 PSI). A saturated swap only lowers
 *  the memory-PSI bar (corroboration). No `/proc/pressure` ⇒ can't assess ⇒ not dangerous. */
function isDangerousPressure(f: HostCapacityFacts): boolean {
  const p = f.pressure;
  if (!p) return false;
  if (p.memory !== null && p.memory >= HOST_PSI_MEMORY_AVG10) return true;
  if (p.io !== null && p.io >= HOST_PSI_IO_AVG10) return true;
  const swapSaturated =
    f.swap !== null && f.swap.total > 0 && f.swap.used / f.swap.total >= HOST_SWAP_SATURATION_RATIO;
  return swapSaturated && p.memory !== null && p.memory >= HOST_PSI_MEMORY_AVG10_CORROBORATED;
}

/**
 * Classify the `preview_probes` check (#1912) from BOTH the standalone backend
 * probe AND the live snapshot-cell health. A `warning` is never `error` — previews
 * are a nicety, matching `tailscale not-serving`.
 *
 * `probe === "unavailable"` takes precedence over a stale cell: it is the more
 * specific cause (the binary itself is broken). A cell that is `"none"`/`"stale"`
 * while the probe is `ok` is the frozen-refresh case the standalone probe (with its
 * larger 5s budget) cannot see.
 */
export function classifyPreviewProbes(
  probe: "ok" | "unavailable" | "unsupported",
  cell: "none" | "stale" | "fresh",
  /** False when nothing has asked the backend for a refresh recently — an idle
   *  host, where the cell ages out by design rather than by fault. */
  driven = true,
): DiagnosticCheck {
  const id = "preview_probes";
  if (probe === "unsupported") {
    return { id, state: "warning", hintKey: "diagnostics_hint_preview_probes_unsupported" };
  }
  if (probe === "unavailable") {
    return { id, state: "warning", hintKey: "diagnostics_hint_preview_probes_unavailable" };
  }
  if (cell !== "fresh") {
    // The backend itself answered fine (`probe === "ok"`), so a non-fresh cell is
    // only a fault if something was ACTUALLY driving refreshes. The poller refreshes
    // only while some session has a worktree, so an idle host — including a healthy
    // brand-new install — has an aged cell by design. Reporting `warning` there
    // would pin the health pip yellow forever and claim an inspection "didn't
    // complete in time" when none was attempted. `optional` matches the
    // uninspectable convention `host_capacity`/`tmp_inodes` already use: surfaced,
    // but never degrading the overall state.
    if (!driven) {
      return { id, state: "optional", hintKey: "diagnostics_hint_preview_probes_idle" };
    }
    return { id, state: "warning", hintKey: "diagnostics_hint_preview_probes_stale" };
  }
  return { id, state: "ok", hintKey: "diagnostics_hint_preview_probes_ok" };
}

/** Map host facts → check. Precedence: dangerous pressure (error, any inspectable host) beats the
 *  guardrail verdict. Uninspectable (non-systemd / non-Linux / limits unreadable) is `optional`
 *  — a deliberate divergence from the issue's `warning` so local `bun run` boxes don't pin a
 *  permanent yellow health pip; genuine pressure still errors on those hosts. */
export function classifyHostCapacity(f: HostCapacityFacts): DiagnosticCheck {
  const id = "host_capacity";
  if (isDangerousPressure(f)) {
    return { id, state: "error", hintKey: "diagnostics_hint_host_capacity_pressure" };
  }
  if (f.unit !== null && f.limited !== null) {
    // `ok` only when Shepherd's unit is bounded AND herdr is bounded-or-unknown — so the green pip
    // durably reflects both units, not just Shepherd's (#1839). A positively-unbounded herdr keeps
    // the row `warning` even when Shepherd itself is bounded.
    if (f.limited && f.herdrLimited !== false) {
      return { id, state: "ok", hintKey: "diagnostics_hint_host_capacity_ok" };
    }
    // The currently-unbounded, one-click-fixable units. A unit that is already limited or unknown is
    // NOT listed — the fix never overwrites a deliberate operator limit nor touches an unknown unit.
    const units: string[] = [];
    if (!f.limited) units.push(f.unit);
    if (f.herdrLimited === false) units.push(HERDR_UNIT);
    // Distinct hint when only herdr is unbounded — the generic "no guardrails" copy would misdescribe
    // a bounded Shepherd.
    const check: DiagnosticCheck = {
      id,
      state: "warning",
      hintKey: f.limited ? HOST_CAPACITY_HERDR_UNBOUNDED_HINT : HOST_CAPACITY_UNBOUNDED_HINT,
    };
    // Offer the fix only on a user-scoped, tunable host with at least one unbounded unit. The values
    // are carried on the check so the modal reviews — and `fix()` applies — exactly what was computed.
    if (
      f.userScope &&
      f.memTotal !== null &&
      f.memTotal >= MIN_TUNABLE_MEMTOTAL &&
      units.length > 0
    ) {
      const { memoryHigh, cpuQuota } = proposeHostLimits(f.memTotal, f.cpuCount);
      check.fixActionKey = HOST_CAPACITY_FIX_ACTION;
      check.fixActionParams = { units: units.join(" "), memoryHigh, cpuQuota };
    }
    return check;
  }
  return { id, state: "optional", hintKey: "diagnostics_hint_host_capacity_uninspectable" };
}

/** Default slices that carry no intentional guardrail — a `Slice=` among these is not worth a
 *  second `systemctl show`. A custom slice (e.g. the recommended `shepherd.slice`) is. */
const DEFAULT_SLICES = new Set(["-.slice", "user.slice", "app.slice", "system.slice"]);

/** Default `runPreviewProbe` (#1912): does the process-detection backend work on
 *  this host? Linux checks `/proc/net/tcp` is readable (the listener source);
 *  darwin spawns `lsof` and parses ≥1 process; any other platform is unsupported.
 *  Async so a hung `lsof` cannot block the loop; never reads the reaper's cell (that
 *  is the separate `probeHealth` input), so it reports on the binary's health. */
async function defaultRunPreviewProbe(
  platform: NodeJS.Platform = process.platform,
): Promise<"ok" | "unavailable" | "unsupported"> {
  if (platform === "linux") {
    try {
      await readFile("/proc/net/tcp", "utf8");
      return "ok";
    } catch {
      return "unavailable";
    }
  }
  if (platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("lsof", [...LSOF_ARGV], {
        encoding: "utf8",
        timeout: DIAGNOSTICS_PROBE_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      });
      return parseLsofFields(stdout.toString()).length > 0 ? "ok" : "unavailable";
    } catch (err) {
      // lsof exits non-zero when a search term matches nothing but still prints
      // valid output; treat parseable stdout as ok, a true spawn failure as broken.
      const stdout = (err as { stdout?: string })?.stdout;
      if (typeof stdout === "string" && parseLsofFields(stdout).length > 0) return "ok";
      return "unavailable";
    }
  }
  return "unsupported";
}

/** Default `readHostResources`: read the cgroup unit + its (and a custom slice's) systemd limits,
 *  swap totals, and memory/io PSI. Every read is independently guarded so a partial failure still
 *  yields useful facts (e.g. systemctl absent but `/proc` readable ⇒ pressure detection still
 *  works). On a non-Linux host every read throws ⇒ all-null facts ⇒ `optional` uninspectable. */
async function defaultReadHostResources(): Promise<HostCapacityFacts> {
  let unit: string | null = null;
  let userScope = false;
  try {
    ({ unit, userScope } = parseCgroupUnit(await readFile("/proc/self/cgroup", "utf8")));
  } catch {
    /* best-effort: non-Linux / no cgroup v2 ⇒ unit stays null */
  }

  // `asUser` is explicit (not the closed-over `userScope`) so the herdr read can force `--user`
  // regardless of Shepherd's scope — a loaded user herdr is the only thing the `--user` fix can act on.
  const showLimits = async (target: string, asUser: boolean): Promise<Record<string, string>> => {
    const { stdout } = await execFileAsync(
      "systemctl",
      [
        ...(asUser ? ["--user"] : []),
        "show",
        target,
        "-p",
        "LoadState",
        "-p",
        "MemoryHigh",
        "-p",
        "MemoryMax",
        "-p",
        "CPUQuotaPerSecUSec",
        "-p",
        "TasksMax",
        "-p",
        "Slice",
        "-p",
        "FragmentPath",
      ],
      { encoding: "utf8", timeout: DIAGNOSTICS_PROBE_TIMEOUT_MS },
    );
    return parseSystemctlShow(stdout.toString());
  };

  // Fold a custom slice's limit into a unit-level `false`: a unit with no direct limit still counts as
  // bounded when it sits under a bounded custom slice (e.g. the recommended `shepherd.slice`).
  const withSlice = async (
    base: boolean,
    props: Record<string, string>,
    asUser: boolean,
  ): Promise<boolean> => {
    if (base) return true;
    const slice = props.Slice;
    if (slice && !DEFAULT_SLICES.has(slice)) {
      try {
        return hasMeaningfulLimit(await showLimits(slice, asUser));
      } catch {
        /* best-effort: slice unreadable ⇒ keep the service-level verdict (false) */
      }
    }
    return base;
  };

  // null (not false) when the unit is known but its limits can't be read — classify then treats
  // the guardrail verdict as unknown (uninspectable) rather than a false `unbounded`.
  let limited: boolean | null = null;
  if (unit) {
    try {
      const props = await showLimits(unit, userScope);
      limited = await withSlice(hasMeaningfulLimit(props), props, userScope);
    } catch {
      limited = null; // systemctl absent/failed ⇒ unknown, not unbounded
    }
  }

  // herdr.service is only read on the userScope path (the fix is user-only) and always via `--user`.
  // `herdrLimitFromProps` maps a non-loaded unit (absent / masked / system-scoped) to null so it is
  // excluded from both the verdict and the fix — no spurious warning, no un-appliable button (#1839).
  let herdrLimited: boolean | null = null;
  if (userScope) {
    try {
      const props = await showLimits(HERDR_UNIT, true);
      const base = herdrLimitFromProps(props);
      herdrLimited = base === null ? null : await withSlice(base, props, true);
      if (herdrLimited === false && agentScopeEnabled()) {
        // Slice unreadable ⇒ keep herdr's own verdict (false), not unknown.
        herdrLimited = await showLimits(AGENT_SLICE, true).then(
          (p) => agentSliceLimitFromProps(p, true),
          () => false,
        );
      }
    } catch {
      herdrLimited = null; // systemctl absent/failed ⇒ unknown
    }
  }

  let swap: { total: number; used: number } | null = null;
  let memTotal: number | null = null;
  try {
    const meminfo = await readFile("/proc/meminfo", "utf8");
    swap = parseSwap(meminfo);
    memTotal = parseMemTotal(meminfo);
  } catch {
    /* best-effort: no /proc/meminfo ⇒ swap/memTotal stay null */
  }

  const readPsi = async (res: string): Promise<number | null> => {
    try {
      return parsePsiAvg10(await readFile(`/proc/pressure/${res}`, "utf8"));
    } catch {
      return null;
    }
  };
  const [memory, io] = await Promise.all([readPsi("memory"), readPsi("io")]);
  const pressure = memory !== null || io !== null ? { memory, io } : null;

  return {
    unit,
    userScope,
    limited,
    herdrLimited,
    swap,
    pressure,
    memTotal,
    cpuCount: cpus().length,
  };
}

/** Default `applyHostLimits`: `systemctl --user set-property <unit> MemoryHigh=… CPUQuota=…` per
 *  (de-duped) unit — live + persistent, no restart. `--user` is always valid: a fix is only emitted
 *  for a user-scoped Shepherd, and herdr is only listed once `--user show` proved it a loaded user
 *  unit. execFile argv (no shell) + server-computed limit strings ⇒ no injection surface (#1839). */
async function defaultApplyHostLimits(
  units: string[],
  { memoryHigh, cpuQuota }: { memoryHigh: string; cpuQuota: string },
): Promise<void> {
  for (const unit of new Set(units)) {
    await execFileAsync(
      "systemctl",
      ["--user", "set-property", unit, `MemoryHigh=${memoryHigh}`, `CPUQuota=${cpuQuota}`],
      { encoding: "utf8", timeout: DIAGNOSTICS_PROBE_TIMEOUT_MS },
    );
  }
}

// ── herdr_health check (#1835) ────────────────────────────────────────────────
// Diagnose-only runtime-hygiene / Soll-Ist reconciliation: correlate active Shepherd sessions
// against the herdr agent fleet and warn when an unclaimed, non-helper pane still holds a LIVE
// foreground process — a genuine leftover/zombie. It NEVER flags a running/pending session (its
// agent is claimed), a Shepherd helper agent, or a shell-only husk (the tab-reaper's domain).
// Pure scan — no kills, no pane-close. Payload purity holds: only counts cross into
// `HerdrFleetFacts`, never into the snapshot; the probe emits only {id,state,hintKey}. The systemd
// "Tasks" figure (threads, not processes) is deliberately NOT read here — it is not an alarm; the
// threads≠processes caveat is carried by the `herdr-hygiene` glossary term, and any numeric read is
// the drill-down follow-up.

/** Non-secret herdr-fleet facts, produced by `readHerdrFleet`, classified by `classifyHerdrFleet`.
 *  Counts only — never crosses into the snapshot. */
export interface HerdrFleetFacts {
  /** Unclaimed, non-helper panes whose foreground holds a LIVE (non-shell) process — the
   *  leftover/zombie signal. Drives the warning. */
  orphanLive: number;
  /** Unclaimed, non-helper panes that are shell-only husks (no live process). Measured for the
   *  shell-vs-live distinction (and the future drill-down); does NOT drive state — husks are the
   *  tab-reaper's domain and counting them here would over-fire the warning. */
  orphanHusk: number;
}

/** Map herdr-fleet facts → check. Only a live leftover proc warrants the hygiene warning; a
 *  shell-only husk (`orphanHusk`) is benign here. Uninspectable (herdr unreachable) is produced by
 *  the probe's `onTimeout`, not here. */
export function classifyHerdrFleet(f: HerdrFleetFacts): DiagnosticCheck {
  const id = "herdr_health";
  return f.orphanLive > 0
    ? { id, state: "warning", hintKey: "diagnostics_hint_herdr_health_leftover" }
    : { id, state: "ok", hintKey: "diagnostics_hint_herdr_health_ok" };
}

// ── sandbox_membrane check (#2111) ───────────────────────────────────────────
// The bwrap backend self-test proves node+git start inside the membrane. It never launches the
// AGENT binary — so a host whose launcher dies under the membrane (a version manager rebuilding
// shims against a read-only bind, say) reported a healthy sandbox while every wrapped role died at
// launch. This row observes the thing that actually matters.

/**
 * The `sandbox_membrane` row (#2111): every wrapped role dies at launch if its agent binary cannot
 * start inside the membrane, and until now nothing observed that — the backend self-test proves
 * node+git, not the agent.
 *
 * A host without bwrap gets an `optional` row (#2100): the built-in default sandbox profile
 * falls back to trusted there, so new repos run unconfined and an explicit standard/autonomous repo
 * runs degraded — said once here rather than as a banner on every session. An installed bwrap whose
 * self-test fails is an `error`: the default stays standard there, so every such session runs
 * degraded until the host is fixed. `null` ⇒ push nothing for a host with no agent CLI at all (the
 * `claude` / `codex` rows already say so).
 *
 * GUIDANCE-ONLY, like `claude_install`: no `remediation`, no `fixActionKey`. The fix is host-side
 * toolchain surgery — which manager owns the binary, which path it rebuilds — not something
 * Shepherd gets to do behind a button.
 *
 * `hintParams` carries the AGENT NAME only. The launcher's own output is the whole diagnosis but
 * contains absolute host paths, which this payload bans; it goes to the server log instead (see
 * `runProbe`).
 */
export function classifyMembraneLaunch(f: MembraneLaunchFacts): DiagnosticCheck | null {
  if (f.backend === null) {
    return f.selfTestFailed
      ? {
          id: "sandbox_membrane",
          state: "error",
          hintKey: "diagnostics_hint_sandbox_membrane_selftest_failed",
        }
      : {
          id: "sandbox_membrane",
          state: "optional",
          hintKey: "diagnostics_hint_sandbox_membrane_unavailable",
        };
  }
  if (f.agents.length === 0) return null;
  const broken = f.agents.find((a) => a.state === "broken");
  if (broken) {
    return {
      id: "sandbox_membrane",
      state: "error",
      hintKey: "diagnostics_hint_sandbox_membrane_broken",
      hintParams: { agent: broken.agent },
    };
  }
  if (f.agents.some((a) => a.state === "uninspectable")) {
    return {
      id: "sandbox_membrane",
      state: "optional",
      hintKey: "diagnostics_hint_sandbox_membrane_uninspectable",
    };
  }
  return { id: "sandbox_membrane", state: "ok", hintKey: "diagnostics_hint_sandbox_membrane_ok" };
}

/** postgres (#4232): null (row omitted) while the feature is off. Docker unreachable is an error;
 *  a running-but-unready server or settings awaiting a recreate are warnings; stopped is ok — it
 *  starts on demand, pulling the image first if needed. */
export function classifyPostgres(s: PostgresStatus): DiagnosticCheck | null {
  if (!s.enabled) return null;
  const row = (state: DiagnosticCheck["state"], hint: string): DiagnosticCheck => ({
    id: "postgres",
    state,
    hintKey: `diagnostics_hint_postgres_${hint}`,
  });
  if (!s.docker) return row("error", "docker");
  if (s.container === "running" && !s.ready) return row("warning", "unhealthy");
  if (s.drift) return row("warning", "drift");
  if (s.container === "running") return row("ok", "running");
  return row("ok", s.image ? "stopped" : "image");
}

/** What the `entire_secret` row classifies, per configured Entire host. */
type EntireSecretFacts = Pick<EntireHostStatus, "host" | "secretValid" | "expiry" | "daysLeft">;
/** `malformed`: the stored secret doesn't parse, so no login works whatever its date says. */
type EntireSecretVerdict = EntireExpiry | "malformed";
/** Most urgent first; an unknown date outranks a good one, so it isn't hidden by another host. */
const ENTIRE_SECRET_ORDER: EntireSecretVerdict[] = [
  "malformed",
  "expired",
  "soon",
  "unknown",
  "ok",
];
const ENTIRE_SECRET_STATE: Record<EntireSecretVerdict, DiagnosticState> = {
  malformed: "error",
  expired: "error",
  soon: "warning",
  unknown: "optional",
  ok: "ok",
};

/** entire_secret (#4763): the Entire host whose secret needs attention first, or null (row
 *  omitted) without one. Entire can't be asked, so this rests on the secret's form and the date
 *  entered in Settings. */
export function classifyEntireSecret(hosts: EntireSecretFacts[]): DiagnosticCheck | null {
  const verdict = (h: EntireSecretFacts) => (h.secretValid ? h.expiry : "malformed");
  const rank = (h: EntireSecretFacts) => ENTIRE_SECRET_ORDER.indexOf(verdict(h));
  const [first] = [...hosts].sort(
    (a, b) => rank(a) - rank(b) || (a.daysLeft ?? 0) - (b.daysLeft ?? 0),
  );
  if (!first) return null;
  return {
    id: "entire_secret",
    state: ENTIRE_SECRET_STATE[verdict(first)],
    hintKey: `diagnostics_hint_entire_secret_${verdict(first)}`,
    hintParams: {
      host: first.host,
      ...(first.daysLeft === null ? {} : { days: String(first.daysLeft) }),
    },
  };
}

// ── sandbox_egress check (#3459) ─────────────────────────────────────────────

/** What the `sandbox_egress` row classifies. `egress` is null when `sandboxBackend` is null — no
 *  bwrap backend means egress is never wired, so it is not probed. `autonomousRepos` are repo NAMES
 *  (never paths) whose resolved sandbox profile is `autonomous`. */
export interface SandboxEgressFacts {
  sandboxBackend: SandboxBackend;
  egress: EgressProbeFacts | null;
  autonomousRepos: string[];
}

/**
 * The `sandbox_egress` row (#3459): without the egress backend the autonomous profile cannot be
 * enforced, so every unattended autonomous spawn is refused and interactive autonomous sessions
 * run without network confinement — until now visible only in the server log.
 *
 * `error` only when some repo is actually autonomous; otherwise the gap is latent ⇒ `warning`.
 * `null` (row omitted) on a host with no bwrap backend: `sandbox_membrane` already reports that the
 * sandbox is unavailable, and egress never applies there.
 *
 * GUIDANCE-ONLY: the fix is a privileged package install (same reasoning as git/chromium in
 * `GUIDANCE_ONLY`), so the per-distro commands live in the hint copy, not in `remediation`.
 */
export function classifySandboxEgress(f: SandboxEgressFacts): DiagnosticCheck | null {
  if (f.sandboxBackend === null || f.egress === null) return null;
  const id = "sandbox_egress";
  if (f.egress.backend !== null) {
    return { id, state: "ok", hintKey: "diagnostics_hint_sandbox_egress_ok" };
  }
  const blocking = f.autonomousRepos.length > 0;
  const state: DiagnosticState = blocking ? "error" : "warning";
  const kind = f.egress.missingTools.length > 0 ? "missing" : "selftest";
  const hintParams: Record<string, string> = {};
  if (kind === "missing") hintParams.tools = f.egress.missingTools.join(", ");
  if (blocking) hintParams.repos = f.autonomousRepos.join(", ");
  return {
    id,
    state,
    hintKey: `diagnostics_hint_sandbox_egress_${kind}${blocking ? "_blocking" : ""}`,
    ...(Object.keys(hintParams).length > 0 ? { hintParams } : {}),
  };
}

// ── android_sdk + host_adb_guard checks ──────────────────────────────────────

/** `repos` are the NAMES of repos with the Android SDK switch on. */
export interface AndroidSdkFacts {
  repos: string[];
  readiness: AndroidReadiness;
  /** Whether `scripts/seed-gradle-ro-cache.sh` has filled the shared Gradle cache. */
  gradleCacheSeeded: boolean;
}

const ANDROID_PART: Record<AndroidMissing, string> = {
  sdk: "Android SDK",
  cmdlineTools: "cmdline-tools/latest",
  systemImage: "system-images",
  kvm: "/dev/kvm",
  jdk: "JDK 17+",
};

/** The `android_sdk` row: `error` when the host lacks something the switch needs, because every
 *  sandboxed start of those repos is then refused. Null (no row) while no repo has it on. */
export function classifyAndroidSdk(f: AndroidSdkFacts): DiagnosticCheck | null {
  if (f.repos.length === 0) return null;
  const id = "android_sdk";
  if (f.readiness.ok) {
    const cache = f.gradleCacheSeeded ? "seeded" : "unseeded";
    return { id, state: "ok", hintKey: `diagnostics_hint_android_sdk_ok_${cache}` };
  }
  return {
    id,
    state: "error",
    hintKey: "diagnostics_hint_android_sdk_missing",
    hintParams: {
      parts: f.readiness.missing.map((m) => ANDROID_PART[m]).join(", "),
      repos: f.repos.join(", "),
    },
  };
}

/** The `host_adb_guard` row: whether sandboxed sessions are kept off the host's adb server. */
export function classifyHostAdbGuard(s: HostAdbGuardStatus | null): DiagnosticCheck | null {
  if (!s) return null;
  const id = "host_adb_guard";
  if (s.active) return { id, state: "ok", hintKey: "diagnostics_hint_host_adb_guard_ok" };
  return {
    id,
    state: "warning",
    hintKey: `diagnostics_hint_host_adb_guard_${s.cause}`,
    ...(s.cause === "open" ? { hintParams: { routes: s.detail } } : {}),
  };
}

// ── tmp_inodes check (#1862) ─────────────────────────────────────────────────
// A tmpfs caps INODES independently of bytes, so an agent that puts a worktree + dependency
// install on it can exhaust the table while `df -h` still shows the volume mostly empty. Every
// write then fails ENOSPC and the session is effectively bricked — a failure that reads as "disk
// full" and sends operators the wrong way. This row names the real cause.

/** `fixActionKey` for the tmp_inodes one-click forced sweep. Dispatched in `fix()`, and registered
 *  in the UI's `codeFixChrome` map — an unregistered key falls back to the generic `*_code`
 *  strings, which are folder-trust copy. */
const TMP_INODES_FIX_ACTION = "diagnostics_fix_action_tmp_inodes";

/** Hint keys per pressure signal. Separate sets because the two readings describe different
 *  things: a share of a fixed inode table vs. how much has accumulated where there is no table. */
const TMP_INODE_HINTS = {
  ok: "diagnostics_hint_tmp_inodes_ok",
  high: "diagnostics_hint_tmp_inodes_high",
  critical: "diagnostics_hint_tmp_inodes_critical",
} as const;
const TMP_ENTRY_HINTS = {
  ok: "diagnostics_hint_tmp_entries_ok",
  high: "diagnostics_hint_tmp_entries_high",
  critical: "diagnostics_hint_tmp_entries_critical",
} as const;

/** Non-secret temp-filesystem pressure facts for the `tmp_inodes` check. The signal is whichever
 *  reading the measured roots support — an inode percentage where the filesystem caps inodes, an
 *  accumulated top-level entry count where it does not (btrfs/XFS/ZFS allocate them dynamically,
 *  so a percentage is meaningless), or nothing at all. Bands are passed in rather than read from
 *  env here so the classifier stays pure and testable. */
export interface TmpInodeFacts {
  signal: TmpPressureSignal;
  /** Warning band — `SHEPHERD_TMP_INODE_PCT`, the SAME knob that gates the sweep. */
  warnPct: number;
  /** Error band — `TMP_INODE_ERROR_PCT`, raised to `warnPct` when the knob exceeds it. */
  errorPct: number;
  /** Warning band for the entry-count signal — `SHEPHERD_TMP_ENTRY_LIMIT`, again the same knob
   *  that gates the sweep on a filesystem with no inode ceiling. */
  warnEntries: number;
  /** Error band for the entry-count signal. */
  errorEntries: number;
}

/** Map inode facts → check. `null` use% is `optional`/uninspectable (never degrades the health
 *  pip) — matching the `host_capacity` precedent for a host we cannot assess. The row warns at
 *  exactly the point the sweeper starts acting, so an operator who raised `SHEPHERD_TMP_INODE_PCT`
 *  is not warned about a state they deliberately told the sweeper to ignore.
 *
 *  Expects ORDERED, in-range bands (`0 < warnPct <= errorPct`) — `tmpInodeBands()` guarantees that,
 *  precisely because the raw knob does not: `0` means "always sweep" for the gate but would mean
 *  "always warn" here, which no fix could clear. */
export function classifyTmpInodes(f: TmpInodeFacts): DiagnosticCheck {
  const id = "tmp_inodes";
  if (f.signal.kind === "uninspectable") {
    return { id, state: "optional", hintKey: "diagnostics_hint_tmp_inodes_uninspectable" };
  }

  // Each signal carries its own copy: "plenty of inodes free" is simply untrue of a filesystem
  // that has no inode ceiling, where the honest statement is about what has piled up.
  const [value, warn, error, keys] =
    f.signal.kind === "inode-pct"
      ? ([f.signal.usePct, f.warnPct, f.errorPct, TMP_INODE_HINTS] as const)
      : ([f.signal.entries, f.warnEntries, f.errorEntries, TMP_ENTRY_HINTS] as const);

  if (value >= error) {
    return { id, state: "error", hintKey: keys.critical, fixActionKey: TMP_INODES_FIX_ACTION };
  }
  if (value >= warn) {
    return { id, state: "warning", hintKey: keys.high, fixActionKey: TMP_INODES_FIX_ACTION };
  }
  return { id, state: "ok", hintKey: keys.ok };
}

/** Default `readTmpInodes`: read the worst pressure across `diagnosedRoots()` — the temp roots a
 *  sweep can actually RECLAIM — and pair it with the live bands. Deliberately more than a fixed
 *  `tmpdir()`: post-#1875 trusted agents write to a disk-backed root, so watching only the tmpfs
 *  reported a healthy filesystem while the one filling up went unseen (#1862). Deliberately less
 *  than the swept set: it omits the session-scratch roots, whose contents the row's Fix cannot
 *  remove (see `diagnosedRoots`). */
async function defaultReadTmpInodes(): Promise<TmpInodeFacts> {
  return { signal: await readTmpPressureSignal(), ...tmpInodeBands(), ...tmpEntryBands() };
}

/** Default `runTmpSweep`: the operator's forced sweep. `thresholdPct: 0` bypasses the inode gate
 *  entirely, so an unreadable/btrfs temp filesystem cannot silently suppress an explicit request.
 *  A FUNCTIONAL default deliberately — it needs nothing the service does not already have, so
 *  `index.ts` requires no wiring and there is no untestable call site. */
async function defaultRunTmpSweep(): Promise<void> {
  await sweepClaudeTmp({ thresholdPct: 0 });
}

/** Resolve the two `preview_probes` inputs (#1912) with their defaults, keeping the
 *  constructor flat — same idiom as `resolveTmpSweepDeps` / `resolveClaudeTrustDeps`.
 *  `probeHealth` defaults to `"fresh"`, correct for linux (live `/proc`) and for an
 *  unwired reaper; the real live-cell read is wired in `index.ts`. */
function resolvePreviewProbeDeps(deps: DiagnosticsDeps): {
  runPreviewProbe: () => Promise<"ok" | "unavailable" | "unsupported">;
  probeHealth: () => { state: "none" | "stale" | "fresh"; driven: boolean };
} {
  return {
    runPreviewProbe: deps.runPreviewProbe ?? (() => defaultRunPreviewProbe()),
    probeHealth: deps.probeHealth ?? (() => ({ state: "fresh", driven: true })),
  };
}

/** Resolve both tmp_inodes deps in one place, mirroring `resolveClaudeTrustDeps`. Grouping them
 *  keeps the already-long `DiagnosticsService` constructor from growing another two branches — the
 *  complexity gate is measured on that constructor, and a per-dep `??` there is what pushes it. */
function resolveTmpSweepDeps(deps: DiagnosticsDeps): {
  readTmpInodes: () => Promise<TmpInodeFacts>;
  runTmpSweep: () => Promise<void>;
} {
  return {
    readTmpInodes: deps.readTmpInodes ?? defaultReadTmpInodes,
    runTmpSweep: deps.runTmpSweep ?? defaultRunTmpSweep,
  };
}

/** Resolve the Shared Browser's Chromium the way the launcher does: a set `SHEPHERD_CHROMIUM_BIN`
 *  must itself resolve (no PATH fallback — a broken override is a broken launch), else the first
 *  {@link BINARY_CANDIDATES} entry on PATH. Null ⇒ nothing launchable. */
export async function resolveChromiumBinary(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const override = env.SHEPHERD_CHROMIUM_BIN;
  if (override) return whichAsync(override, env.PATH);
  for (const bin of BINARY_CANDIDATES) {
    const found = await whichAsync(bin, env.PATH);
    if (found) return found;
  }
  return null;
}

/** Resolve both `chromium` row inputs, keeping the constructor flat (same idiom as above). */
function resolveChromiumDeps(deps: DiagnosticsDeps): {
  resolveChromium: () => Promise<string | null>;
  anySharedBrowserEnabled: () => boolean;
} {
  return {
    resolveChromium: deps.resolveChromium ?? (() => resolveChromiumBinary()),
    anySharedBrowserEnabled: deps.anySharedBrowserEnabled ?? (() => false),
  };
}

/** The `chromium` row when no binary resolves: a `warning` once some repo relies on the Shared
 *  Browser (opening it will fail), else `optional` — nothing needs it yet. */
function chromiumMissingCheck(sharedBrowserEnabled: boolean): DiagnosticCheck {
  return sharedBrowserEnabled
    ? { id: "chromium", state: "warning", hintKey: "diagnostics_hint_chromium_missing" }
    : { id: "chromium", state: "optional", hintKey: "diagnostics_hint_chromium_optional" };
}

/** Default `readHerdrFleet`: reconcile active sessions against the herdr fleet and count unclaimed,
 *  non-helper panes by foreground-process liveness. `listAsync` rejects when herdr is unreachable →
 *  the probe's `onTimeout` uninspectable fallback. A pane adopted by a live session (`matchAgents`)
 *  is skipped — a running/pending session is never a leak. Shepherd's own short-lived helper agents
 *  are skipped via `isShepherdHelperLabel` (they legitimately register with no session and are reaped
 *  by the tab-reaper) — read off the agent's TAB label, since herdr 0.7.5 sends no `agent.name` and
 *  the old name-based skip therefore counted every live helper as a fleet orphan (#2029). The tab
 *  read is best-effort: on failure the labels are simply unavailable and no agent is skipped, which
 *  is the pre-existing behaviour. The same map disambiguates contended cwds in `matchAgents`.
 *  Per-orphan `paneForegroundProcs` is fail-closed: a throw or empty proc list is skipped (never
 *  counted on no evidence), mirroring `reapOrphanTabs`. */
export async function defaultReadHerdrFleet(
  store: Pick<SessionStore, "list">,
  herdr: Pick<IHerdrDriver, "listAsync" | "tabsAsync" | "paneForegroundProcs">,
): Promise<HerdrFleetFacts> {
  const sessions = store.list({ activeOnly: true });
  const agents = await herdr.listAsync();
  const labels = await readTabLabels(herdr);
  const matched = matchAgents(sessions, agents, () => labels);
  const claimed = new Set<string>();
  for (const a of matched.values()) if (a) claimed.add(a.terminalId);

  let orphanLive = 0;
  let orphanHusk = 0;
  for (const a of agents) {
    if (claimed.has(a.terminalId)) continue; // adopted by a live session — never a leak
    const label = labels?.get(a.tabId);
    // Shepherd's own helper agents (reaped elsewhere), identified by their tab label
    if (label !== undefined && isShepherdHelperLabel(label)) continue;
    const verdict = await classifyOrphanPane(herdr, a.paneId);
    if (verdict === "husk") orphanHusk++;
    else if (verdict === "live") orphanLive++;
  }
  return { orphanLive, orphanHusk };
}

/** Best-effort `tab_id`→label map. `undefined` on a failed read: no helper skip and no name
 *  disambiguation, which is the pre-existing behaviour, never a wrong verdict. */
async function readTabLabels(
  herdr: Pick<IHerdrDriver, "tabsAsync">,
): Promise<ReadonlyMap<string, string> | undefined> {
  try {
    return tabLabelMap(await herdr.tabsAsync());
  } catch {
    return undefined;
  }
}

/** One unclaimed pane's foreground verdict. `null` = no evidence (read threw, or an empty proc
 *  list) and is never counted — the same fail-closed rule `reapOrphanTabs` applies. */
async function classifyOrphanPane(
  herdr: Pick<IHerdrDriver, "paneForegroundProcs">,
  paneId: string,
): Promise<"live" | "husk" | null> {
  let procs: string[];
  try {
    procs = await herdr.paneForegroundProcs(paneId);
  } catch {
    return null;
  }
  if (procs.length === 0) return null;
  return procs.every((n) => SHELLS.has(n)) ? "husk" : "live";
}

/**
 * Server-side environment-readiness diagnostics (issue #623). Fans dependency
 * probes with `Promise.all` behind a TTL cache. Mirrors HerdrUpdateService:
 * injectable runners for unit tests, `check(now)` (force re-run), `current(now)`
 * (TTL-cached read).
 *
 * **Payload purity:** every probe returns exactly `{ id, state, hintKey }` where
 * `hintKey` is a UI message-key STRING (plus, where a row's message needs concrete
 * numbers, a `hintParams` bag of non-secret host facts — version triples, a size).
 * No raw stdout, tokens, absolute paths, or
 * account identity ever crosses into the snapshot — the gh probe inspects exit
 * code only, the tailscale probe parses structured output into tri-state.
 *
 * **Timeout discipline:** each probe is wrapped so a timeout/throw RESOLVES to its
 * defined non-OK state — the `Promise.all` batch never rejects.
 */
export class DiagnosticsService {
  private runVersion: (bin: string, args: string[]) => Promise<string>;
  private runHerdrLiveness: () => Promise<void>;
  private runGhAuth: () => Promise<void>;
  private ghProbeAttempts: number;
  private ghProbeRetryDelayMs: number;
  private resolveHost: () => Promise<string | null>;
  private runServeStatus: () => Promise<string>;
  private previewServeDenied: () => boolean | Promise<boolean>;
  private runRemediation: (cmd: string) => Promise<void>;
  private anyForgeRepo: () => boolean;
  private anyLightweightRepo: () => boolean;
  private detectCodexAuthMode: () => CodexAuthMode;
  private configuredCodexModels: () => readonly (string | null)[];
  private configuredClaudeModels: () => readonly (string | null)[];
  private readClaudeTrusted: () => Promise<boolean>;
  private readMiseClaude: () => Promise<MiseClaudeState>;
  private trustClaude: () => Promise<void>;
  private isApiKeyAuth: () => boolean;
  private readHostResources: () => Promise<HostCapacityFacts>;
  private readHerdrFleet: () => Promise<HerdrFleetFacts>;
  private readComposeOrphans: () => Promise<number | null>;
  private readPostgres: (() => Promise<PostgresStatus>) | undefined;
  private readEntireHosts: DiagnosticsDeps["readEntireHosts"];
  private readAndroidSdk: DiagnosticsDeps["readAndroidSdk"];
  private readHostAdbGuard: DiagnosticsDeps["readHostAdbGuard"];
  private readTmpInodes: () => Promise<TmpInodeFacts>;
  private readMembraneLaunch: () => Promise<MembraneLaunchFacts>;
  private readSandboxEgress: () => Promise<SandboxEgressFacts>;
  private runTmpSweep: () => Promise<void>;
  private applyHostLimits: (
    units: string[],
    limits: { memoryHigh: string; cpuQuota: string },
  ) => Promise<void>;
  private runPreviewProbe: () => Promise<"ok" | "unavailable" | "unsupported">;
  private probeHealth: () => { state: "none" | "stale" | "fresh"; driven: boolean };
  private resolveChromium: () => Promise<string | null>;
  private anySharedBrowserEnabled: () => boolean;
  private readAccepted: () => AcceptedChecks;
  private writeAccepted: (accepted: AcceptedChecks) => void;
  private last: DiagnosticsSnapshot | null = null;
  private lastAt = 0;

  constructor(deps: DiagnosticsDeps = {}) {
    this.runVersion =
      deps.runVersion ??
      (async (bin, args) => {
        const { stdout } = await execFileAsync(bin, args, {
          encoding: "utf8",
          timeout: DIAGNOSTICS_PROBE_TIMEOUT_MS,
        });
        return stdout.toString();
      });
    this.runHerdrLiveness =
      deps.runHerdrLiveness ??
      (() => defaultHerdrLiveness(config.herdrBin, DIAGNOSTICS_PROBE_TIMEOUT_MS));
    this.runGhAuth =
      deps.runGhAuth ??
      (async () => {
        // exit code only — stdout (which carries the logged-in account) is dropped.
        // A dedicated, shorter timeout than the generic probe budget keeps the retry
        // loop bounded (see config `GH_PROBE_*`). On timeout execFile SIGTERMs the child,
        // so the reject carries `killed:true` / `signal` — `ghProbe` reads that to tell a
        // transient stall apart from a real non-zero auth verdict.
        await execFileAsync("gh", ["auth", "status"], {
          encoding: "utf8",
          timeout: GH_PROBE_TIMEOUT_MS,
        });
      });
    this.ghProbeAttempts = deps.ghProbeAttempts ?? GH_PROBE_ATTEMPTS;
    this.ghProbeRetryDelayMs = deps.ghProbeRetryDelayMs ?? GH_PROBE_RETRY_DELAY_MS;
    this.resolveHost = deps.resolveHost ?? (() => resolveNodeHost());
    this.runServeStatus =
      deps.runServeStatus ??
      (async () => {
        const { stdout } = await execFileAsync("tailscale", ["serve", "status", "--json"], {
          encoding: "utf8",
          timeout: DIAGNOSTICS_PROBE_TIMEOUT_MS,
        });
        return stdout.toString();
      });
    this.previewServeDenied = resolvePreviewServeDenied(deps);
    this.runRemediation = deps.runRemediation ?? defaultRunRemediation;
    this.anyForgeRepo = deps.anyForgeRepo ?? (() => true);
    this.anyLightweightRepo = deps.anyLightweightRepo ?? (() => false);
    this.detectCodexAuthMode = deps.readCodexAuthMode ?? readCodexAuthMode;
    this.configuredCodexModels = deps.configuredCodexModels ?? (() => []);
    this.configuredClaudeModels = deps.configuredClaudeModels ?? (() => []);
    const trust = resolveClaudeTrustDeps(deps);
    this.readClaudeTrusted = trust.readClaudeTrusted;
    this.readMiseClaude = trust.readMiseClaude;
    this.trustClaude = trust.trustClaude;
    this.isApiKeyAuth = trust.isApiKeyAuth;
    this.readHostResources = deps.readHostResources ?? defaultReadHostResources;
    // No functional default: `defaultReadHerdrFleet` needs the store + herdr driver, which this
    // service doesn't hold, so the real read is wired in `index.ts`. Unwired, the fail-safe reject
    // resolves the probe to its `optional`/uninspectable `onTimeout` — never a false ok/warning.
    const reads = resolveUnwiredReads(deps);
    this.readHerdrFleet = reads.readHerdrFleet;
    this.readComposeOrphans = reads.readComposeOrphans;
    this.readPostgres = deps.readPostgres;
    this.readEntireHosts = deps.readEntireHosts;
    this.readAndroidSdk = deps.readAndroidSdk;
    this.readHostAdbGuard = deps.readHostAdbGuard;
    this.readMembraneLaunch = reads.readMembraneLaunch;
    this.readSandboxEgress = reads.readSandboxEgress;
    this.applyHostLimits = deps.applyHostLimits ?? defaultApplyHostLimits;
    const tmpSweep = resolveTmpSweepDeps(deps);
    this.readTmpInodes = tmpSweep.readTmpInodes;
    this.runTmpSweep = tmpSweep.runTmpSweep;
    const previewProbes = resolvePreviewProbeDeps(deps);
    this.runPreviewProbe = previewProbes.runPreviewProbe;
    this.probeHealth = previewProbes.probeHealth;
    const chromium = resolveChromiumDeps(deps);
    this.resolveChromium = chromium.resolveChromium;
    this.anySharedBrowserEnabled = chromium.anySharedBrowserEnabled;
    const acceptedStore = resolveAcceptedDeps(deps);
    this.readAccepted = acceptedStore.readAccepted;
    this.writeAccepted = acceptedStore.writeAccepted;
  }

  /**
   * Warn when a live-configured Codex role/global model would be rejected by the operator's
   * ChatGPT-account Codex login (the class behind silent recap failures). Returns the warning
   * check, or null when it does not apply (not chatgpt auth, or no configured model is
   * blocklisted) — so the check only surfaces as a real advisory, never as `ok` noise. Enumerates
   * the live per-role cli/model pairs + global default, then the injected repo/epic settings.
   * Role/global pairs are resolved UNCLAMPED (authMode "unknown") to see the model that WOULD be
   * spawned without the guard.
   */
  private codexModelAuthCheck(): DiagnosticCheck | null {
    if (this.detectCodexAuthMode() !== "chatgpt") return null;
    const roleOrGlobalHit = this.roleAndGlobalEnvs().some(
      (env) =>
        env.provider === "codex" &&
        env.model !== null &&
        CHATGPT_INCOMPATIBLE_CODEX_MODELS.has(env.model),
    );
    const configuredHit = this.configuredCodexModels().some(
      (model) => model !== null && CHATGPT_INCOMPATIBLE_CODEX_MODELS.has(model),
    );
    const hit = roleOrGlobalHit || configuredHit;
    return hit
      ? {
          id: "codex_model_auth",
          state: "warning",
          hintKey: "diagnostics_hint_codex_model_chatgpt_incompatible",
        }
      : null;
  }

  /** The resolved spawn environment of every per-role cli/model pair plus the global default.
   *  Resolved UNCLAMPED (authMode "unknown") so a caller sees the model that WOULD be spawned
   *  without any guard rewriting it. Shared by the two model advisories, which differ only in what
   *  they then look for in the result. */
  private roleAndGlobalEnvs(): RoleEnvironment[] {
    const pairs: Array<[string, string]> = [
      [config.recapCli, config.recapModel],
      [config.namerCli, config.namerModel],
      [config.autopilotCli, config.autopilotModel],
      [config.criticCli, config.criticModel],
      [config.docAgentCli, config.docAgentModel],
      ["inherit", "default"], // the global default provider and its matching model
    ];
    const globalModelSetting =
      config.defaultAgentProvider === "codex" ? config.defaultCodexModel : config.defaultModel;
    return pairs.map(([cli, model]) =>
      resolveRoleEnvironment(
        cli,
        model,
        config.defaultAgentProvider,
        globalModelSetting,
        "default",
        "unknown",
      ),
    );
  }

  /**
   * Warn when a live-configured CLAUDE model needs a newer Claude Code than the installed one.
   * Claude Code validates `--model` against a catalog compiled into the binary and rejects an
   * unknown pinned id with a hard 400 naming the version required, so without this the operator
   * sees only a dead spawn.
   *
   * Returns null unless a configured model actually outranks the installed CLI — never `ok` noise,
   * exactly like {@link codexModelAuthCheck}. An unreadable version is `null` and returns no row:
   * the `absent` idiom `claude_install` uses, never a guess. GUIDANCE-ONLY (no `remediation`, no
   * `fixActionKey`) — upgrading an operator's CLI is not something Shepherd does behind a button.
   */
  private claudeModelCliCheck(installedVersion: string | null): DiagnosticCheck | null {
    if (!installedVersion) return null;
    const configured = [
      ...this.roleAndGlobalEnvs()
        .filter((env) => env.provider === "claude")
        .map((env) => env.model),
      ...this.configuredClaudeModels(),
    ];
    const hit = modelNeedingNewerCli(configured, installedVersion);
    return hit
      ? {
          id: "claude_model_cli",
          state: "warning",
          hintKey: "diagnostics_hint_claude_model_cli_outdated",
          hintParams: { model: hit.model, required: hit.required, running: installedVersion },
        }
      : null;
  }

  /** Parse a (major.minor.patch) out of arbitrary `--version` output; null if none. */
  private parseVersion(out: string): string | null {
    const m = SEMVER_RE.exec(out);
    return m ? m[1]! : null;
  }

  /** Shared tri-state version probe (herdr / bun / node): missing ⇒ error,
   *  below-floor ⇒ warning, else ok. Floors are advisory — never an error.
   *
   *  herdr additionally passes a `liveness` probe + an `offline` key: once the binary
   *  is confirmed present, a daemon that doesn't answer is `error` (offline). Offline
   *  outranks an outdated-version warning — a dead server is unusable now, a
   *  live-but-old one merely wants updating. bun / node pass neither and keep the
   *  binary-only tri-state. */
  private async versionProbe(
    id: string,
    bin: string,
    floor: string,
    keys: { ok: string; outdated: string; missing: string; offline?: string; unsupported?: string },
    liveness?: () => Promise<void>,
    opts?: { ceiling?: string; onVersion?: (version: string) => void },
  ): Promise<DiagnosticCheck> {
    const out = await this.runVersion(bin, ["--version"]);
    const version = this.parseVersion(out);
    if (!version) return { id, state: "error", hintKey: keys.missing };
    opts?.onVersion?.(version);
    // A version ABOVE the ceiling is unsupported (a herdr newer than Shepherd can drive) — an
    // error, and it outranks liveness/outdated: a reachable-but-unsupported herdr still can't spawn.
    if (opts?.ceiling && keys.unsupported && compareSemver(version, opts.ceiling) > 0) {
      return { id, state: "error", hintKey: keys.unsupported };
    }
    if (liveness && keys.offline) {
      try {
        await liveness();
      } catch (err) {
        return { id, state: "error", hintKey: this.livenessHint(id, err, keys.offline) };
      }
    }
    if (compareSemver(version, floor) < 0) {
      return { id, state: "warning", hintKey: keys.outdated };
    }
    return { id, state: "ok", hintKey: keys.ok };
  }

  private livenessHint(id: string, error: unknown, offline: string): string {
    if (id !== "herdr" || !error || typeof error !== "object" || !("runtimeState" in error))
      return offline;
    if (error.runtimeState === "restart_required") return "diagnostics_hint_herdr_restart";
    if (error.runtimeState === "unknown") return "diagnostics_hint_herdr_unknown";
    return offline;
  }

  private herdrProbe = (): Promise<DiagnosticCheck> =>
    this.versionProbe(
      "herdr",
      config.herdrBin,
      HERDR_MIN_VERSION,
      {
        ok: "diagnostics_hint_herdr_ok",
        outdated: "diagnostics_hint_herdr_outdated",
        missing: "diagnostics_hint_herdr_missing",
        offline: "diagnostics_hint_herdr_offline",
        unsupported: "diagnostics_hint_herdr_unsupported",
      },
      this.runHerdrLiveness,
      {
        ceiling: HERDR_LAST_SUPPORTED_VERSION,
        // Keep the driver's spawn guard synced with what's installed on every periodic probe.
        onVersion: (v) => setDetectedHerdrVersion(v),
      },
    );

  private bunProbe = (): Promise<DiagnosticCheck> =>
    this.versionProbe("bun", "bun", BUN_MIN_VERSION, {
      ok: "diagnostics_hint_bun_ok",
      outdated: "diagnostics_hint_bun_outdated",
      missing: "diagnostics_hint_bun_missing",
    });

  private nodeProbe = (): Promise<DiagnosticCheck> =>
    this.versionProbe("node", "node", NODE_MIN_VERSION, {
      ok: "diagnostics_hint_node_ok",
      outdated: "diagnostics_hint_node_outdated",
      missing: "diagnostics_hint_node_missing",
    });

  /** git is presence-only: a parseable `git --version` ⇒ ok, else error. */
  private gitProbe = async (): Promise<DiagnosticCheck> => {
    const out = await this.runVersion("git", ["--version"]);
    return this.parseVersion(out)
      ? { id: "git", state: "ok", hintKey: "diagnostics_hint_git_ok" }
      : { id: "git", state: "error", hintKey: "diagnostics_hint_git_missing" };
  };

  /** gh: presence + `gh auth status` disposition (NEVER its stdout). The probe is the
   *  reported false-alarm surface — `gh auth status` reads the token from the OS keyring,
   *  so a locked keyring / D-Bus stall / cold `gh` under load can transiently time out and
   *  used to render as a hard "not logged in". So it now RETRIES (bounded) and classifies
   *  by HOW the last attempt failed rather than what it printed:
   *    • success on any attempt ⇒ ok;
   *    • ENOENT ⇒ binary missing (deterministic, no retry);
   *    • timed-out / killed on every attempt (`killed`/`signal` set — gh never rendered a
   *      verdict) ⇒ a soft, honest `gh_unverified` warning + a server-side log of the
   *      disposition only (never stderr/stdout/identity);
   *    • otherwise (gh exited with a non-zero verdict: logged-out / invalid token / bad
   *      scopes) ⇒ the actionable `gh_not_authenticated` error.
   *  When no forge-mode repos are configured, every non-ok outcome downgrades to a
   *  `not_required` warning — gh is optional when all repos are lightweight. */
  private ghProbe = async (): Promise<DiagnosticCheck> => {
    const forge = this.anyForgeRepo();
    let lastErr: unknown;
    for (let attempt = 1; attempt <= this.ghProbeAttempts; attempt++) {
      try {
        await this.runGhAuth();
        return { id: "gh", state: "ok", hintKey: "diagnostics_hint_gh_ok" };
      } catch (err) {
        lastErr = err;
        // Binary missing is deterministic — no point retrying.
        if (isEnoent(err)) return ghFailure(forge, "error", "diagnostics_hint_gh_missing");
        // Only a killed/timed-out failure is worth retrying; a non-zero EXIT is gh's
        // deterministic auth verdict, so probing it again would just delay the same answer.
        if (!isTransientProbeFailure(err)) break;
        if (attempt < this.ghProbeAttempts) await sleep(this.ghProbeRetryDelayMs);
      }
    }
    // A killed/signalled reject means gh never finished (transient timeout) — report the
    // soft "couldn't verify" state, not a false "not logged in". Otherwise gh exited with a
    // real non-zero verdict ⇒ actionable auth failure.
    if (isTransientProbeFailure(lastErr)) {
      // Log only when the warning actually surfaces (a forge repo needs gh); a
      // lightweight-only host downgrades to a benign not_required and shouldn't emit a
      // "could not be verified" line for a state the user never sees.
      if (forge) logGhUnverified(lastErr, this.ghProbeAttempts);
      return ghFailure(forge, "warning", "diagnostics_hint_gh_unverified");
    }
    return ghFailure(forge, "error", "diagnostics_hint_gh_not_authenticated");
  };

  /** git capability check for lightweight mode: requires git ≥ 2.38 for
   *  `git merge-tree --write-tree`. Only meaningful when at least one lightweight
   *  repo is configured — otherwise returns ok immediately. */
  private gitMergetreeProbe = async (): Promise<DiagnosticCheck> => {
    const out = await this.runVersion("git", ["--version"]);
    const v = parseGitVersion(out);
    if (!v || !gitVersionAtLeast(v, MIN_GIT_MAJOR, MIN_GIT_MINOR)) {
      return { id: "git_mergetree", state: "warning", hintKey: "diagnostics_hint_gitcap_old" };
    }
    return { id: "git_mergetree", state: "ok", hintKey: "diagnostics_hint_gitcap_ok" };
  };

  /** Claude Code and Codex are interchangeable agent runtimes for Shepherd:
   *  at least one must exist, the other is optional but still diagnosed. Both are
   *  PRESENCE-ONLY (no login/auth probe, no config-dir parsing). Claude presence
   *  ALSO gates the `claude_trust` folder-trust check (below).  */
  private agentCliProbes = async (): Promise<DiagnosticCheck[]> => {
    const [claudeVersionOut, codexOk] = await Promise.all([
      this.runVersion("claude", ["--version"]).catch(() => null), // best-effort: null = claude absent
      this.runVersion("codex", ["--version"])
        .then(() => true)
        .catch(() => false), // best-effort: false = codex absent
    ]);
    const claudeOk = claudeVersionOut !== null;
    const anyAgentCli = claudeOk || codexOk;
    const checks: DiagnosticCheck[] = [
      agentCliCheck("claude", claudeOk, anyAgentCli),
      agentCliCheck("codex", codexOk, anyAgentCli),
    ];
    // Folder-trust surfacing (#1683) — ONLY under subscription auth with Claude present. In api-key
    // mode the /usage probe short-circuits (never spawns), so an untrusted path wedges nothing and
    // the warning would be spurious. When untrusted, carry a path-free `fixActionKey` (a code fix,
    // no shell command) so the row offers a one-click reseed of `config.repoRoot`'s trust flag.
    if (claudeOk && !this.isApiKeyAuth()) {
      checks.push(
        (await this.readClaudeTrusted())
          ? { id: "claude_trust", state: "ok", hintKey: "diagnostics_hint_claude_trust_ok" }
          : {
              id: "claude_trust",
              state: "warning",
              hintKey: CLAUDE_TRUST_UNTRUSTED_HINT,
              fixActionKey: "diagnostics_fix_action_claude_trust",
            },
      );
    }
    // Mise-vs-native install surfacing (#2052) — the read is caught inside `claudeInstallCheck`,
    // so a slow or exploding `mise` can only cost this row, never the claude/codex rows above.
    const installCheck = claudeOk ? await this.claudeInstallCheck() : null;
    if (installCheck) checks.push(installCheck);
    // Model-vs-CLI-floor advisory: reuses the `--version` output already read above rather than
    // spawning `claude` a second time. Unparseable output ⇒ null version ⇒ no row.
    const modelCliCheck = claudeVersionOut
      ? this.claudeModelCliCheck(this.parseVersion(claudeVersionOut))
      : null;
    if (modelCliCheck) checks.push(modelCliCheck);
    return checks;
  };

  /** The `claude_install` row (#2052), or null when there is nothing to say — mise does not manage
   *  claude, a version was unreadable, or the probe is unwired/failing. Its own catch keeps a slow
   *  or exploding `mise` from costing the claude/codex rows that share `agentCliProbes`. */
  private claudeInstallCheck = async (): Promise<DiagnosticCheck | null> => {
    const state = await this.readMiseClaude().catch(() => null); // best-effort: no row on failure
    return state ? miseClaudeCheck(state) : null;
  };

  /** tailscale: missing binary / not-logged-in (resolveNodeHost null) ⇒ error;
   *  logged-in but tailscaled refuses our serve-config writes ⇒ warning (live
   *  preview cannot publish any slot until the host names an --operator);
   *  logged-in but not serving the HUD's local port (findServedPort finds no
   *  mapping for config.port in `tailscale serve status --json`) ⇒ warning
   *  (advisory — Shepherd runs fine without serve, it only gates the
   *  remote-access nicety); serving via direct serve OR a Tailscale Service ⇒
   *  ok. Never forwards raw status output. */
  private tailscaleProbe = async (): Promise<DiagnosticCheck> => {
    const host = await this.resolveHost();
    if (!host) {
      return {
        id: "tailscale",
        state: "error",
        hintKey: "diagnostics_hint_tailscale_missing",
      };
    }
    // Ordered BEFORE the serve-status read on purpose: a denied host typically still has a
    // working HUD mapping (written earlier with root, or by another user), so `findServedPort`
    // succeeds and the row would report `ok` while every preview registration is refused.
    // That green-over-broken reading is the blind spot this check exists to close.
    if (await this.previewServeDenied()) {
      return {
        id: "tailscale",
        state: "warning",
        hintKey: "diagnostics_hint_tailscale_serve_denied",
      };
    }
    const status = await this.runServeStatus();
    const served = findServedPort(status, config.port);
    if (served === null) {
      return {
        id: "tailscale",
        state: "warning",
        hintKey: "diagnostics_hint_tailscale_not_serving",
      };
    }
    return { id: "tailscale", state: "ok", hintKey: "diagnostics_hint_tailscale_ok" };
  };

  /** chromium: the Shared Browser's binary (`SHEPHERD_CHROMIUM_BIN`, else the first candidate on
   *  PATH) ⇒ ok; missing ⇒ `warning` when some repo has the Shared Browser enabled, else `optional`.
   *  Presence only — never launches the browser. */
  private chromiumProbe = async (): Promise<DiagnosticCheck> =>
    (await this.resolveChromium())
      ? { id: "chromium", state: "ok", hintKey: "diagnostics_hint_chromium_ok" }
      : chromiumMissingCheck(this.anySharedBrowserEnabled());

  /** host_capacity (#1732): classify injected/read host-resource facts. Any read failure resolves
   *  to the probe's `onTimeout` (optional/uninspectable) via the `check()` wrapper. */
  private hostCapacityProbe = async (): Promise<DiagnosticCheck> =>
    classifyHostCapacity(await this.readHostResources());

  /** tmp_inodes (#1862): classify temp-filesystem inode facts. Any read failure resolves to the
   *  probe's `onTimeout` (optional/uninspectable) via the `check()` wrapper. */
  private tmpInodesProbe = async (): Promise<DiagnosticCheck> =>
    classifyTmpInodes(await this.readTmpInodes());

  /** sandbox_membrane (#2111): does each agent binary on PATH actually start inside the membrane?
   *  No backend yields an `optional` "unavailable" row (#2100); null only when there is no agent
   *  CLI, so the row is pushed conditionally. Any read failure resolves to the probe's `onTimeout` via the `check()` wrapper. */
  private membraneLaunchProbe = async (): Promise<DiagnosticCheck[]> => {
    const check = await this.readMembraneLaunch().then(classifyMembraneLaunch);
    return check ? [check] : [];
  };

  /** sandbox_egress (#3459): conditional row (omitted without a bwrap backend). Any read failure
   *  resolves to `optional`/uninspectable in `check()`. */
  private sandboxEgressProbe = async (): Promise<DiagnosticCheck[]> => {
    const check = classifySandboxEgress(await this.readSandboxEgress());
    return check ? [check] : [];
  };

  /** android_sdk and host_adb_guard: conditional rows. A failed read is "couldn't check". */
  private androidProbe = async (): Promise<DiagnosticCheck[]> => {
    const row = async (id: string, read: () => Promise<DiagnosticCheck | null>) =>
      read().catch((): DiagnosticCheck => ({
        id,
        state: "optional",
        hintKey: `diagnostics_hint_${id}_uninspectable`,
      }));
    const { readAndroidSdk, readHostAdbGuard } = this;
    const rows = await Promise.all([
      readAndroidSdk && row("android_sdk", async () => classifyAndroidSdk(await readAndroidSdk())),
      readHostAdbGuard &&
        row("host_adb_guard", async () => classifyHostAdbGuard(await readHostAdbGuard())),
    ]);
    return rows.filter((r) => !!r);
  };

  /** postgres (#4232): conditional row, omitted while the feature is off or unwired. */
  private postgresProbe = async (): Promise<DiagnosticCheck[]> => {
    if (!this.readPostgres) return [];
    const check = classifyPostgres(await this.readPostgres());
    return check ? [check] : [];
  };

  /** entire_secret (#4763): conditional row, omitted without an Entire host or unwired. */
  private entireSecretProbe = async (): Promise<DiagnosticCheck[]> => {
    if (!this.readEntireHosts) return [];
    const check = classifyEntireSecret(await this.readEntireHosts());
    return check ? [check] : [];
  };

  /** preview_probes (#1912): does process/port detection work on this host?
   *  Classifies from BOTH the standalone backend probe AND the live snapshot-cell
   *  health (`probeHealth` is a pure read, so this adds no sync spawn). A probe
   *  reject resolves to the probe's `onTimeout` (optional/uninspectable). */
  private previewProbesProbe = async (): Promise<DiagnosticCheck> =>
    (async () => {
      const [probe, health] = [await this.runPreviewProbe(), this.probeHealth()];
      return classifyPreviewProbes(probe, health.state, health.driven);
    })();

  /** herdr_health (#1835): classify the reconciled herdr-fleet facts. Any read failure (herdr
   *  unreachable, or the fail-safe reject when unwired) resolves to the probe's `onTimeout`
   *  (optional/uninspectable) via the `check()` wrapper. */
  private herdrHealthProbe = async (): Promise<DiagnosticCheck> =>
    classifyHerdrFleet(await this.readHerdrFleet());

  private composeOrphansProbe = async (): Promise<DiagnosticCheck> => {
    const count = await this.readComposeOrphans();
    return count === null
      ? {
          id: "docker_compose",
          state: "optional",
          hintKey: "diagnostics_hint_docker_compose_unavailable",
        }
      : {
          id: "docker_compose",
          state: count > 0 ? "warning" : "ok",
          hintKey: "diagnostics_hint_docker_compose_count",
          hintParams: { count: String(count) },
        };
  };

  /** The probes, each paired with its timed-out non-OK fallback. The
   *  git_mergetree check is only added when at least one lightweight repo is
   *  configured — a conditional push so forge-only setups are unaffected. */
  private probes(): Array<{ run: Probe; onTimeout: DiagnosticCheck }> {
    const list: Array<{ run: Probe; onTimeout: DiagnosticCheck }> = [
      {
        run: this.herdrProbe,
        onTimeout: { id: "herdr", state: "error", hintKey: "diagnostics_hint_herdr_missing" },
      },
      {
        run: this.tailscaleProbe,
        onTimeout: {
          id: "tailscale",
          state: "error",
          hintKey: "diagnostics_hint_tailscale_missing",
        },
      },
      {
        run: this.gitProbe,
        onTimeout: { id: "git", state: "error", hintKey: "diagnostics_hint_git_missing" },
      },
      {
        run: this.ghProbe,
        // Defense-in-depth: ghProbe owns its own retry/timeout and no longer throws, but
        // an unexpected throw must still land on the soft "couldn't verify" state — never
        // a false "not logged in".
        onTimeout: {
          id: "gh",
          state: "warning",
          hintKey: "diagnostics_hint_gh_unverified",
        },
      },
      {
        run: this.bunProbe,
        onTimeout: { id: "bun", state: "error", hintKey: "diagnostics_hint_bun_missing" },
      },
      {
        run: this.nodeProbe,
        onTimeout: { id: "node", state: "error", hintKey: "diagnostics_hint_node_missing" },
      },
      {
        run: this.hostCapacityProbe,
        // A failed/timed-out host read = can't verify guardrails ⇒ optional (no pip degrade),
        // matching the classifier's uninspectable branch.
        onTimeout: {
          id: "host_capacity",
          state: "optional",
          hintKey: "diagnostics_hint_host_capacity_uninspectable",
        },
      },
      {
        run: this.herdrHealthProbe,
        // A failed/rejected fleet read = herdr unreachable (or unwired) ⇒ can't assess hygiene ⇒
        // optional/uninspectable (no pip degrade), matching classifyHerdrFleet's absent branch.
        onTimeout: {
          id: "herdr_health",
          state: "optional",
          hintKey: "diagnostics_hint_herdr_health_uninspectable",
        },
      },
      {
        run: this.composeOrphansProbe,
        onTimeout: {
          id: "docker_compose",
          state: "optional",
          hintKey: "diagnostics_hint_docker_compose_unavailable",
        },
      },
      {
        run: this.tmpInodesProbe,
        // A failed/timed-out statfs = can't read inode pressure ⇒ optional (no pip degrade),
        // matching the classifier's own null/uninspectable branch.
        onTimeout: {
          id: "tmp_inodes",
          state: "optional",
          hintKey: "diagnostics_hint_tmp_inodes_uninspectable",
        },
      },
      {
        run: this.previewProbesProbe,
        // A failed/timed-out backend probe = can't verify detection ⇒ optional
        // (no pip degrade), matching the other host-fact probes.
        onTimeout: {
          id: "preview_probes",
          state: "optional",
          hintKey: "diagnostics_hint_preview_probes_uninspectable",
        },
      },
      {
        run: this.chromiumProbe,
        // A failed lookup = can't confirm a launchable browser ⇒ the same missing verdict.
        onTimeout: chromiumMissingCheck(this.anySharedBrowserEnabled()),
      },
    ];
    if (this.anyLightweightRepo()) {
      list.push({
        run: this.gitMergetreeProbe,
        onTimeout: {
          id: "git_mergetree",
          state: "warning",
          hintKey: "diagnostics_hint_gitcap_old",
        },
      });
    }
    // Codex model↔auth advisory: only added when a configured codex model is chatgpt-incompatible,
    // so it never surfaces as `ok` noise. Synchronous + local, so run resolves the precomputed check.
    const codexAuth = this.codexModelAuthCheck();
    if (codexAuth) list.push({ run: async () => codexAuth, onTimeout: codexAuth });
    return list;
  }

  /** Force a fresh run of all probes; sets the TTL cache. A probe that throws /
   *  times out resolves to its defined non-OK fallback — the batch never rejects. */
  async check(now: number): Promise<DiagnosticsSnapshot> {
    const [
      checks,
      agentCliChecks,
      membraneChecks,
      egressChecks,
      postgresChecks,
      entireChecks,
      androidChecks,
    ] = await Promise.all([
      Promise.all(this.probes().map(({ run, onTimeout }) => run().catch(() => onTimeout))),
      this.agentCliProbes().catch((): DiagnosticCheck[] => [
        { id: "claude", state: "error", hintKey: "diagnostics_hint_claude_missing" },
        { id: "codex", state: "error", hintKey: "diagnostics_hint_codex_missing" },
      ]),
      // Conditional row (#2111), which is why it is not in `probes()` — that shape demands exactly
      // one check per probe. Two distinct absences: the classifier returns null for NOT APPLICABLE
      // (no agent CLI) and the row is omitted, while a REJECTED read — the
      // unwired fail-safe, or a read that genuinely failed — is "tried and couldn't" and surfaces
      // as `optional`. Never a false ok either way.
      this.membraneLaunchProbe().catch((): DiagnosticCheck[] => [
        {
          id: "sandbox_membrane",
          state: "optional",
          hintKey: "diagnostics_hint_sandbox_membrane_uninspectable",
        },
      ]),
      // Conditional for the same reason (#3459): omitted without a bwrap backend; a rejected read
      // (unwired, or a probe that timed out) is "couldn't check" ⇒ `optional`, never a false ok.
      this.sandboxEgressProbe().catch((): DiagnosticCheck[] => [
        {
          id: "sandbox_egress",
          state: "optional",
          hintKey: "diagnostics_hint_sandbox_egress_uninspectable",
        },
      ]),
      // Conditional too (#4232): omitted while Postgres is off; a failed read is "couldn't check".
      this.postgresProbe().catch((): DiagnosticCheck[] => [
        { id: "postgres", state: "optional", hintKey: "diagnostics_hint_postgres_uninspectable" },
      ]),
      this.entireSecretProbe().catch((): DiagnosticCheck[] => [
        {
          id: "entire_secret",
          state: "optional",
          hintKey: "diagnostics_hint_entire_secret_uninspectable",
        },
      ]),
      this.androidProbe(),
    ]);
    checks.splice(4, 0, ...agentCliChecks, ...membraneChecks, ...egressChecks);
    checks.push(...postgresChecks, ...entireChecks, ...androidChecks);
    // Annotate each non-ok, auto-fixable check with its verbatim Fix command. Only
    // attach the key when a command exists (guidance-only / ok stay absent), so
    // payload-purity expectations hold.
    for (const c of checks) {
      if (c.state === "ok") continue;
      const cmd = autoFixCommandFor(c.hintKey);
      if (cmd) c.remediation = cmd;
    }
    const accepted = this.readAccepted();
    const pruned = pruneAccepted(checks, accepted);
    if (pruned !== accepted) this.writeAccepted(pruned);
    const snapshot: DiagnosticsSnapshot = {
      ...applyAcceptance(checks, pruned),
      generatedAt: now,
    };
    this.last = snapshot;
    this.lastAt = now;
    return snapshot;
  }

  /** Accept `checkId`'s current problem (#4313): store its live `hintKey`, then return the cached
   *  snapshot re-derived (no re-probe). Throws {@link DiagnosticsAcceptError} for an unknown id or a
   *  check that is not `warning`/`error`. */
  async accept(checkId: string, now: number): Promise<DiagnosticsSnapshot> {
    const snapshot = await this.current(now);
    const check = snapshot.checks.find((c) => c.id === checkId);
    if (!check) throw new DiagnosticsAcceptError("unknown");
    if (!isAcceptableState(check.state)) throw new DiagnosticsAcceptError("not-acceptable");
    this.writeAccepted({ ...this.readAccepted(), [checkId]: check.hintKey });
    return this.rederive(snapshot);
  }

  /** Revoke `checkId`'s acceptance (idempotent), then return the cached snapshot re-derived. */
  async unaccept(checkId: string, now: number): Promise<DiagnosticsSnapshot> {
    const snapshot = await this.current(now);
    const accepted = this.readAccepted();
    if (checkId in accepted) {
      const next = { ...accepted };
      delete next[checkId];
      this.writeAccepted(next);
    }
    return this.rederive(snapshot);
  }

  /** Re-apply the stored acceptance to an existing snapshot and make it the cached one. */
  private rederive(snapshot: DiagnosticsSnapshot): DiagnosticsSnapshot {
    const next = { ...snapshot, ...applyAcceptance(snapshot.checks, this.readAccepted()) };
    this.last = next;
    return next;
  }

  /** TTL-cached read: returns the cached snapshot when fresh, else re-`check`s. */
  current(now: number): Promise<DiagnosticsSnapshot> {
    if (this.last && now - this.lastAt < DIAGNOSTICS_TTL_MS) {
      return Promise.resolve(this.last);
    }
    return this.check(now);
  }

  /** Run the fix for `checkId`, then force a fresh probe and return the new snapshot. Four dispatch
   *  paths, all fail-closed (a rejection propagates so the caller maps it to an explicit failure,
   *  never a false pass):
   *   - **claude_trust code fix** (dispatched by hintKey): seeds `config.repoRoot`'s folder-trust flag
   *     — a dynamic path payload-purity keeps out of `remediation`, so it has no shell command.
   *     Read-gated (skips the write when already trusted); same whole-file clobber caveat as the
   *     /usage probe seed.
   *   - **host_capacity code fix** (dispatched by `fixActionKey`): `set-property` the carried
   *     `MemoryHigh`/`CPUQuota` on the carried unbounded units (#1839).
   *   - **tmp_inodes code fix** (dispatched by `fixActionKey`): a forced tmp sweep that bypasses its
   *     own inode gate (#1862). Unlike the others this one commonly leaves the check NON-ok — it
   *     reclaims only what Shepherd owns — which is why it carries its own unresolved-toast copy.
   *   - **shell remediation**: the verbatim command for the hintKey.
   *  Throws if the check is unknown or has no code fix and no auto-fix command. */
  async fix(checkId: string, now: number): Promise<DiagnosticsSnapshot> {
    if (checkId !== "herdr") return this.fixCheck(checkId, now);
    if (maintenance.active) throw new Error("no remediation for herdr during maintenance");
    maintenance.begin();
    try {
      return await this.fixCheck(checkId, now);
    } finally {
      maintenance.end();
    }
  }

  private async fixCheck(checkId: string, now: number): Promise<DiagnosticsSnapshot> {
    const snapshot = checkId === "herdr" ? await this.check(now) : await this.current(now);
    const check = snapshot.checks.find((c) => c.id === checkId);
    if (!check) throw new Error(`unknown check ${checkId}`);
    if (check.hintKey === CLAUDE_TRUST_UNTRUSTED_HINT) {
      if (!(await this.readClaudeTrusted())) await this.trustClaude(); // read-gated seed
      return this.check(now); // forced re-probe reflects the fix
    }
    // host_capacity code fix (#1839): dispatch on the fixActionKey (NOT hintKey — two warning
    // hintKeys can carry it) and apply exactly the units + values the snapshot check carried, so the
    // operator applies precisely what the confirm modal reviewed.
    if (check.fixActionKey === HOST_CAPACITY_FIX_ACTION && check.fixActionParams) {
      const { units, memoryHigh, cpuQuota } = check.fixActionParams;
      if (units && memoryHigh && cpuQuota) {
        await this.applyHostLimits(units.split(" ").filter(Boolean), { memoryHigh, cpuQuota });
        return this.check(now); // forced re-probe reflects the fix
      }
    }
    // tmp_inodes forced sweep (#1862): dispatch on the fixActionKey (two states carry it). The
    // sweep bypasses its own inode gate, so it acts even when the temp filesystem is unreadable —
    // but it only drops what this release knows how to reclaim, so the row commonly stays non-ok
    // (the unresolved-toast copy says so rather than blaming a stale check).
    if (check.fixActionKey === TMP_INODES_FIX_ACTION) {
      await this.runTmpSweep();
      return this.check(now); // forced re-probe reflects the fix
    }
    const cmd = autoFixCommandFor(check.hintKey);
    if (!cmd) throw new Error(`no remediation for ${checkId}`);
    await this.runRemediation(cmd); // rejection propagates → fail closed
    return this.check(now); // forced re-probe reflects the fix
  }
}
