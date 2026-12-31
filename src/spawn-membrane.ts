import type { CapacityCheck, CapacityInterruptionCheck } from "./codex-capacity";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname } from "node:path";
import { config } from "./config";
import { claudeConfigPath, stripProjectSettings } from "./claude-trust";
import type { MembraneStateInputs } from "./membrane-state";
import { apiKeyMembraneFields, apiKeyPassthroughEnv } from "./spawn-auth";
import { PluginSpawnAborted, type SpawnDescriptor, type SpawnPatch } from "./plugins/types";
import { toolGuardMembranePaths } from "./tool-guard-hook";
import { agentSkillsMembranePaths } from "./agent-skills";
import { hostAdbGuardPrefix } from "./host-adb-guard";
import { prepareGitStore } from "./git-store-prep";
import type { WorktreeAdmin } from "./worktree-admin";
import {
  detectBackend as realDetectBackend,
  wrapArgv,
  safeRealpath,
  collectPassthroughEnv,
  type SandboxBackend,
  type MembraneInputs,
} from "./sandbox";
import {
  membraneAgentOf,
  probeMembraneLaunch,
  type MembraneAgent,
  type MembraneLaunch,
} from "./membrane-launch";

export interface MembraneEnv {
  claudeDir: string;
  home: string;
  nodeBinReal: string;
  /** Real bun binary (config.bunBin, #3351); null/absent = none on the host. */
  bunBinReal?: string | null;
  extraEnv?: Record<string, string>;
  /** The ACTIVE projects dir (config.claudeProjectsDir) — where Shepherd's usage/activity
   *  readback looks. A plugin-redirected aux spawn (#1213) binds THIS as the (pool)
   *  claudeDir's `projects` so the transcript still lands where readback reads it. */
  projectsDir?: string;
}

/** Injectable spawn/membrane seams shared by every reviewer-style spawner. Tests override
 *  these so no real bwrap probe runs and no host paths are touched. */
export interface MembraneSeams {
  /** Defer Codex work before allocating a helper or spending its execution budget. */
  capacity?: CapacityCheck;
  capacityInterrupted?: CapacityInterruptionCheck;
  /** Injectable sandbox backend probe seam (tests inject `() => null`). PRESENCE-checked
   *  (not `??`) because the seam legitimately returns null (no backend). */
  detectBackend?: () => SandboxBackend;
  /** Injectable membrane env seam (tests inject a stub so no host paths are touched). */
  membraneEnv?: () => MembraneEnv;
  /** Plugin onSpawn hook runner (issue #1124/#1205). Absent → no hooks run (tests / no
   *  plugins / loader not yet loaded). Wired to PluginRegistry.runSpawnHooks in index.ts. */
  runSpawnHooks?: (d: SpawnDescriptor) => Promise<SpawnPatch>;
  /** Host path-existence probe (#1213). Default `fs.existsSync`; tests inject. Used to
   *  validate-and-skip a plugin's patched credentialDir that does not exist on host (the
   *  wrapped membrane hard `--ro-bind`s it — bwrap would crash on a missing source). */
  pathExists?: (p: string) => boolean;
  /** Git admin dir checks for a helper with a writable store (doc agent, plugin agents). Absent →
   *  such a spawn over a real store fails in buildMembraneFlags. */
  worktreeAdmin?: Pick<WorktreeAdmin, "prepareHelper" | "adminDir">;
  /** Brings the shared git store into the sandbox layout; defaults to the real one. */
  prepareGitStore?: (store: string) => Promise<void>;
  /** Pre-accept Claude Code's workspace-trust dialog for an aux spawn's cwd (issue #2112).
   *
   *  Every reviewer-style role runs in a FRESH detached worktree, so its cwd is never in
   *  `.claude.json`'s `projects` and Claude opens "Is this a project you trust?" on a pane no one
   *  is watching. The role then hangs to its full timeout and reports no verdict — the same
   *  end-state as a crashed launcher, which is why it hid behind #2110. Claude only skips the
   *  dialog in non-interactive mode (`-p` / no TTY), which a pane-hosted role cannot use, and no
   *  flag or settings key suppresses it; pre-seeding the flag is the only unattended path (#1075).
   *
   *  Claude Code 2.1.337+: when the checkout's project settings declare permission rules, trust
   *  on the cwd is not enough — it asks for trust on the REPOSITORY ROOT (main-checkout realpath).
   *  Reviewer kinds and the doc agent avoid that by stripping those settings first
   *  (`stripProjectSettings`, #4439/#4440) rather than trusting the whole repo.
   *
   *  Absent ⇒ no seeding (same convention as `runSpawnHooks`), which keeps tests off the real
   *  `$HOME`: this is the one seam here that WRITES to host state. Wired in index.ts. */
  trustDir?: (dir: string, configPath: string) => Promise<void>;
  /** Write the wrapped spawn's private `.claude.json` copy + create its mountpoints (audit
   *  F04/F06; see membrane-state.ts). Absent ⇒ no copy, the host file is bound READ-ONLY — same
   *  "absent keeps tests off `$HOME`" convention as `trustDir`. Wired in index.ts. */
  prepareClaudeState?: (i: MembraneStateInputs) => Promise<string | null>;
  /** "Does this agent binary actually start inside the membrane?" (issue #2111). Absent ⇒ the REAL
   *  probe, NOT a no-op: a safety gate that has to be remembered gets forgotten. It short-circuits
   *  when `backend` is null, so in TESTS only one that injects a `bwrap` backend reaches the real
   *  default — and there it throws `MembraneProbeUnwiredError` (NODE_ENV=test) rather than quietly
   *  spawning bwrap on the test host. */
  membraneLaunch?: (agent: MembraneAgent, backend: SandboxBackend) => Promise<MembraneLaunch>;
}

/** Why a wrapped aux spawn was refused before it started (issue #2111). Deliberately NOT folded into
 *  the plugin `abortSpawn` result: an abort is a considered skip, this is a broken host, and the
 *  separate discriminant is what forces every caller to decide how to surface it. */
export interface SpawnRefusal {
  /** Sentinel rendered per-locale by the UI — the server never ships English into a row. */
  summaryCode: "membrane-launch";
  /** Log-only detail. Carries the launcher's own output, INCLUDING absolute host paths, so it must
   *  never reach a diagnostics or UI payload. */
  reason: string;
}

/** Backend probe: injected seam (tests) or the real cached self-test. */
export function resolveBackend(seams: MembraneSeams): SandboxBackend {
  if (seams.detectBackend) return seams.detectBackend(); // PRESENCE-check, NOT ??
  return realDetectBackend({
    home: homedir(),
    claudeDir: config.claudeDir,
    nodeBinReal: safeRealpath(config.nodeBin),
  });
}

/** Membrane env: injected seam (tests) or real host values. */
export function resolveMembraneEnv(seams: MembraneSeams): MembraneEnv {
  if (seams.membraneEnv) return seams.membraneEnv(); // PRESENCE-check
  return {
    claudeDir: config.claudeDir,
    home: homedir(),
    nodeBinReal: safeRealpath(config.nodeBin),
    bunBinReal: config.bunBin,
    extraEnv: collectPassthroughEnv(),
    projectsDir: config.claudeProjectsDir,
  };
}

/** Assemble the standard per-task FS membrane around `argv` for an isolated reviewer-style
 *  spawn and wrap it. Returns the wrapped argv + the resolved backend (the caller needs the
 *  backend for apiKeyPassthroughEnv). Mirrors the #601 posture: an isolated worktree gets
 *  per-task binds (worktree + git common dir), not the whole repo; wrapArgv degrades to
 *  passthrough when no backend. */
export function resolveSpawnMembrane(args: {
  argv: string[];
  worktreePath: string;
  repoPath: string;
  worktree: { gitCommonDir(p: string, repoPath?: string): string };
  seams: MembraneSeams;
  /** Plugin SpawnPatch env (issue #1205), merged LAST over the membrane's passthrough extraEnv
   *  so a patched CLAUDE_CONFIG_DIR rides the bwrap --setenv (carried THROUGH --clearenv), not
   *  just the outer env. */
  extraEnv?: Record<string, string>;
  /** This spawn's `.claude.json` copy from {@link resolveAuxPatch}; null → host file RO. */
  claudeJsonCopy?: string | null;
  /** Narrower reviewer membrane (see {@link reviewerMembraneKind}). */
  reviewer?: boolean;
  /** The worktree's git admin dir; null for a reviewer membrane. */
  gitAdminDir?: string | null;
  /** The host adb guard ({@link hostAdbGuardPrefix}): these spawns are on the host network. */
  adbGuard?: string[];
}): { wrapped: string[]; backend: SandboxBackend } {
  const backend = resolveBackend(args.seams);
  const env = resolveMembraneEnv(args.seams);

  // #1213: a plugin can route the aux spawn onto a pool account by patching CLAUDE_CONFIG_DIR
  // (directly or via SpawnPatch.credentialDir). For the credential to actually EXIST inside the
  // bwrap sandbox it must be BOUND, not just --setenv'd: bind the patched dir AS the membrane's
  // claudeDir so buildMembraneFlags mounts it (+ masks/credential-binds + rw-binds its
  // .claude.json + re-sets CLAUDE_CONFIG_DIR from the bind at sandbox.ts:445). The patched dir's
  // existence is validated upstream (resolveAuxSpawn) so a missing dir never reaches the hard
  // --ro-bind here. To preserve readback, the (pool) claudeDir's `projects` is sourced from the
  // ACTIVE projects dir so the transcript lands where Shepherd's usage/activity readback looks.
  const extraEnv = { ...env.extraEnv, ...(args.extraEnv ?? {}) };
  const patchedDir = args.extraEnv?.CLAUDE_CONFIG_DIR;
  const redirecting = typeof patchedDir === "string" && patchedDir !== env.claudeDir;
  if (redirecting) {
    // buildMembraneFlags re-sets CLAUDE_CONFIG_DIR from the bound claudeDir; drop the duplicate.
    delete extraEnv.CLAUDE_CONFIG_DIR;
  }

  const membrane: MembraneInputs = {
    worktreePath: args.worktreePath,
    gitCommonDir: args.worktree.gitCommonDir(args.worktreePath, args.repoPath),
    isolated: true,
    repoPath: args.repoPath,
    gitAdminDir: args.gitAdminDir ?? null,
    claudeDir: redirecting ? (patchedDir as string) : env.claudeDir,
    home: env.home,
    nodeBinReal: env.nodeBinReal,
    bunBinReal: env.bunBinReal ?? null,
    extraEnv,
    ...(redirecting ? { projectsBindSource: env.projectsDir ?? `${env.claudeDir}/projects` } : {}),
    // api-key mode: a bwrap-wrapped reviewer masks the OAuth credential + binds the helper.
    ...apiKeyMembraneFields(),
    // #2002: same guard binds as a session spawn. Aux spawns run `--safe-mode` and carry no
    // Shepherd `--settings` hooks, so nothing here depends on it today — but the bind is what keeps
    // "the guard exists wherever a Shepherd-spawned agent runs" true if one ever does.
    agentSupportPaths: [...toolGuardMembranePaths(), ...agentSkillsMembranePaths()],
    claudeJsonCopy: args.claudeJsonCopy ?? null,
    ...(args.reviewer ? { reviewer: true } : {}),
  };
  const wrapped = wrapArgv(args.argv, { profile: "standard", backend, membrane });
  return { wrapped: backend === null ? wrapped : [...(args.adbGuard ?? []), ...wrapped], backend };
}

/** Aux kinds that only READ untrusted input and hand a verdict/draft back to the server (audit
 *  N10): they get the reviewer membrane — no gh token, no gitconfig, git common dir RO. The doc
 *  agent and plugin agents keep the task-session membrane. */
function reviewerMembraneKind(kind: SpawnDescriptor["kind"]): boolean {
  return kind === "review" || kind === "plan-gate" || kind === "maintain";
}

/** Fold a plugin SpawnPatch (issue #1124/#1205) into spawn inputs: patch.env plus
 *  credentialDir→CLAUDE_CONFIG_DIR (last — the sugar field wins over env.CLAUDE_CONFIG_DIR),
 *  and extraArgs appended to the inner argv. Single source for this merge so the session path
 *  (prepareSpawn) and the reviewer-style aux spawns can never drift. */
export function foldSpawnPatch(
  innerArgv: string[],
  patch: SpawnPatch,
): { patchEnv: Record<string, string>; finalArgv: string[] } {
  const patchEnv: Record<string, string> = {
    ...(patch.env ?? {}),
    ...(patch.credentialDir ? { CLAUDE_CONFIG_DIR: patch.credentialDir } : {}),
  };
  const finalArgv = patch.extraArgs?.length ? [...innerArgv, ...patch.extraArgs] : innerArgv;
  return { patchEnv, finalArgv };
}

/** Run the plugin onSpawn hook (if wired), fold the returned patch, and validate-and-skip a
 *  routed credentialDir (#1213). Returns the folded `{ patchEnv, extraArgs }`, or `{ aborted }`
 *  when a hook calls ctx.abortSpawn. Extracted from resolveAuxSpawn to keep that tail flat.
 *
 *  Yields `extraArgs` rather than a finished `finalArgv` (#1944) so {@link assembleAuxSpawn} can
 *  re-assemble the SAME spawn around a different inner argv — the argv-budget probe measures a
 *  zero-length-prompt variant, and a patch's extraArgs must ride along or the measurement misses
 *  them. `foldSpawnPatch` still owns the merge order for both halves. */
async function foldAuxPatch(
  args: {
    argv: string[];
    repoPath: string;
    seams: MembraneSeams;
    descriptor: {
      sessionId: string;
      kind: SpawnDescriptor["kind"];
      parentSessionId?: string;
      model?: string | null;
      agentProvider?: string;
    };
  },
  baseEnv: Record<string, string> | undefined,
): Promise<
  { patchEnv: Record<string, string>; extraArgs: string[] } | { aborted: PluginSpawnAborted }
> {
  if (!args.seams.runSpawnHooks) return { patchEnv: {}, extraArgs: [] };

  let patch: SpawnPatch;
  try {
    patch = await args.seams.runSpawnHooks({
      sessionId: args.descriptor.sessionId,
      kind: args.descriptor.kind,
      parentSessionId: args.descriptor.parentSessionId,
      repoRoot: args.repoPath,
      model: args.descriptor.model ?? null,
      // The argv binary is what actually launches; the global default only for an unknown one.
      agentProvider:
        args.descriptor.agentProvider ?? membraneAgentOf(args.argv) ?? config.defaultAgentProvider,
      argv: [...args.argv],
      env: baseEnv ?? {},
      isolated: true,
    });
  } catch (e) {
    if (e instanceof PluginSpawnAborted) return { aborted: e };
    throw e;
  }

  // Fold through the shared helper so the aux path and the session path can never drift on merge
  // order; only the argv half is taken as `extraArgs` (see the doc above).
  const { patchEnv } = foldSpawnPatch(args.argv, patch);
  const extraArgs = [...(patch.extraArgs ?? [])];

  // #1213 validate-and-skip: a routed credentialDir must EXIST on host. The wrapped membrane hard
  // `--ro-bind`s it (bwrap crashes on a missing source); the unwrapped path would create an empty
  // dir → unauthenticated. Either way, drop a non-existent dir and fall OPEN to the active account,
  // logging so the misconfig is visible (rather than an opaque crash or silent re-login).
  const routed = patchEnv.CLAUDE_CONFIG_DIR;
  const pathExists = args.seams.pathExists ?? existsSync;
  if (typeof routed === "string" && routed.length > 0 && !pathExists(routed)) {
    console.warn(
      `[spawn] plugin credentialDir not found on host; falling back to the active account: ${routed}`,
    );
    delete patchEnv.CLAUDE_CONFIG_DIR;
  }

  return { patchEnv, extraArgs };
}

/** Everything about an aux spawn that costs an `await` to learn: the sandbox backend probe, the
 *  api-key base env, and the folded plugin patch. Resolved ONCE per spawn by
 *  {@link resolveAuxPatch}, then handed to {@link assembleAuxSpawn} — possibly several times, with
 *  different inner argvs — to produce byte-exact spawn inputs synchronously. */
export interface AuxPatch {
  backend: SandboxBackend;
  /** The wrapped spawn's `.claude.json` copy (null → host file RO, or nothing wrapped). */
  claudeJsonCopy: string | null;
  baseEnv: Record<string, string> | undefined;
  patchEnv: Record<string, string>;
  extraArgs: string[];
  /** Narrower reviewer membrane, from the descriptor kind ({@link reviewerMembraneKind}). */
  reviewer: boolean;
  /** The worktree's git admin dir ({@link prepareHelperGit}); null for a reviewer membrane. */
  gitAdminDir: string | null;
  /** See {@link resolveSpawnMembrane}. */
  adbGuard: string[];
}

export interface AuxSpawnArgs {
  argv: string[];
  worktreePath: string;
  repoPath: string;
  worktree: { gitCommonDir(p: string, repoPath?: string): string };
  seams: MembraneSeams;
  descriptor: {
    sessionId: string;
    kind: SpawnDescriptor["kind"];
    parentSessionId?: string;
    model?: string | null;
    agentProvider?: string;
  };
}

/** Launch probe: injected seam (tests) or the real TTL-cached probe. PRESENCE-checked, not `??` —
 *  the seam legitimately resolves to a non-ok state, which `??` could not express. */
function resolveMembraneLaunch(
  seams: MembraneSeams,
  agent: MembraneAgent,
  backend: SandboxBackend,
): Promise<MembraneLaunch> {
  if (seams.membraneLaunch) return seams.membraneLaunch(agent, backend);
  const env = resolveMembraneEnv(seams);
  return probeMembraneLaunch(agent, backend, {
    claudeDir: env.claudeDir,
    home: env.home,
    nodeBinReal: env.nodeBinReal,
  });
}

/** The refusal for this spawn's inner argv, or null to proceed.
 *
 *  FAIL-OPEN by construction: only a `broken` verdict (a NON-ZERO EXIT from the launcher) refuses.
 *  No backend (nothing is wrapped), an argv this probe cannot speak to, and an `uninspectable`
 *  probe all proceed — a flaky probe must never be able to block every reviewer role on a healthy
 *  host. */
async function membraneLaunchRefusal(
  argv: readonly string[],
  backend: SandboxBackend,
  seams: MembraneSeams,
): Promise<SpawnRefusal | null> {
  if (backend === null) return null; // passthrough — no membrane to fail inside
  const agent = membraneAgentOf(argv);
  if (!agent) return null;
  const launch = await resolveMembraneLaunch(seams, agent, backend);
  if (launch.state !== "broken") return null;
  return {
    summaryCode: "membrane-launch",
    reason: `${agent} does not start inside the bwrap sandbox membrane on this host: ${launch.detail}`,
  };
}

/** ASYNC half of the reviewer-style spawn tail (issue #937/#1205): probe the backend and fire the
 *  plugin onSpawn hooks, so review / plan-gate / doc-agent / standalone critic honor onSpawn
 *  exactly like a normal session spawn. Hooks fire exactly ONCE per spawn — the sync
 *  {@link assembleAuxSpawn} half may then run repeatedly without re-firing them.
 *
 *  Returns `{ aborted }` when a hook calls ctx.abortSpawn (the caller reaps the worktree + skips
 *  the spawn cleanly). */
export async function resolveAuxPatch(
  args: AuxSpawnArgs,
): Promise<AuxPatch | { aborted: PluginSpawnAborted } | { refused: SpawnRefusal }> {
  const backend = resolveBackend(args.seams);

  // #2111: prove the agent binary actually STARTS inside the membrane before paying for hooks, a
  // trust seed and a pane. A launcher that dies here produced no verdict file, which is
  // indistinguishable from a reviewer still thinking — so the caller waited out its whole timeout
  // and respawned into the same wall. Refuse fast and say why instead. Per-binary: a host whose
  // `claude` launcher is broken keeps running codex-configured roles.
  const refusal = await membraneLaunchRefusal(args.argv, backend, args.seams);
  if (refusal) return { refused: refusal };
  // No backend → passthrough (no membrane) → apiKeyPassthroughEnv carries the credential-less
  // mirror dir; with a backend the membrane masks creds in place and this is undefined.
  const baseEnv = apiKeyPassthroughEnv(backend !== null);

  const folded = await foldAuxPatch(args, baseEnv);
  if ("aborted" in folded) return folded;

  // #4439: a reviewer checkout is untrusted PR content. Strip its project settings so PR-authored
  // permission rules never widen the role's allowlist — and so Claude Code doesn't ask for
  // repository-root trust (see MembraneSeams.trustDir). The doc agent strips its own worktree
  // (DocAgentService.launchRun, #4440) so its scope gate can tolerate the deletion. Best-effort: a
  // failure leaves today's behavior, it must not cost the spawn.
  // The `-review-` path guard is fail-safe: only a createDetached checkout carries it, so a future
  // caller handing a live task worktree to a reviewer kind can never lose tracked settings.
  if (
    reviewerMembraneKind(args.descriptor.kind) &&
    basename(args.worktreePath).includes("-review-")
  ) {
    try {
      await stripProjectSettings(args.worktreePath);
    } catch (err) {
      console.warn(`[spawn] could not strip project settings in ${args.worktreePath}:`, err);
    }
  }

  // Pre-accept the workspace-trust dialog for the spawn's cwd — see MembraneSeams.trustDir. Uses
  // the SAME effective env as the spawn will, so a plugin-routed (or api-key mirror)
  // CLAUDE_CONFIG_DIR is seeded in the config file Claude will actually read, not the default one.
  // Best-effort: a failed seed costs a wedged review, but a THROWN seed would cost the spawn.
  if (args.seams.trustDir) {
    const env = resolveMembraneEnv(args.seams);
    const claudeDir =
      mergeAuxEnv(backend, baseEnv, folded.patchEnv).CLAUDE_CONFIG_DIR ?? env.claudeDir;
    try {
      await args.seams.trustDir(args.worktreePath, claudeConfigPath(env.home, claudeDir));
    } catch (err) {
      console.warn(`[spawn] could not pre-trust ${args.worktreePath}:`, err);
    }
  }

  const claudeJsonCopy = await prepareAuxClaudeState(args, backend, baseEnv, folded.patchEnv);
  let gitAdminDir: string | null = null;
  try {
    if (backend !== null) gitAdminDir = await prepareHelperGit(args);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      refused: { summaryCode: "membrane-launch", reason: `git store not ready: ${reason}` },
    };
  }
  return {
    gitAdminDir,
    adbGuard: backend === null ? [] : await hostAdbGuardPrefix(),
    backend,
    claudeJsonCopy,
    baseEnv,
    patchEnv: folded.patchEnv,
    extraArgs: folded.extraArgs,
    reviewer: reviewerMembraneKind(args.descriptor.kind),
  };
}

/** Prepare the shared store and the fresh worktree's admin dir for a helper whose membrane has a
 *  writable store. Reviewer kinds get the store read-only whole and need neither. */
async function prepareHelperGit(args: AuxSpawnArgs): Promise<string | null> {
  const admin = args.seams.worktreeAdmin;
  if (reviewerMembraneKind(args.descriptor.kind) || !admin) return null;
  await admin.prepareHelper(args.repoPath, args.worktreePath);
  const adminDir = await admin.adminDir(args.repoPath, args.worktreePath);
  // `<store>/worktrees/<id>`: names the store without another git call.
  await (args.seams.prepareGitStore ?? prepareGitStore)(dirname(dirname(adminDir)));
  return adminDir;
}

/** The wrapped aux spawn's `.claude.json` copy, for the SAME claudeDir/projects source
 *  resolveSpawnMembrane binds. Runs after the trust seed so the copy carries it. Best-effort: a
 *  failure degrades to the RO host bind, never fails the spawn. */
async function prepareAuxClaudeState(
  args: AuxSpawnArgs,
  backend: SandboxBackend,
  baseEnv: Record<string, string> | undefined,
  patchEnv: Record<string, string>,
): Promise<string | null> {
  if (backend === null || !args.seams.prepareClaudeState) return null;
  const env = resolveMembraneEnv(args.seams);
  const claudeDir = mergeAuxEnv(backend, baseEnv, patchEnv).CLAUDE_CONFIG_DIR ?? env.claudeDir;
  const projectsSource =
    claudeDir !== env.claudeDir
      ? (env.projectsDir ?? `${env.claudeDir}/projects`)
      : `${claudeDir}/projects`;
  try {
    return await args.seams.prepareClaudeState({
      home: env.home,
      claudeDir,
      projectsSource,
      cwd: args.worktreePath,
      ...auxStateKey(args.descriptor),
    });
  } catch (err) {
    console.warn(`[spawn] could not prepare membrane Claude state for ${args.worktreePath}:`, err);
    return null;
  }
}

/** Where an aux spawn's copy lives. Aux session ids are transient (a fresh critic/reviewer id
 *  per round, a randomUUID for standalone roles), so keying by them would leak a copy per spawn.
 *  Instead: the PARENT session's dir (removed at its archive) or one shared dir for parentless
 *  roles (swept at boot), with ONE file per kind, overwritten by rename each spawn — an earlier,
 *  still-running spawn keeps the inode it mounted. Sharing is safe because every copy is read
 *  AFTER the host trust seed for its own cwd, so a later copy carries every earlier cwd's trust. */
function auxStateKey(d: AuxSpawnArgs["descriptor"]): { sessionId: string; key: string } {
  return { sessionId: d.parentSessionId ?? AUX_STATE_DIR, key: d.kind };
}

/** Shared membrane-state dir for parentless aux roles — never a live session id. */
const AUX_STATE_DIR = "aux";

/** The spawn's effective env. Normally patchEnv LAST so a patched CLAUDE_CONFIG_DIR wins over
 *  apiKeyPassthroughEnv's mirror. EXCEPTION (#1213): api-key + NO backend — baseEnv is truthy ONLY
 *  then (the credential-less mirror) and there is NO sandbox to mask creds, so a pool
 *  CLAUDE_CONFIG_DIR (real .credentials.json on host) would reintroduce the "Use custom API key?"
 *  prompt / misbill the pool's OAuth subscription. There the mirror WINS; credential routing onto
 *  a pool account requires a sandbox backend (which masks creds in place).
 *
 *  Shared so the trust seed above and {@link assembleAuxSpawn} can never disagree about which
 *  config dir the spawn ends up using. */
function mergeAuxEnv(
  backend: SandboxBackend,
  baseEnv: Record<string, string> | undefined,
  patchEnv: Record<string, string>,
): Record<string, string> {
  return backend === null && baseEnv
    ? { ...patchEnv, ...baseEnv }
    : { ...(baseEnv ?? {}), ...patchEnv };
}

/** SYNC half: assemble the membrane around `argv` and merge the spawn env. Pure with respect to
 *  `patch`, so a caller can assemble the same spawn twice — once with a zero-length prompt to
 *  MEASURE the fixed argv overhead (#1944), once for real — and be certain both went through the
 *  identical code path. `argv` defaults to `args.argv`; the patch's extraArgs are appended here
 *  (matching foldSpawnPatch's order) so an argv override never silently drops them.
 *
 *  The patched env is bound THROUGH the membrane: patchEnv is merged LAST into both the bwrap
 *  --setenv (via resolveSpawnMembrane's extraEnv) AND the herdr.start env, so a plugin's
 *  CLAUDE_CONFIG_DIR is not wiped by --clearenv. The returned `spawnEnv` is `undefined` when empty
 *  (subscription + no patch) — NEVER an empty object — to preserve herdr.start's optional-env
 *  contract. */
export function assembleAuxSpawn(
  patch: AuxPatch,
  args: Omit<AuxSpawnArgs, "descriptor"> & { descriptor?: unknown },
  argv: string[] = args.argv,
): { wrapped: string[]; spawnEnv: Record<string, string> | undefined } {
  const finalArgv = patch.extraArgs.length ? [...argv, ...patch.extraArgs] : argv;

  const { wrapped } = resolveSpawnMembrane({
    argv: finalArgv,
    worktreePath: args.worktreePath,
    repoPath: args.repoPath,
    worktree: args.worktree,
    seams: args.seams,
    extraEnv: patch.patchEnv,
    claudeJsonCopy: patch.claudeJsonCopy,
    reviewer: patch.reviewer,
    gitAdminDir: patch.gitAdminDir,
    adbGuard: patch.adbGuard,
  });

  // Merge order lives in mergeAuxEnv — shared with resolveAuxPatch's trust seed.
  const merged = mergeAuxEnv(patch.backend, patch.baseEnv, patch.patchEnv);
  const spawnEnv = Object.keys(merged).length ? merged : undefined;
  return { wrapped, spawnEnv };
}

/** Shared reviewer-style spawn tail: {@link resolveAuxPatch} then {@link assembleAuxSpawn}. Kept
 *  as the one-shot entry point for callers that do not need to measure the argv first. */
export async function resolveAuxSpawn(
  args: AuxSpawnArgs,
): Promise<
  | { wrapped: string[]; spawnEnv: Record<string, string> | undefined }
  | { aborted: PluginSpawnAborted }
  | { refused: SpawnRefusal }
> {
  const patch = await resolveAuxPatch(args);
  if ("aborted" in patch || "refused" in patch) return patch;
  return assembleAuxSpawn(patch, args);
}
