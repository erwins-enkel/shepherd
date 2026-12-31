/**
 * Host-derived bubblewrap (`bwrap`) sandbox membrane for spawned task agents.
 *
 * Self-contained + dependency-injectable: it imports NO store/service/server (no
 * cycles) and every host touch (process spawn, fs existence) is an
 * injectable dep so tests never spawn bwrap or depend on the runner's host.
 *
 * Three profiles gate how a spawned `claude` is wrapped:
 *   - trusted    — NO sandbox, runs unconfined (passthrough). auto allowed.
 *   - standard   — wrapped in the bwrap membrane; auto refused (interactive only). The built-in
 *                  default where a backend works (#2100, see effectiveDefaultProfile).
 *   - autonomous — wrapped in the membrane; auto allowed iff a backend is present.
 *
 * The membrane is a frozen, host-derived flag list validated against real
 * claude 2.1.173 on the reference host (see buildMembraneFlags). It uses
 * `*-bind-try` for every host-variable path so an absent source is skipped
 * rather than hard-failing the spawn.
 */
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { AGENT_SHELL_MARKERS } from "./agent-shell-env";
import {
  androidEnvFlags,
  androidMountFlags,
  androidPathEntries,
  type AndroidMembraneInputs,
} from "./android-sdk";
import { claudeConfigPath, dashify } from "./claude-trust";
import { basename, dirname, join, resolve } from "node:path";
import { execFileSync } from "./instrument";
import { CODEX_ROLE_SCHEMA_DIR } from "./codex-role-output-schema";
import { resolveNodeBin } from "./node-bin";
import { gitPointerPath } from "./safe-git";
import {
  PACKED_REFS_DIR,
  PACKED_REFS_LINK,
  STORE_OPTIONAL_DIRS,
  STORE_WRITABLE_DIRS,
  verifyGitStore,
} from "./git-store-prep";
import type { EgressBackend } from "./egress";
import { agentGhModeConfigured } from "./agent-gh-env";
import { secretEnvLauncher } from "./agent-secrets";
import { credentialMirrorPath } from "./credential-mirror-path";

/** realpath that falls back to the input on any error (broken/missing path). */
export function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

// ── profiles ────────────────────────────────────────────────────────────────

export type SandboxProfile = "trusted" | "standard" | "autonomous";

export const SANDBOX_PROFILES: readonly SandboxProfile[] = [
  "trusted",
  "standard",
  "autonomous",
] as const;

/** Weakest first: a spawn may move right of its repo's profile, never left. */
export const PROFILE_RANK: Record<SandboxProfile, number> = {
  trusted: 0,
  standard: 1,
  autonomous: 2,
};

export function isSandboxProfile(v: unknown): v is SandboxProfile {
  return typeof v === "string" && (SANDBOX_PROFILES as readonly string[]).includes(v);
}

/** A repo's stored setting: a profile, or `"inherit"` = follow the global default (#2100). */
export type RepoSandboxSetting = SandboxProfile | "inherit";

export function isRepoSandboxSetting(v: unknown): v is RepoSandboxSetting {
  return v === "inherit" || isSandboxProfile(v);
}

/**
 * The global default profile (#2100): the operator's explicit SHEPHERD_SANDBOX_DEFAULT_PROFILE
 * wins; unset, it is `standard` where the bwrap backend works and `trusted` only where bwrap is
 * not installed at all (macOS, no package) — so a host that can't sandbox doesn't flag every
 * session degraded. An installed bwrap whose self-test fails stays `standard`: those sessions run
 * degraded (flagged, auto held) rather than silently unconfined. `detect` only runs when there is
 * no explicit choice, and before `selfTestFailed`, which reads the verdict it leaves behind.
 */
export function effectiveDefaultProfile(
  explicit: SandboxProfile | null,
  detect: () => SandboxBackend,
  selfTestFailed: () => boolean = backendSelfTestFailed,
): SandboxProfile {
  if (explicit) return explicit;
  return detect() !== null || selfTestFailed() ? "standard" : "trusted";
}

/** Per-spawn override ?? repo setting ?? global default. Invalid/blank/"inherit" => fall through.
 *  A function default is only called on fall-through, so an explicit profile never pays the
 *  backend self-test the built-in default needs (#2100). */
export function resolveProfile(
  override: string | null | undefined,
  repoSetting: string | null | undefined,
  defaultProfile: SandboxProfile | (() => SandboxProfile),
): SandboxProfile {
  const ov = typeof override === "string" ? override.trim() : "";
  if (isSandboxProfile(ov)) return ov;
  const rs = typeof repoSetting === "string" ? repoSetting.trim() : "";
  if (isSandboxProfile(rs)) return rs;
  return typeof defaultProfile === "function" ? defaultProfile() : defaultProfile;
}

// ── backend ──────────────────────────────────────────────────────────────────

export type SandboxBackend = "bwrap" | null;

/** Injectable host probes shared by detection + flag construction. */
export interface PathProbeDeps {
  /** Run a command; default uses the repo-wrapped execFileSync. Returns its exit status. */
  run?: (cmd: string, args: string[]) => { status: number };
  /** Existence probe; default fs.existsSync. */
  exists?: (p: string) => boolean;
  /** Directory listing; default a safe readdirSync wrapper returning [] on error. */
  readdir?: (p: string) => string[];
  /** Symlink probe: the link's own text + its host realpath; null for a non-link or a dangling
   *  link. Default {@link defaultLstatLink}. */
  lstatLink?: (p: string) => SymlinkInfo | null;
  /** Host-side git-store prep for the membrane's carve-outs; default {@link hostGitStore}. */
  gitStore?: GitStoreDeps;
  /** Host env, read for the agent gh token mode ({@link agentGhModeConfigured}); default
   *  `process.env`. */
  env?: Record<string, string | undefined>;
  /** The synced OAuth credential mirror for `claudeDir` (credential-mirror.ts, #4260), or null
   *  when there is none. Default: {@link credentialMirrorPath} when it exists on the host. */
  credentialMirror?: (claudeDir: string) => string | null;
}

/** The mirror when CredentialMirror.ensure created one AND the host still has a credential; null →
 *  bind the host file. After a host logout the mirror keeps the old tokens (it never deletes), so a
 *  new spawn must not get them: like the absent host file, it gets no credential. */
function defaultCredentialMirror(claudeDir: string): string | null {
  const mirror = credentialMirrorPath(claudeDir);
  return existsSync(mirror) && existsSync(`${claudeDir}/.credentials.json`) ? mirror : null;
}

export interface GitStoreDeps {
  /** Isolated sessions: throws unless the store is in the layout `prepareGitStore` makes. */
  verifyStore(store: string): void;
  /** Non-isolated: ensure `<store>/commondir` exists and resolves to the store itself; throws
   *  otherwise. */
  pinCommondir(store: string): void;
  /** Non-isolated: ensure `<dir>/config.worktree` exists as a regular file (empty when created);
   *  throws otherwise. */
  ensureWorktreeConfig(dir: string): void;
}

/**
 * Host side of the git-store flags. {@link GitStoreDeps.verifyStore} only looks; the async prep ran
 * before the flags are built. The other two serve the non-isolated carve-outs: git follows a
 * `commondir` file in ANY git dir, the store's own included, so an absent one is written as `.`
 * (the store itself, a no-op for git) and a redirected one fails the spawn. It can't be an empty
 * mount-point stub — git reads an empty `commondir` as fatal. An absent `config.worktree` is created
 * empty. Both files are written on the host before the spawn, never stubbed by bwrap.
 */
const hostGitStore: GitStoreDeps = {
  verifyStore: verifyGitStore,
  pinCommondir(store) {
    const file = join(store, "commondir");
    try {
      writeFileSync(file, ".\n", { flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const target = gitPointerPath(store, readFileSync(file, "utf8"));
    if (realpathSync(target) !== realpathSync(store)) {
      throw new Error(`git store ${store}: commondir points outside the store`);
    }
  },
  // A `/dev/null` stub won't do: bwrap binds are nodev, so git can't open it and dies.
  ensureWorktreeConfig(dir) {
    const file = join(dir, "config.worktree");
    try {
      writeFileSync(file, "", { flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    if (!lstatSync(file).isFile()) throw new Error(`git dir ${dir}: config.worktree not a file`);
  },
};

export interface SymlinkInfo {
  /** The link's own text (readlink), relative or absolute. */
  linkText: string;
  /** Host realpath of the whole link chain. */
  real: string;
}

function defaultLstatLink(p: string): SymlinkInfo | null {
  try {
    if (!lstatSync(p).isSymbolicLink()) return null;
    return { linkText: readlinkSync(p), real: realpathSync(p) };
  } catch {
    return null; // missing, unreadable or dangling
  }
}

/** readdirSync that returns [] on any error (missing dir, perms). */
function safeReaddir(p: string): string[] {
  try {
    return readdirSync(p);
  } catch {
    return [];
  }
}

/** detectBackend additionally needs a probe environment to build a self-test membrane. */
export interface BackendProbeDeps extends PathProbeDeps {
  home?: string;
  claudeDir?: string;
  nodeBinReal?: string;
  /** Clock for re-probing a failed verdict; default `Date.now`. */
  now?: () => number;
}

/** Default `run`: spawn via the regression-guarded wrapper, mapping to {status}. */
export function defaultRun(cmd: string, args: string[]): { status: number } {
  try {
    execFileSync(cmd, args, { stdio: "ignore" });
    return { status: 0 };
  } catch (e) {
    const status = (e as { status?: number } | null)?.status;
    return { status: typeof status === "number" ? status : 1 };
  }
}

/** How long a FAILED self-test verdict (bwrap installed) is reused before the next call probes
 *  again. A working backend — or no bwrap at all — stays cached for the process. */
export const BACKEND_RETRY_MS = 60_000;

interface BackendVerdict {
  backend: SandboxBackend;
  /** `bwrap --version` ran: bwrap is installed, whatever the self-test said. */
  installed: boolean;
  at: number;
}

let _backendCache: BackendVerdict | undefined;

/** Clear the per-process backend cache (tests). */
export function resetBackendCache(): void {
  _backendCache = undefined;
}

/** The cached backend verdict without probing: `undefined` until something has run the self-test
 *  (a spawn, or the diagnostics tick a few seconds after boot). Never runs a command (#4586). */
export function cachedBackend(): SandboxBackend | undefined {
  return _backendCache?.backend;
}

/** bwrap is installed but its last self-test failed — sandboxing was expected, not available. */
export function backendSelfTestFailed(): boolean {
  return _backendCache?.installed === true && _backendCache.backend === null;
}

/**
 * Detect the sandbox backend with a real per-host SELF-TEST. The verdict is cached for the process,
 * except a failed self-test of an installed bwrap: that is reused for {@link BACKEND_RETRY_MS}, then
 * probed again, so a transient failure does not pin the host to "no backend".
 *
 * Not merely `bwrap --version`: kernel/user-namespace policy can let bwrap exist
 * yet refuse to actually create a sandbox (e.g. unprivileged userns disabled). So
 * the probe builds the real derived membrane around BOTH `node --version` AND a
 * `git` invocation and runs it; only an exit 0 proves a usable backend.
 *
 * Available ("bwrap") iff `bwrap --version` exits 0 AND the wrapped probe exits 0.
 *
 * DO NOT add `claude --version` (or codex) to this probe — issue #2111 exists because that is the
 * obvious-looking fix and it is the wrong one. This function's `null` means RUN UNCONFINED, so a
 * launcher fault folded in here would silently strip the sandbox from around untrusted plan text on
 * precisely the hosts that CAN sandbox. "Does the agent binary start inside the membrane" is a
 * separate, orthogonal question, answered by `probeMembraneLaunch` (membrane-launch.ts), whose
 * failure blocks the wrapped spawn and lights a DIAGNOSE row without touching confinement.
 */
export function detectBackend(deps: BackendProbeDeps = {}): SandboxBackend {
  const now = deps.now ?? Date.now;
  const cached = _backendCache;
  if (cached && (!backendSelfTestFailed() || now() - cached.at < BACKEND_RETRY_MS)) {
    return cached.backend;
  }
  _backendCache = probeBackend(deps, now());
  return _backendCache.backend;
}

/** One uncached run of the two-step probe {@link detectBackend} describes. */
function probeBackend(deps: BackendProbeDeps, at: number): BackendVerdict {
  const run = deps.run ?? defaultRun;
  // 1. bwrap present at all?
  if (run("bwrap", ["--version"]).status !== 0) return { backend: null, installed: false, at };

  // 2. Self-test: build a real membrane around a trivial node+git probe and run it.
  // A fresh owner-only tmp dir stands in for worktree/repo, so the derived flags never depend on
  // what a shared path like `/tmp` happens to hold. Anything exit-0 through the membrane proves
  // the backend can actually create a sandbox.
  const home = deps.home ?? process.env.HOME ?? "/root";
  const claudeDir = deps.claudeDir ?? process.env.CLAUDE_CONFIG_DIR ?? `${home}/.claude`;
  const nodeBinReal = deps.nodeBinReal ?? safeRealpath(resolveNodeBin());
  let probeDir: string | null = null;
  try {
    probeDir = mkdtempSync(join(tmpdir(), "shepherd-backend-probe-"));
    const membrane: MembraneInputs = {
      worktreePath: probeDir,
      gitCommonDir: probeDir,
      isolated: false,
      repoPath: probeDir,
      claudeDir,
      home,
      nodeBinReal,
    };
    const flags = buildMembraneFlags(membrane, deps);
    // chain `node --version && git --version` inside the sandbox via /bin/sh -c.
    // The mkdir exercises the session-env carve-out specifically: if the --tmpfs for
    // session-env is missing/regressed, the mkdir hits EROFS and the probe exits non-zero,
    // degrading the backend to null and surfacing the regression loudly.
    const probe = run("bwrap", [
      ...flags,
      "--",
      "/bin/sh",
      "-c",
      `node --version && git --version && mkdir -p '${claudeDir}/session-env/.shepherd-probe'`,
    ]);
    return { backend: probe.status === 0 ? "bwrap" : null, installed: true, at };
  } catch {
    return { backend: null, installed: true, at }; // could not build the probe: no proven backend
  } finally {
    try {
      if (probeDir) rmSync(probeDir, { recursive: true, force: true });
    } catch {
      // best-effort: probe tmp dir cleanup must not mask the verdict
    }
  }
}

// ── membrane flag construction ────────────────────────────────────────────────

export interface MembraneInputs {
  worktreePath: string;
  /** ABSOLUTE shared object store (the worktree's `.git` is a file pointing here). */
  gitCommonDir: string;
  /** false => session runs in repoPath (bind repoPath rw) instead of worktree+common. */
  isolated: boolean;
  repoPath: string;
  /** Isolated, non-reviewer: the worktree's own admin dir under `<gitCommonDir>/worktrees/`, from
   *  `WorktreeAdmin` (worktree-admin.ts). Required once the store has worktrees. */
  gitAdminDir?: string | null;
  /** CLAUDE_CONFIG_DIR ?? ~/.claude (caller passes resolved). */
  claudeDir: string;
  home: string;
  /** realpath of resolveNodeBin() (caller passes resolved). */
  nodeBinReal: string;
  /** Real bun binary (config.bunBin, #3351): its dir is bound RO + put on PATH. null/absent = none. */
  bunBinReal?: string | null;
  term?: string;
  /** Non-secret host env vars to pass through under `--clearenv` (e.g. LANG/TZ);
   *  caller builds this via `collectPassthroughEnv`. HOME/PATH/TERM are always set
   *  separately and must NOT be included here. */
  extraEnv?: Record<string, string>;
  /** api-key mode: bind this helper script RO so claude can exec it. RESIDUAL:
   *  cat-able by an in-sandbox agent (host hygiene only, same class as audit R3/R4)
   *  — NOT in-membrane secrecy. */
  apiKeyHelperPath?: string | null;
  /** Absolute host paths that must ALSO exist inside the sandbox for a Shepherd-injected
   *  capability to work there (issue #2002): the PreToolUse tool-guard script, and the
   *  agent-skills directory passed via `--add-dir`. Bound RO at the same path, like
   *  `apiKeyHelperPath`. Load-bearing, not cosmetic: the decision to DROP the matching standing
   *  prompt notices is taken on the host, so a capability that silently does not exist inside the
   *  membrane leaves that session with neither the notice nor the mechanism. Absent/empty → no
   *  flags, keeping the output byte-identical to a pre-#2002 spawn. */
  agentSupportPaths?: string[];
  /** This session's Browser Attach config file (ADR 0001), bound RO at the same path. It lives
   *  under `~/.shepherd/browser-attach/`, which nothing else binds, so each membrane sees only
   *  its own session's token file. Absent → no flag (autonomous / Shared Browser off). */
  browserConfigFile?: string | null;
  /** This session's scratchpad, bound RW at its host path (`sandboxScratchpadBind` in
   *  tmp-sweep.ts). Absent → no flags (trusted / codex / aux roles / disk redirect off): claude's
   *  tmp root is then the membrane's ephemeral `/tmp`. */
  scratchpadBind?: ScratchpadBind | null;
  /** api-key mode: present <claudeDir>/.credentials.json as GENUINELY ABSENT
   *  inside the sandbox (not an empty /dev/null overlay) by skipping the rw
   *  credentials bind — matching the credential-less CLAUDE_CONFIG_DIR mirror
   *  (auth-config-dir.ts). So no "Use custom API key?"/re-auth prompt fires. */
  maskCredentials?: boolean;
  /** Host dir to bind AS `<claudeDir>/projects` inside the sandbox. Default
   *  `<claudeDir>/projects` (source == dest — byte-identical). A plugin-redirected aux
   *  spawn (#1213) sets this to the ACTIVE projects dir so the reviewer transcript lands
   *  where Shepherd's usage/activity readback looks (config.claudeProjectsDir via
   *  jsonlPathFor) even though auth comes from the (pool) claudeDir. */
  projectsBindSource?: string;
  /** Host path of this spawn's private copy of the `.claude.json` Claude reads (see
   *  membrane-state.ts), bound RW in its place. Absent → the host file is bound READ-ONLY. */
  claudeJsonCopy?: string | null;
  /** Codex CLI support — set only for a `codex` inner argv (see membraneForArgv).
   *  Absent (claude spawns): flags stay byte-identical to the historical output. */
  codex?: CodexMembraneInputs;
  /** The `claude` launcher found on Shepherd's PATH — set only for a `claude` inner argv whose
   *  launcher is NOT in a default sandbox PATH dir (see membraneForArgv). Absent → byte-identical. */
  claude?: ClaudeMembraneInputs;
  /** Reviewer-style aux spawn (critic, plan gate, maintain — audit N10): no `~/.gitconfig`,
   *  `~/.config/git/config` or `~/.config/gh` bind (the server, not the role, talks to the
   *  forge) and the git common dir READ-ONLY. Absent → task-session flags, byte-identical. */
  reviewer?: boolean;
  /** This session's 0600 ingress spawn files (`--settings`, `--mcp-config`, key — see
   *  assistant-ingress.ts), bound RO at the same path. Not `-try`: the spawn just wrote them. */
  ingressFiles?: string[];
  /** This session's 0700 per-repo agent secret dir (agent-secrets.ts, #4122), bound RO at the same
   *  path and read by the secret launcher placed right after `--` ({@link membraneInnerArgv}).
   *  Not `-try`: the spawn just wrote it. Absent → no flags, byte-identical. */
  secretEnvDir?: string;
  /** This spawn's derived tools-only mise config (membrane-state.ts), bound RO at
   *  {@link MEMBRANE_MISE_CONFIG} and named by `MISE_SYSTEM_CONFIG_FILE`. The host
   *  `~/.config/mise` is never bound. Absent → no flags, byte-identical. */
  miseConfigFile?: string | null;
  /** This spawn's 0600 gh `hosts.yml` carrying a keyring-stored or agent token
   *  (membrane-state.ts), bound RO at `~/.config/gh/hosts.yml`. Task sessions only. Absent → no
   *  flags. Once an agent gh token mode is configured the host `~/.config/gh` dir is never bound,
   *  only its `config.yml` (see forgeIdentityFlags). */
  ghHostsFile?: string | null;
  /** Realpath of the host's real `gh` binary (membrane-state.ts `resolveMembraneGhBin`), bound RO
   *  at `<MEMBRANE_TOOL_BIN>/gh` and first on PATH — ahead of a `~/.local/bin/gh` launcher that
   *  runs `mise use -g` and dies on EROFS (#3975). Task sessions only. Absent → no flags. */
  ghBin?: string | null;
  /** The `git` wrapper ({@link GIT_CONFIG_SHIM}), bound RO at `<MEMBRANE_TOOL_BIN>/git`. Task
   *  sessions only. Absent → no flags. */
  gitShim?: string | null;
  /** This session's shared-repos dir (shared-repos.ts), bound RO as a directory at the same path so
   *  a repo shared later appears live; its gitconfig is included for git, and `gh` goes through
   *  {@link GH_SHARED_SHIM}. Task sessions in GitHub App mode only. Absent → no flags. */
  sharedReposDir?: string | null;
  /** The Entire git config and the token dir of this repo's host (`EntireGitAuth.sandboxPaths`),
   *  bound RO at the same paths; the operator's global git config includes the former. Task sessions
   *  of Entire repos only. Empty/absent → no flags. */
  entireGitPaths?: string[];
  /** The repo's Android SDK switch: SDK and JDK RO, `/dev/kvm`, this session's own emulator and
   *  Gradle dirs RW. Task sessions only. Absent → no flags. */
  android?: AndroidMembraneInputs | null;
  /** Launch-specific mount flags (egress overrides, preview log), emitted after every other mount.
   *  Never append mounts to the built flags instead: the root is read-only by then, so bwrap can't
   *  create a missing mountpoint. */
  extraMounts?: string[];
}

// ── codex CLI membrane support ────────────────────────────────────────────────

/**
 * Resolved host paths that let a wrapped `codex exec` role start and authenticate
 * inside the membrane. Without them every sandboxed codex spawn (plan-gate reviewer,
 * PR critic, standalone critic, doc-agent) died silently: the claude-only membrane
 * bound neither the codex launcher chain (execvp ENOENT on the dangling
 * `~/.bun/bin/codex` symlink) nor `~/.codex` (`--tmpfs $HOME` hides auth.json → 401).
 */
export interface CodexMembraneInputs {
  /** dirname of the `codex` launcher as found on Shepherd's PATH (often a symlink
   *  dir, e.g. `~/.bun/bin`) — bound RO and appended to the sandbox PATH; the launcher
   *  itself is linked into MEMBRANE_TOOL_BIN (#4021). */
  binDir: string;
  /** RO bind covering the launcher's REAL file and its runtime siblings: the nearest
   *  `node_modules` ancestor of the realpath'd launcher (the platform package holding
   *  the native binary is a SIBLING package, so the package dir alone is not enough),
   *  or the realpath's dirname when no node_modules ancestor exists (standalone bin). */
  pkgRoot: string;
  /** CODEX_HOME (auth.json, config.toml, sessions/, sqlite state) — bound RW: token
   *  refresh, rollout writes and sqlite WAL all need a writable directory. Tool-level
   *  writes stay confined by codex's own `--sandbox workspace-write`. */
  codexHome: string;
  /** Shepherd's `--output-schema` dir (CODEX_ROLE_SCHEMA_DIR) — bound RO. It sits in the Shepherd
   *  checkout under the tmpfs'd `$HOME`; unbound, every schema-constrained role (critic, plan
   *  review, …) died at startup with "Failed to read output schema file" (#2595). */
  schemaDir: string;
}

/** Injectable host probes for codex membrane resolution (tests never touch the host). */
export interface CodexProbeDeps {
  /** PATH lookup; default Bun.which. */
  which?: (cmd: string) => string | null;
  /** realpath; default safeRealpath. */
  realpath?: (p: string) => string;
  /** Host env (CODEX_HOME override, PATH for the claude scan); default process.env. */
  env?: Record<string, string | undefined>;
  /** Every executable `cmd` on PATH, in PATH order; default scans `env.PATH`. */
  whichAll?: (cmd: string) => string[];
}

/** Nearest ancestor directory named `node_modules`, or null when none. */
function nodeModulesAncestor(p: string): string | null {
  for (let dir = dirname(p); ; dir = dirname(dir)) {
    if (basename(dir) === "node_modules") return dir;
    if (dirname(dir) === dir) return null;
  }
}

/**
 * Resolve the codex membrane inputs for `home`, or null (with a warn — never a
 * silent drop) when `codex` is not on Shepherd's own PATH. On null the spawn fails
 * exactly as before, but traceably.
 */
export function resolveCodexMembrane(
  home: string,
  deps: CodexProbeDeps = {},
): CodexMembraneInputs | null {
  const which = deps.which ?? ((cmd: string) => Bun.which(cmd));
  const bin = which("codex");
  if (!bin) {
    console.warn(
      "[sandbox] codex spawn requested but `codex` is not on PATH — membrane gets no codex binds",
    );
    return null;
  }
  const real = (deps.realpath ?? safeRealpath)(bin);
  const env = deps.env ?? process.env;
  const codexHome = env.CODEX_HOME || `${home}/.codex`;
  return {
    binDir: dirname(bin),
    pkgRoot: nodeModulesAncestor(real) ?? dirname(real),
    codexHome,
    schemaDir: CODEX_ROLE_SCHEMA_DIR,
  };
}

// ── claude launcher membrane support ──────────────────────────────────────────

/**
 * Where the `claude` launcher lives when the default sandbox PATH (`~/.local/bin`, node dir, bun
 * dir, `/usr/bin`, `/bin`) does not reach it. mise 2026.11 moved its launchers to
 * `~/.local/share/mise/command-wrappers/bin/` (links to the mise binary); on a host where claude
 * resolves only from there every wrapped role died with `bwrap: execvp claude: ENOENT`.
 */
export interface ClaudeMembraneInputs {
  /** dirname of the chosen launcher on Shepherd's PATH — bound RO and appended to the sandbox PATH;
   *  the launcher itself is linked into MEMBRANE_TOOL_BIN (#4021). */
  binDir: string;
  /** RO bind covering the launcher's real file and its runtime: nearest `node_modules` ancestor
   *  of the realpath (npm install), else the realpath's dir. `binDir` for a mise link. */
  pkgRoot: string;
}

/** Every executable `cmd` in `path` (colon-separated), in order. */
export function scanPath(cmd: string, path: string | undefined): string[] {
  const hits: string[] = [];
  for (const dir of (path ?? "").split(":")) {
    if (!dir.startsWith("/")) continue; // relative entries would make a relative bind
    const p = join(dir, cmd);
    try {
      accessSync(p, fsConstants.X_OK);
      hits.push(p);
    } catch {
      // best-effort: not here — keep walking PATH
    }
  }
  return hits;
}

/**
 * Resolve the `claude` launcher for the membrane, or null when the default sandbox PATH already
 * reaches it (flags stay byte-identical) or it is not on Shepherd's PATH at all.
 *
 * Prefers the first candidate that is NOT a mise link (realpath basename `mise`): a mise
 * command-wrapper rewrites its own `command-wrappers/bin` when the link set differs from the
 * toolset, which hits EROFS under the RO mise bind. Only mise links → the first one (works while
 * the set matches; the membrane-launch probe reports the EROFS otherwise). Candidates in a
 * {@link managerScratch} dir are skipped: that dir is an empty tmpfs inside the membrane. A
 * candidate whose bind would cover `$HOME` (or `/`) is dropped: it would re-expose the home the
 * membrane tmpfs's away.
 */
export function resolveClaudeMembrane(
  home: string,
  deps: CodexProbeDeps = {},
): ClaudeMembraneInputs | null {
  const env = deps.env ?? process.env;
  const whichAll = deps.whichAll ?? ((cmd: string) => scanPath(cmd, env.PATH));
  const realpath = deps.realpath ?? safeRealpath;
  const scratchDirs = Object.entries(managerScratch(home)).flatMap(([root, subs]) =>
    subs.map((sub) => `${root}/${sub}`),
  );
  const coversHome = (dir: string) => dir === "/" || home === dir || home.startsWith(`${dir}/`);
  const candidates = whichAll("claude")
    .filter((p) => !scratchDirs.includes(dirname(p)))
    .map((p) => ({ p, real: realpath(p) }))
    .filter((c) => !coversHome(dirname(c.p)) && !coversHome(pkgRootOf(c.p, c.real)));
  const pick = candidates.find((c) => basename(c.real) !== "mise") ?? candidates[0];
  if (!pick) {
    console.warn("[sandbox] `claude` is not on PATH — membrane gets no claude launcher dir");
    return null;
  }
  const binDir = dirname(pick.p);
  if ([`${home}/.local/bin`, "/usr/bin", "/bin"].includes(binDir)) return null;
  return { binDir, pkgRoot: pkgRootOf(pick.p, pick.real) };
}

/** {@link ClaudeMembraneInputs.pkgRoot} for a launcher `p` with realpath `real`. */
function pkgRootOf(p: string, real: string): string {
  if (basename(real) === "mise") return dirname(p); // the mise binary's own dir is never bound
  return nodeModulesAncestor(real) ?? dirname(real);
}

/**
 * The membrane for an inner argv: a `codex` or `claude` spawn gets the resolved launcher
 * inputs folded in (unless the caller already did); anything else passes through untouched.
 * SINGLE source for the detection so wrapArgv and the launch probe (membrane-launch.ts, which
 * calls buildMembraneFlags directly) can never drift.
 */
export function membraneForArgv(
  innerArgv: string[],
  membrane: MembraneInputs,
  deps: CodexProbeDeps = {},
): MembraneInputs {
  if (innerArgv[0] === "claude" && !membrane.claude) {
    const claude = resolveClaudeMembrane(membrane.home, deps);
    return claude ? { ...membrane, claude } : membrane;
  }
  if (innerArgv[0] !== "codex" || membrane.codex) return membrane;
  const codex = resolveCodexMembrane(membrane.home, deps);
  return codex ? { ...membrane, codex } : membrane;
}

/**
 * Env vars allowed through the `--clearenv` membrane: locale/display only, never
 * credentials. The membrane clears ALL inherited env (so GH_TOKEN, SHEPHERD_TOKEN,
 * ANTHROPIC_*, AWS_*, etc. cannot leak into a hijacked agent) and re-sets only
 * HOME/PATH/TERM/TMPDIR plus whichever of these are present on the host.
 */
const SANDBOX_ENV_PASSTHROUGH = [
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "TZ",
  "COLORTERM",
] as const;

/** Pick the non-secret passthrough vars that are actually set in `env`. */
export function collectPassthroughEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of SANDBOX_ENV_PASSTHROUGH) {
    const v = env[k];
    if (typeof v === "string" && v.length > 0) out[k] = v;
  }
  // claude emits UTF-8; guarantee a sane locale even when the host sets none.
  if (out.LANG === undefined && out.LC_ALL === undefined) out.LANG = "C.UTF-8";
  return out;
}

// Known version-manager / package-manager roots whose presence (as a prefix of
// nodeBinReal, or merely existing) means we must bind that whole tree RO so the
// node binary's libs/launchers resolve inside the sandbox.
function managerRoots(home: string): string[] {
  return [
    "/home/linuxbrew/.linuxbrew",
    `${home}/.local/share/mise`,
    `${home}/.nvm`,
    `${home}/.local/share/fnm`,
  ];
}

/**
 * Sub-paths of a manager root that the manager REWRITES on every invocation, and which therefore
 * get a throwaway tmpfs over the read-only bind above. `mise` rebuilds `shims/` on every launch;
 * under the RO bind that hits EROFS and the agent process never starts (no verdict, #2110). Never
 * list an install dir (`installs/`) here. See docs/adr/0005-sandboxed-roles-never-install-toolchains.md.
 */
function managerScratch(home: string): Record<string, string[]> {
  return { [`${home}/.local/share/mise`]: ["shims"] };
}

/** The membrane's private `/tmp` (a `--tmpfs`). Also claude's tmp root inside when no
 *  {@link ScratchpadBind} moves it. */
export const MEMBRANE_TMP = "/tmp";

/** How a sandboxed claude session gets its scratchpad at the SAME path the host has it, so a path
 *  the agent reports works for the operator as is. */
export interface ScratchpadBind {
  /** The host scratchpad dir. */
  host: string;
  /** Where claude derives it inside: under {@link tmpDir}, equal to `host` in production. */
  dest: string;
  /** Claude's tmp base inside (`CLAUDE_CODE_TMPDIR`): the host's agent tmp path, backed by a
   *  private tmpfs, so everything but the scratchpad stays ephemeral. */
  tmpDir: string;
  /** The `/tmp/claude-$uid/…` path earlier membranes used; a symlink keeps it working for resumed
   *  sessions, whose context still names it. */
  legacyDest: string;
}

/** The private tmpfs at {@link ScratchpadBind.tmpDir}. Must precede every other bind: an operator
 *  may point the agent tmp dir at `/tmp`, where later flags mount the tool bin. */
function scratchpadTmpfsFlags(bind: ScratchpadBind | null | undefined): string[] {
  return bind ? ["--perms", "0700", "--tmpfs", bind.tmpDir] : [];
}

/** Points claude's tmp root at the bind's `tmpDir`. Must follow `--clearenv`. */
function scratchpadEnvFlags(bind: ScratchpadBind | null | undefined): string[] {
  return bind ? ["--setenv", "CLAUDE_CODE_TMPDIR", bind.tmpDir] : [];
}

/**
 * RW bind of the session scratchpad into its tmpfs plus the legacy symlink; empty when absent.
 * Must follow {@link scratchpadTmpfsFlags}. Each ancestor below `tmpDir` is created 0700 first —
 * claude's own tree is 0700, and bwrap would otherwise mkdir the mountpoint's parents 0755.
 */
function scratchpadBindFlags(bind: ScratchpadBind | null | undefined): string[] {
  if (!bind) return [];
  const dirs: string[] = [];
  for (let d = dirname(bind.dest); d !== bind.tmpDir && d !== "/"; d = dirname(d)) dirs.unshift(d);
  return [
    ...dirs.flatMap((d) => ["--perms", "0700", "--dir", d]),
    ...["--bind", bind.host, bind.dest],
    ...(bind.legacyDest === bind.dest ? [] : ["--symlink", bind.dest, bind.legacyDest]),
  ];
}

/**
 * Where the derived mise config sits inside the membrane. `--tmpfs $HOME` hides the host's global
 * config, so a mise-launched `claude` (`mise x claude`) sees a toolset of just `claude` and strips
 * every other `installs/*` dir — the membrane's own node and bun included — from PATH. A system
 * config (`MISE_SYSTEM_CONFIG_FILE`) restores the toolset without touching `~/.config/mise`, which
 * `mise use -g` keeps writing into the throwaway home. Under `/tmp` because bwrap can create the
 * mountpoint on that tmpfs.
 */
export const MEMBRANE_MISE_CONFIG = "/tmp/.shepherd-mise/config.toml";

/** `git` wrapper for task sessions: a `git config <key> <value>` the repo config already holds
 *  succeeds without a write, so husky installs its hooks although the config is RO
 *  ({@link isolatedStoreFlags}). Everything else goes to the real git. */
export const GIT_CONFIG_SHIM = resolve(import.meta.dir, "..", "scripts", "git-config-shim.sh");

/** `gh` wrapper for sessions with a shared-repos dir: runs the real gh (bound beside it as
 *  `.gh-real`) with the read-only token of the shared repo a call names. */
export const GH_SHARED_SHIM = resolve(import.meta.dir, "..", "scripts", "gh-shared-shim.sh");

/** Membrane-only dir holding the resolved tools (`gh` bind, `git` wrapper, `claude`/`codex` launcher
 *  links), first on PATH. Under `/tmp` for the same mountpoint reason as {@link MEMBRANE_MISE_CONFIG}. */
export const MEMBRANE_TOOL_BIN = "/tmp/.shepherd-bin";

/** RO binds of the resolved real `gh` and the `git` wrapper into {@link MEMBRANE_TOOL_BIN}; each
 *  empty when absent. Must follow `--tmpfs /tmp`. */
function toolBinFlags(
  inputs: Pick<MembraneInputs, "ghBin" | "gitShim" | "sharedReposDir">,
): string[] {
  const bind = (src: string | null | undefined, name: string) =>
    typeof src === "string" && src.length > 0
      ? ["--ro-bind-try", src, `${MEMBRANE_TOOL_BIN}/${name}`]
      : [];
  const gh =
    inputs.ghBin && inputs.sharedReposDir
      ? [...bind(inputs.ghBin, ".gh-real"), ...bind(GH_SHARED_SHIM, "gh")]
      : bind(inputs.ghBin, "gh");
  return [...gh, ...bind(inputs.gitShim, "git")];
}

/** Symlinks of the resolved `codex`/`claude` launchers into {@link MEMBRANE_TOOL_BIN}, so they win
 *  over a `~/.local/bin` launcher that runs `mise use -g` and dies on EROFS (#4021). A symlink, not
 *  a bind: realpath still reaches the real launcher (npm script requires, mise argv[0]); the target
 *  dir is bound RO at the same path. Empty when neither is present. Must follow `--tmpfs /tmp`. */
function launcherLinkFlags(launchers: {
  codex?: CodexMembraneInputs;
  claude?: ClaudeMembraneInputs;
}): string[] {
  const f: string[] = [];
  if (launchers.codex)
    f.push("--symlink", `${launchers.codex.binDir}/codex`, `${MEMBRANE_TOOL_BIN}/codex`);
  if (launchers.claude)
    f.push("--symlink", `${launchers.claude.binDir}/claude`, `${MEMBRANE_TOOL_BIN}/claude`);
  return f;
}

/** True when a host bind replaces the membrane's `/tmp` tmpfs at or above {@link MEMBRANE_TOOL_BIN}
 *  (e.g. a `repoPath` of `/tmp`): the tool bin would then be the host's world-writable `/tmp`, where
 *  any local user could plant a `claude` that runs first on PATH. Such a membrane gets no tool bin. */
function toolBinHostBacked(inputs: MembraneInputs): boolean {
  const covers = (p: string | null | undefined) =>
    typeof p === "string" &&
    (p === "/" || p === MEMBRANE_TOOL_BIN || MEMBRANE_TOOL_BIN.startsWith(`${p}/`));
  return [
    inputs.repoPath,
    inputs.worktreePath,
    inputs.gitCommonDir,
    inputs.scratchpadBind?.dest,
    inputs.browserConfigFile,
    inputs.apiKeyHelperPath,
    ...(inputs.agentSupportPaths ?? []),
    ...(inputs.ingressFiles ?? []),
    inputs.secretEnvDir,
    inputs.sharedReposDir,
    ...(inputs.entireGitPaths ?? []),
  ].some(covers);
}

/** The {@link MEMBRANE_TOOL_BIN} flags (`gh` + `git` wrapper binds, launcher links); empty when the
 *  tool bin would be host-backed ({@link toolBinHostBacked}). Non-empty ⇔ the tool bin goes first on PATH. */
function toolBinMountFlags(inputs: MembraneInputs): string[] {
  if (toolBinHostBacked(inputs)) return [];
  return [...toolBinFlags(inputs), ...launcherLinkFlags(inputs)];
}

/** RO bind of the session's agent secret dir (#4122) at the same path; empty when absent. */
function secretEnvDirFlags(dir: string | undefined): string[] {
  return dir ? ["--ro-bind", dir, dir] : [];
}

/** RO bind of the session's shared-repos dir at the same path; empty when absent. */
function sharedReposFlags(dir: string | null | undefined): string[] {
  return dir ? ["--ro-bind", dir, dir] : [];
}

/** RO binds of the Entire git credentials at the same paths. A reviewer-style role never pushes or
 *  fetches, so it gets none. */
function entireGitFlags(i: Pick<MembraneInputs, "entireGitPaths" | "reviewer">): string[] {
  return i.reviewer ? [] : (i.entireGitPaths ?? []).flatMap((p) => ["--ro-bind", p, p]);
}

/** What makes git and the gh wrapper use the bound shared-repos dir. Git's include is at command
 *  scope: at any lower one the host's `helper =` reset would drop the per-repo helpers. */
function sharedReposEnvFlags(dir: string | null | undefined): string[] {
  if (!dir) return [];
  return [
    ...["--setenv", "SHEPHERD_SHARED_REPOS_DIR", dir],
    ...["--setenv", "GIT_CONFIG_COUNT", "1"],
    ...["--setenv", "GIT_CONFIG_KEY_0", "include.path"],
    ...["--setenv", "GIT_CONFIG_VALUE_0", `${dir}/gitconfig`],
  ];
}

/** RO bind of the derived mise config; empty when absent. Must follow `--tmpfs /tmp`. */
function miseConfigFlags(file: string | null | undefined): string[] {
  return typeof file === "string" && file.length > 0
    ? ["--ro-bind", file, MEMBRANE_MISE_CONFIG]
    : [];
}

/**
 * Compute the RO toolchain binds for the node binary. Always binds the binary's
 * own directory; additionally binds any known manager root that is a PREFIX of
 * nodeBinReal OR exists on the host. De-dupes so the same path isn't bound twice
 * and a child of an already-bound root is skipped.
 *
 * Each bound root is immediately followed by a `--tmpfs` per {@link managerScratch} entry. Order is
 * load-bearing: bwrap applies operations in sequence, so the tmpfs must come AFTER the `--ro-bind`
 * it punches through, never before.
 */
function nodeToolchainFlags(inputs: MembraneInputs, exists: (p: string) => boolean): string[] {
  const binDir = dirname(inputs.nodeBinReal);
  const scratch = managerScratch(inputs.home);
  const added: string[] = [];
  const flags: string[] = [];
  const isUnder = (p: string, root: string) => p === root || p.startsWith(root + "/");
  const add = (p: string) => {
    if (added.some((a) => a === p || isUnder(p, a))) return; // already bound or under a bound root
    added.push(p);
    flags.push("--ro-bind-try", p, p);
    for (const sub of scratch[p] ?? []) flags.push("--tmpfs", `${p}/${sub}`);
  };

  // Manager roots first so a binDir under one of them is de-duped away.
  for (const root of managerRoots(inputs.home)) {
    if (isUnder(inputs.nodeBinReal, root) || exists(root)) add(root);
  }
  add(binDir);
  if (inputs.bunBinReal) add(dirname(inputs.bunBinReal));
  if (inputs.claude) {
    add(inputs.claude.binDir);
    add(inputs.claude.pkgRoot);
  }
  return flags;
}

/**
 * This session's Browser Attach config file, bound RO at the same path — this session's only, and
 * after `--tmpfs $HOME` so it is not masked. Not `-try`: the spawn just wrote it, and a missing
 * token file must fail loudly rather than silently. Empty when absent.
 */
function browserConfigFlags(file: string | null | undefined): string[] {
  return typeof file === "string" && file.length > 0 ? ["--ro-bind", file, file] : [];
}

/**
 * The tool-guard hook script + the agent-skills dir (issue #2002), bound RO at the same path so the
 * `--settings` hook command and the `--add-dir` flag resolve inside the sandbox. `-try` so a missing
 * path degrades to "capability absent" rather than crashing bwrap. Empty when the features are off,
 * keeping the flags byte-identical to a pre-#2002 spawn.
 */
function agentSupportFlags(paths: string[] | undefined): string[] {
  const f: string[] = [];
  for (const p of paths ?? []) {
    if (typeof p === "string" && p.length > 0) f.push("--ro-bind-try", p, p);
  }
  return f;
}

const BIND_FLAGS = new Set(["--ro-bind", "--ro-bind-try", "--bind", "--bind-try"]);

/** Dests of every bind already in `flags` — mounts a later bind must not nest under. */
function boundDests(flags: string[]): string[] {
  const out: string[] = [];
  flags.forEach((x, i) => {
    const dest = flags[i + 2];
    if (BIND_FLAGS.has(x) && dest !== undefined) out.push(dest);
  });
  return out;
}

const atOrUnder = (p: string, root: string) =>
  p === root || p.startsWith(root === "/" ? "/" : `${root}/`);

/** Whether a symlinked skill's in-sandbox target may get its own RO bind: not at/under an earlier
 *  mount (already visible, or bwrap would need a mount point inside a RO mount — fatal — or on the
 *  host through a RW one) nor above one (it would shadow it), not a tmpfs/kernel surface, not an ancestor of the paths the membrane
 *  is built around (binding `$HOME` or `/` would expose everything). */
function skillLinkDestAllowed(dest: string, inputs: MembraneInputs, mounted: string[]): boolean {
  if (mounted.some((m) => atOrUnder(dest, m) || atOrUnder(m, dest))) return false;
  if (["/tmp", "/proc", "/dev"].some((r) => atOrUnder(dest, r))) return false;
  const anchors = [
    inputs.home,
    inputs.claudeDir,
    inputs.worktreePath,
    inputs.repoPath,
    inputs.gitCommonDir,
  ];
  return !anchors.some((a) => atOrUnder(a, dest)) && !atOrUnder(dest, inputs.claudeDir);
}

/**
 * RO binds for symlinked entries of the skill/command `roots` (operator skills are commonly links
 * into `~/.agents/skills` or another checkout, which `--tmpfs $HOME` hides → the skill dangles).
 * Each target is bound at the path the link resolves to INSIDE the sandbox (lexically, from the
 * root's in-sandbox path), sourced from the host realpath so a multi-hop chain still lands.
 * Deduped + sorted so the flags stay deterministic.
 */
interface SkillProbe {
  readdir: (p: string) => string[];
  exists: (p: string) => boolean;
  lstatLink: (p: string) => SymlinkInfo | null;
}

/** Only content shaped like a skill (dir with `SKILL.md`) or command (`.md` file; under a
 *  `commands/` root also a namespace dir holding `.md` files) is bound — a link pointing at e.g.
 *  `~/.ssh` exposes nothing. */
function looksLikeSkillOrCommand(real: string, commandsRoot: boolean, probe: SkillProbe): boolean {
  if (real.endsWith(".md") || probe.exists(join(real, "SKILL.md"))) return true;
  return commandsRoot && probe.readdir(real).some((e) => e.endsWith(".md"));
}

function skillLinkFlags(
  roots: string[],
  inputs: MembraneInputs,
  mounted: string[],
  probe: SkillProbe,
): string[] {
  const binds = new Map<string, string>(); // dest → src
  for (const root of roots) {
    for (const entry of probe.readdir(root)) {
      const link = probe.lstatLink(join(root, entry));
      if (!link || !looksLikeSkillOrCommand(link.real, root.endsWith("/commands"), probe)) continue;
      const dest = resolve(root, link.linkText);
      if (skillLinkDestAllowed(dest, inputs, mounted) && !binds.has(dest))
        binds.set(dest, link.real);
    }
  }
  return [...binds]
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([dest, src]) => ["--ro-bind-try", src, dest]);
}

/** Skill roots for this spawn + the codex user-skill root bind (codex spawns only: Codex reads
 *  personal skills from `~/.agents/skills`, which `--tmpfs $HOME` hides). The root bind is
 *  emitted first so links INTO it count as already mounted. */
function userSkillFlags(
  inputs: MembraneInputs,
  emitted: string[],
  probe: Omit<SkillProbe, "lstatLink"> & { lstatLink?: SkillProbe["lstatLink"] },
): string[] {
  const p: SkillProbe = { ...probe, lstatLink: probe.lstatLink ?? defaultLstatLink };
  const roots = [`${inputs.claudeDir}/skills`, `${inputs.claudeDir}/commands`];
  const f: string[] = [];
  if (inputs.codex) {
    const agentSkills = `${inputs.home}/.agents/skills`;
    f.push("--ro-bind-try", agentSkills, agentSkills);
    roots.push(agentSkills);
  }
  return [...f, ...skillLinkFlags(roots, inputs, boundDests([...emitted, ...f]), p)];
}

/**
 * Codex CLI flags — empty for a non-codex spawn, keeping claude flags byte-identical.
 * Launcher chain RO: binDir (the PATH lookup target, often a symlink dir) plus the
 * realpath'd package tree (the native platform binary is a SIBLING package under the
 * same node_modules, so binding the launcher's package alone would not start).
 * CODEX_HOME RW: auth.json token refresh, sessions/ rollouts and sqlite WAL files
 * all need a writable directory; tool-level writes remain confined by codex's own
 * `--sandbox workspace-write`. The `--output-schema` dir RO: codex reads it at startup.
 */
function codexCliFlags(codex: CodexMembraneInputs | undefined): string[] {
  if (!codex) return [];
  const f = ["--ro-bind-try", codex.binDir, codex.binDir];
  if (codex.pkgRoot !== codex.binDir) f.push("--ro-bind-try", codex.pkgRoot, codex.pkgRoot);
  f.push("--bind-try", codex.codexHome, codex.codexHome);
  f.push("--ro-bind-try", codex.schemaDir, codex.schemaDir);
  return f;
}

/** The sandbox PATH. The bun dir (#3351) follows node's; a codex/claude spawn appends the
 *  launcher's bin dir so the agent resolves by name. Each is skipped when it already is an entry.
 *  `toolBin` (a mounted `gh` #3975, the `git` wrapper or a codex/claude launcher link #4021) puts
 *  {@link MEMBRANE_TOOL_BIN} first.
 *  `android` (the Android SDK switch) goes right before `/usr/bin`. */
function sandboxPath(
  home: string,
  nodeBinDir: string,
  bunBinDir: string | null,
  launchers: { codex?: CodexMembraneInputs; claude?: ClaudeMembraneInputs },
  toolBin: boolean,
  android: string[] = [],
): string {
  const { codex, claude } = launchers;
  const entries = toolBin ? [MEMBRANE_TOOL_BIN] : [];
  entries.push(`${home}/.local/bin`, nodeBinDir);
  if (bunBinDir && !entries.includes(bunBinDir)) entries.push(bunBinDir);
  entries.push(...android, "/usr/bin", "/bin");
  if (codex && !entries.includes(codex.binDir)) entries.push(codex.binDir);
  if (claude && !entries.includes(claude.binDir)) entries.push(claude.binDir);
  return entries.join(":");
}

/** `--setenv CODEX_HOME` for a codex spawn with a non-default home: --clearenv strips
 *  it, and codex must be pointed back at the dir the membrane bound (the default
 *  ~/.codex needs no env — codex derives it from HOME). Empty otherwise. */
function codexEnvFlags(home: string, codex?: CodexMembraneInputs): string[] {
  if (!codex || codex.codexHome === `${home}/.codex`) return [];
  return ["--setenv", "CODEX_HOME", codex.codexHome];
}

/**
 * The `<claudeDir>` entries a confined Claude reads from the host: user settings, memory, rules,
 * commands, skills, agents, output styles, plugins, hooks, keybindings, themes and the status-line
 * script. Everything else Claude keeps there (prompt history, file snapshots, IDE locks, backups,
 * other projects' transcripts, plans, caches, …) is not part of the membrane.
 */
export const CLAUDE_DIR_ENTRIES = [
  "settings.json",
  "settings.local.json",
  "CLAUDE.md",
  "rules",
  "commands",
  "skills",
  "agents",
  "output-styles",
  "plugins",
  "hooks",
  "keybindings.json",
  "themes",
  "statusline-command.sh",
] as const;

/**
 * Base binds for the claude config dir: its own `--tmpfs` makes it an empty per-membrane dir that
 * stays writable outside `$HOME` too, where the root is read-only, then each {@link CLAUDE_DIR_ENTRIES}
 * entry is bound RO on top — `-try`, so an absent one is simply skipped. Claude's own writes to
 * anything else land in that throwaway dir, never on the host. The OAuth token, the `.claude.json`
 * copy and the spawn's own transcript dir are bound separately by the caller.
 */
function claudeDirBinds(claudeDir: string): string[] {
  const flags = ["--tmpfs", claudeDir];
  for (const entry of CLAUDE_DIR_ENTRIES) {
    flags.push("--ro-bind-try", `${claudeDir}/${entry}`, `${claudeDir}/${entry}`);
  }
  return flags;
}

/** `<claudeDir>` children that get a per-membrane tmpfs instead of the shared host dir. */
const EPHEMERAL_CLAUDE_DIRS = ["shell-snapshots", "todos", "statsig"] as const;

/**
 * The spawn's own transcript dir (`projects/<dashify(cwd)>`) RW — the only project dir in the
 * membrane — with its `memory/` kept read-only (or a tmpfs when absent, so nothing written there
 * reaches the host). Only when the host dir exists (nothing to persist otherwise);
 * prepareMembraneClaudeState creates it for real spawns.
 */
function ownTranscriptFlags(
  projectsSrc: string,
  projectsDest: string,
  cwd: string,
  exists: (p: string) => boolean,
): string[] {
  const src = `${projectsSrc}/${dashify(cwd)}`;
  if (!exists(src)) return [];
  const dest = `${projectsDest}/${dashify(cwd)}`;
  const memory = exists(`${src}/memory`)
    ? ["--ro-bind", `${src}/memory`, `${dest}/memory`]
    : ["--tmpfs", `${dest}/memory`];
  return ["--bind", src, dest, ...memory];
}

/** The `.claude.json` Claude reads (`target`): the per-spawn copy RW, else the host file RO. */
function claudeJsonFlags(target: string, copy: string | null | undefined): string[] {
  return typeof copy === "string" && copy.length > 0
    ? ["--bind", copy, target]
    : ["--ro-bind-try", target, target];
}

/** Host probes the git-store flags need. */
interface StoreProbe {
  exists: (p: string) => boolean;
  readdir: (p: string) => string[];
}

/** Live read-only view of the whole shared store, for the links in {@link isolatedStoreFlags}. Under
 *  `/tmp` for the same mountpoint reason as {@link MEMBRANE_MISE_CONFIG}. */
export const MEMBRANE_STORE_VIEW = "/tmp/.shepherd-store";

/** Store entries linked into {@link MEMBRANE_STORE_VIEW}. `index` is the main checkout's: gc inside
 *  the membrane keeps what it stages. Not `commondir`: git dies on a dangling link there, and a valid
 *  one only names the store itself. */
const STORE_VIEW_ENTRIES = [
  "config",
  "config.worktree",
  "HEAD",
  "index",
  "shallow",
  "hooks",
  "shepherd",
  "modules",
  "info",
  "remotes",
  "branches",
] as const;

/**
 * The shared store of an isolated session: a private tmpfs top level with live binds of whole
 * directories on it. No top-level file is bound: the ones git reads are links into a read-only view of
 * the store (dangling when the host has none), and `packed-refs` links to its own bound directory
 * (git-store-prep.ts). Anything else created at the top level stays in the session.
 *
 * Consequences inside: git's config writes (`git config`, the `push -u` upstream) fail, except that
 * {@link GIT_CONFIG_SHIM} lets one that changes nothing succeed in a task session; host changes show
 * up live. Required binds are never `-try`. The store must be prepared first
 * ({@link GitStoreDeps.verifyStore} throws otherwise); an absent one fails at its bind.
 */
function isolatedStoreFlags(
  store: string,
  adminDir: string | null | undefined,
  probe: StoreProbe,
  gitStore: GitStoreDeps,
): string[] {
  const { exists, readdir } = probe;
  const p = (sub: string) => `${store}/${sub}`;
  if (exists(store)) gitStore.verifyStore(store);
  const reftable = exists(p("reftable"));
  const dirs = [
    ...STORE_WRITABLE_DIRS,
    ...(reftable ? [] : [PACKED_REFS_DIR]),
    ...STORE_OPTIONAL_DIRS.filter((d) => exists(p(d))),
  ];
  const links = [
    ...STORE_VIEW_ENTRIES,
    ...readdir(store).filter((name) => name.startsWith("sharedindex.")),
  ];
  return [
    ...["--ro-bind", store, MEMBRANE_STORE_VIEW],
    ...["--tmpfs", store],
    ...dirs.flatMap((d) => ["--bind", p(d), p(d)]),
    ...links.flatMap((name) => ["--symlink", `${MEMBRANE_STORE_VIEW}/${name}`, p(name)]),
    ...(reftable ? [] : ["--symlink", PACKED_REFS_LINK, p("packed-refs")]),
    ...worktreesFlags(p("worktrees"), readdir, ownAdminDir(store, adminDir, exists)),
  ];
}

/** The own admin dir as a path under `store`. A store with worktrees needs one: without it git
 *  can't work in the session's worktree. */
function ownAdminDir(
  store: string,
  adminDir: string | null | undefined,
  exists: StoreProbe["exists"],
): string | null {
  if (adminDir) return `${store}/worktrees/${basename(adminDir)}`;
  if (exists(`${store}/worktrees`)) throw new Error(`git store ${store}: no own admin dir given`);
  return null;
}

const STORE_READ_ONLY_FILES = ["config", "commondir", "config.worktree"] as const;
const STORE_READ_ONLY_DIRS = [
  "hooks",
  "shepherd",
  "modules",
  "info",
  "remotes",
  "branches",
] as const;
/** What {@link gitStoreReadOnlyFlags} mounts read-only; membrane-scan.ts checks the same list. */
export const STORE_READ_ONLY_ENTRIES = [...STORE_READ_ONLY_FILES, ...STORE_READ_ONLY_DIRS];

/**
 * Carve-outs after the RW self-bind of a non-isolated session's `<repo>/.git`. Its `HEAD` and
 * `index` live at the store's top level and must stay shared, so it can't take the
 * {@link isolatedStoreFlags} layout: `config`, `commondir`, `config.worktree`, `hooks/`,
 * `shepherd/`, `modules/`, `info/`, `remotes/` and `branches/` are bound read-only instead.
 * Fail closed — never `-try`: an absent dir becomes an empty RO tmpfs, so the agent can't create it
 * either (bwrap leaves an empty mount-point stub on the host).
 */
function gitStoreReadOnlyFlags(gitDir: string, probe: StoreProbe): string[] {
  const { exists } = probe;
  const p = (sub: string) => `${gitDir}/${sub}`;
  const dirFlags = STORE_READ_ONLY_DIRS.flatMap((sub) =>
    exists(p(sub)) ? ["--ro-bind", p(sub), p(sub)] : ["--tmpfs", p(sub), "--remount-ro", p(sub)],
  );
  return [
    ...STORE_READ_ONLY_FILES.flatMap((f) => ["--ro-bind", p(f), p(f)]),
    ...dirFlags,
    ...worktreesFlags(p("worktrees"), probe.readdir, null),
  ];
}

/** `worktrees/` as a WRITABLE ephemeral tmpfs, so in-membrane git can add/remove temp worktrees
 *  (e.g. fallow audit's base snapshot) that the host never sees. Every admin dir the host has at
 *  spawn is re-bound RO on top — `-try`: one removed between listing and exec just stays absent
 *  on the tmpfs, nothing host-writable — and the session's own RW. The list is frozen at spawn. */
function worktreesFlags(
  dir: string,
  readdir: (p: string) => string[],
  adminDir: string | null,
): string[] {
  const others = readdir(dir)
    .map((name) => `${dir}/${name}`)
    .filter((path) => path !== adminDir);
  return [
    ...["--tmpfs", dir],
    ...others.flatMap((path) => ["--ro-bind-try", path, path]),
    ...ownAdminDirFlags(adminDir),
  ];
}

/** `<dir>/config.worktree` RO — git reads it under `extensions.worktreeConfig`. */
function worktreeConfigFlags(dir: string): string[] {
  const target = `${dir}/config.worktree`;
  return ["--ro-bind", target, target];
}

/** Under `worktrees/`, only the session's own admin dir (HEAD, index, logs) is RW again —
 *  minus its `commondir`, which host git in that worktree would follow, and its
 *  `config.worktree`. WorktreeAdmin creates and checks both; membrane-watch.ts checks that the two
 *  mounts stay. */
function ownAdminDirFlags(adminDir: string | null): string[] {
  if (adminDir === null) return [];
  const commondir = `${adminDir}/commondir`;
  return [
    ...["--bind", adminDir, adminDir, "--ro-bind", commondir, commondir],
    ...worktreeConfigFlags(adminDir),
  ];
}

/** A non-isolated session's store: host prep, self-bind, carve-outs. */
function sharedCheckoutStoreFlags(
  store: string,
  probe: StoreProbe,
  gitStore: GitStoreDeps,
): string[] {
  // Only for a store that is there: an absent one fails its bind anyway.
  if (probe.exists(store)) {
    gitStore.pinCommondir(store);
    gitStore.ensureWorktreeConfig(store);
  }
  return ["--bind", store, store, ...gitStoreReadOnlyFlags(store, probe)];
}

/** `~/.gitconfig` + `~/.config/git/config` (commit identity, credential helper — some hosts keep
 *  git config only at the XDG path; `--clearenv` leaves git inside on that default path) +
 *  `~/.config/gh` (the gh token) RO — task sessions only. The XDG file alone, never its dir (no
 *  `~/.config/git/credentials`). A reviewer-style role never pushes or calls the forge (the
 *  server does), so it gets none.
 *
 *  `agentGhMode` (an agent gh token mode is configured): never the host `~/.config/gh` dir — its
 *  `hosts.yml` may store the operator's own token — only its settings (`config.yml`), plus this
 *  spawn's hosts file bound at the `hosts.yml` path. bwrap creates that mount point on the `$HOME`
 *  tmpfs, so it works whether or not the host has a `hosts.yml` or a `~/.config/gh` at all (a
 *  mount point under the RO host dir bind could not be created). Without a per-spawn file (its
 *  preparation failed; aux agents and preview scripts never get one) the membrane has no gh token. */
function forgeIdentityFlags(
  home: string,
  reviewer: boolean | undefined,
  ghHostsFile: string | null | undefined,
  agentGhMode: boolean,
): string[] {
  if (reviewer) return [];
  const gh = `${home}/.config/gh`;
  const hostsFile = typeof ghHostsFile === "string" && ghHostsFile.length > 0 ? ghHostsFile : null;
  const hostsBind = hostsFile !== null ? ["--ro-bind", hostsFile, `${gh}/hosts.yml`] : [];
  return [
    ...["--ro-bind-try", `${home}/.gitconfig`, `${home}/.gitconfig`],
    ...["--ro-bind-try", `${home}/.config/git/config`, `${home}/.config/git/config`],
    ...(agentGhMode
      ? ["--ro-bind-try", `${gh}/config.yml`, `${gh}/config.yml`]
      : ["--ro-bind-try", gh, gh]),
    // A keyring-stored token never reaches the bound dir; this per-spawn copy carries it.
    ...hostsBind,
  ];
}

/** Isolated: the worktree (rw) + the ABSOLUTE shared object store ({@link isolatedStoreFlags}; RO
 *  whole for a reviewer). Else the whole repo, plus — only when its `.git` is a real store dir (a
 *  gitfile `.git` binds no store) — {@link sharedCheckoutStoreFlags}. */
function worktreeFlags(
  inputs: MembraneInputs,
  probe: StoreProbe,
  gitStore: GitStoreDeps,
): string[] {
  const { exists } = probe;
  if (!inputs.isolated) {
    const gitDir = `${inputs.repoPath}/.git`;
    return [
      ...["--bind", inputs.repoPath, inputs.repoPath],
      // Self-bind pins `.git` as a mount point (no rename/replace from inside), as in isolated.
      ...(exists(`${gitDir}/config`) ? sharedCheckoutStoreFlags(gitDir, probe, gitStore) : []),
    ];
  }
  const store = inputs.gitCommonDir;
  return [
    ...["--bind", inputs.worktreePath, inputs.worktreePath],
    ...(inputs.reviewer
      ? ["--ro-bind", store, store]
      : isolatedStoreFlags(store, inputs.gitAdminDir, probe, gitStore)),
  ];
}

/**
 * The caller's extra mounts, then a read-only `/`. That root is bwrap's own tmpfs: left writable,
 * `> "$UNSET/x"` silently creates `/x`, and the agent's later `rm /x` hits Claude Code's
 * critical-path prompt. Must follow EVERY other mount (bwrap creates mountpoints in order); it
 * covers only the root mount, not the ones on top of it.
 */
function sealRootFlags(extraMounts: string[] = []): string[] {
  return [...extraMounts, "--remount-ro", "/"];
}

/**
 * The frozen, host-derived membrane flag list (validated against real claude
 * 2.1.173 on the reference host). Returns the bwrap argv PREFIX flags only —
 * `wrapArgv` appends `-- <innerArgv>`.
 *
 * Every host-variable path uses `*-bind-try` so an absent source is SKIPPED, not
 * a hard fail. Only paths guaranteed to exist on any Linux host (/usr, /etc) use
 * a plain `--ro-bind` — plus the git-store carve-outs, which must fail closed
 * ({@link isolatedStoreFlags}, {@link gitStoreReadOnlyFlags}).
 */
export function buildMembraneFlags(inputs: MembraneInputs, deps: PathProbeDeps = {}): string[] {
  const exists = deps.exists ?? existsSync;
  const readdir = deps.readdir ?? safeReaddir;
  const home = inputs.home;
  const claudeDir = inputs.claudeDir;
  const term = inputs.term ?? "xterm-256color";
  const projectsSrc = inputs.projectsBindSource ?? `${claudeDir}/projects`;

  // Subscription/default: rw `--bind-try` so OAuth token refresh writes back. Source is the
  // Shepherd-synced mirror when there is one (#4260): a host-file bind pins its inode, and host
  // Claude replaces the file on every refresh, stranding the sandbox on a revoked token.
  // api-key (maskCredentials): EMPTY — the OAuth token is GENUINELY ABSENT inside the sandbox
  // (matching the credential-less CLAUDE_CONFIG_DIR mirror in auth-config-dir.ts) rather than an
  // empty overlay, which could trip a re-auth prompt.
  const credentialDest = `${claudeDir}/.credentials.json`;
  const credentialFlags: string[] = inputs.maskCredentials
    ? []
    : [
        "--bind-try",
        (deps.credentialMirror ?? defaultCredentialMirror)(claudeDir) ?? credentialDest,
        credentialDest,
      ];

  const f: string[] = [
    // ── base read-only root ──────────────────────────────────────────────
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind",
    "/etc",
    "/etc",
    "--ro-bind-try",
    "/opt",
    "/opt",
    "--symlink",
    "usr/lib",
    "/lib",
    "--symlink",
    "usr/lib",
    "/lib64",
    "--symlink",
    "usr/bin",
    "/bin",
    "--symlink",
    "usr/bin",
    "/sbin",
    // ── kernel/process surfaces ──────────────────────────────────────────
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    MEMBRANE_TMP,
    "--tmpfs",
    home,
    ...scratchpadTmpfsFlags(inputs.scratchpadBind),
    // DNS: /etc/resolv.conf symlinks here on systemd-resolved hosts; no-op elsewhere.
    "--ro-bind-try",
    "/run/systemd/resolve",
    "/run/systemd/resolve",
    // ── claude config: allowlisted entries RO on a per-membrane dir ──────
    ...claudeDirBinds(claudeDir),
    // projects/: only this spawn's own transcript dir, RW (its memory RO) — no other project's
    // transcripts or memory are in the membrane (audit F06). The SOURCE defaults to
    // `<claudeDir>/projects` but a plugin-redirected aux spawn (#1213) overrides it with the
    // ACTIVE projects dir so the transcript lands where Shepherd's usage/activity readback looks
    // even when claudeDir is a (pool) config dir.
    ...ownTranscriptFlags(projectsSrc, `${claudeDir}/projects`, inputs.worktreePath, exists),
    // Shared state other (unconfined) Claude sessions execute or consume — shell-snapshots are
    // SOURCED before every Bash command — gets per-membrane throwaway storage (audit F06).
    ...EPHEMERAL_CLAUDE_DIRS.flatMap((d) => ["--tmpfs", `${claudeDir}/${d}`]),
    // session-env: claude 2.1.181+ mkdirs `<config-dir>/session-env/<id>` before EVERY
    // Bash command; a tmpfs keeps it writable + ephemeral per-session scratch.
    "--tmpfs",
    `${claudeDir}/session-env`,
    // OAuth credential: rw bind (subscription) or nothing (api-key mask: absent).
    ...credentialFlags,
    // .claude.json: a per-spawn COPY rw (trust/onboarding writes land there, else
    // non-interactive auto hangs on onboarding), never the host file — it holds user/project
    // `mcpServers` that later unconfined sessions launch (audit F04). No copy → RO host file.
    ...claudeJsonFlags(claudeConfigPath(home, claudeDir), inputs.claudeJsonCopy),
    // claude native binary + launcher symlink.
    "--ro-bind-try",
    `${home}/.local/share/claude`,
    `${home}/.local/share/claude`,
    "--ro-bind-try",
    `${home}/.local/bin`,
    `${home}/.local/bin`,
  ];

  // ── node toolchain (binary's libs must resolve) ──────────────────────────
  f.push(...nodeToolchainFlags(inputs, exists));
  f.push(...miseConfigFlags(inputs.miseConfigFile));
  const toolBin = toolBinMountFlags(inputs);
  f.push(...toolBin);
  f.push(...scratchpadBindFlags(inputs.scratchpadBind));
  f.push(...androidMountFlags(home, inputs.android));

  // ── codex CLI (codex spawns only — claude flags stay byte-identical) ─────
  // MUST sit after the `--tmpfs home` above so the RW CODEX_HOME bind punches
  // through the tmpfs.
  f.push(...codexCliFlags(inputs.codex));

  // ── commit identity + gh token (task sessions only: a reviewer never pushes) ──
  f.push(
    ...forgeIdentityFlags(
      home,
      inputs.reviewer,
      inputs.ghHostsFile,
      agentGhModeConfigured(deps.env), // undefined ⇒ its process.env default
    ),
  );

  // ── api-key helper (api-key mode only) ────────────────────────────────────
  // Bind the apiKeyHelper script RO at the SAME path so the `apiKeyHelper` entry
  // in --settings resolves inside the sandbox. Omitted (guarded) in subscription
  // mode so flags stay byte-identical.
  if (typeof inputs.apiKeyHelperPath === "string" && inputs.apiKeyHelperPath.length > 0) {
    f.push("--ro-bind-try", inputs.apiKeyHelperPath, inputs.apiKeyHelperPath);
  }

  // ── Shepherd-injected agent capabilities (issue #2002) ───────────────────
  f.push(...agentSupportFlags(inputs.agentSupportPaths));

  // ── Browser Attach config (ADR 0001) ─────────────────────────────────────
  f.push(...browserConfigFlags(inputs.browserConfigFile));

  // ── agent-ingress spawn files (issue #3337) ──────────────────────────────
  f.push(...(inputs.ingressFiles ?? []).flatMap((p) => ["--ro-bind", p, p]));
  f.push(...secretEnvDirFlags(inputs.secretEnvDir));
  f.push(...sharedReposFlags(inputs.sharedReposDir));
  f.push(...entireGitFlags(inputs));

  // ── symlinked user skills/commands (+ codex ~/.agents/skills) ────────────
  // After the home tmpfs and every config/toolchain bind (their dests are the "already mounted"
  // set), before the worktree binds (their paths are ancestor-guarded).
  f.push(...userSkillFlags(inputs, f, { readdir, exists, lstatLink: deps.lstatLink }));

  // ── worktree / git store ─────────────────────────────────────────────────
  f.push(...worktreeFlags(inputs, { exists, readdir }, deps.gitStore ?? hostGitStore));

  // ── launch-specific mounts, then seal the root ────────────────────────────
  f.push(...sealRootFlags(inputs.extraMounts));

  // ── env + process hardening ──────────────────────────────────────────────
  // Clear ALL inherited env first, then re-set only what a compliant session needs.
  // This is what keeps env-resident secrets (GH_TOKEN, SHEPHERD_TOKEN, ANTHROPIC_*,
  // AWS_*, …) out of a hijacked agent — they would otherwise be inherited verbatim.
  const nodeBinDir = dirname(inputs.nodeBinReal);
  f.push("--clearenv");
  f.push("--setenv", "HOME", home);
  const bunBinDir = inputs.bunBinReal ? dirname(inputs.bunBinReal) : null;
  f.push(
    "--setenv",
    "PATH",
    sandboxPath(
      home,
      nodeBinDir,
      bunBinDir,
      inputs,
      toolBin.length > 0,
      androidPathEntries(inputs.android),
    ),
  );
  f.push("--setenv", "TERM", term);
  // Prompts and scripts use `$TMPDIR`; unset, `"$TMPDIR/x"` would mean `/x`.
  f.push("--setenv", "TMPDIR", MEMBRANE_TMP);
  // --clearenv strips CLAUDE_CONFIG_DIR; re-set it when the bound config dir is NOT the
  // default ~/.claude, else claude would fall back to an empty ~/.claude tmpfs (the custom
  // dir IS bound above) and lose auth/onboarding state.
  if (claudeDir !== `${home}/.claude`) f.push("--setenv", "CLAUDE_CONFIG_DIR", claudeDir);
  f.push(...scratchpadEnvFlags(inputs.scratchpadBind));
  f.push(...codexEnvFlags(home, inputs.codex));
  if (miseConfigFlags(inputs.miseConfigFile).length > 0)
    f.push("--setenv", "MISE_SYSTEM_CONFIG_FILE", MEMBRANE_MISE_CONFIG);
  for (const [k, v] of Object.entries(inputs.extraEnv ?? {})
    .filter(([k]) => !(AGENT_SHELL_MARKERS as readonly string[]).includes(k))
    .sort(([a], [b]) => a.localeCompare(b))) {
    f.push("--setenv", k, v);
  }
  f.push(...sharedReposEnvFlags(inputs.sharedReposDir));
  f.push(...androidEnvFlags(inputs.android));
  f.push("--setenv", "CLAUDE_CODE_FORCE_SESSION_PERSISTENCE", "1");
  f.push(
    "--die-with-parent",
    "--new-session",
    "--unshare-pid",
    "--unshare-uts",
    "--unshare-ipc",
    "--cap-drop",
    "ALL",
  );

  return f;
}

/**
 * Wrap an inner claude argv with the bwrap prefix for the given profile + backend.
 * trusted OR backend===null => returns innerArgv UNCHANGED (passthrough/degrade).
 */
export function wrapArgv(
  innerArgv: string[],
  opts: { profile: SandboxProfile; backend: SandboxBackend; membrane: MembraneInputs },
  deps: PathProbeDeps & CodexProbeDeps = {},
): string[] {
  if (opts.profile === "trusted" || opts.backend === null) return innerArgv;
  const membrane = membraneForArgv(innerArgv, opts.membrane, deps);
  return [
    "bwrap",
    ...buildMembraneFlags(membrane, deps),
    "--",
    ...membraneInnerArgv(innerArgv, membrane),
  ];
}

/** The argv bwrap runs after `--`: the agent argv, behind the secret launcher when the membrane
 *  binds a secret dir (#4122). Membrane detection ({@link membraneForArgv}) sees the RAW argv. */
export function membraneInnerArgv(innerArgv: string[], membrane: MembraneInputs): string[] {
  return membrane.secretEnvDir ? secretEnvLauncher(membrane.secretEnvDir, innerArgv) : innerArgv;
}

// ── auto-gate ─────────────────────────────────────────────────────────────────

/** Refuse reason emitted when slirp4netns/dnsmasq/nft stack is absent for an autonomous spawn. */
export const EGRESS_UNAVAILABLE_REASON =
  "Autonomous spawn refused: network-egress backend unavailable (slirp4netns/dnsmasq/nft).";

/** Why {@link autoHoldReason} refuses, as the drain's hold code (#3452). */
export type AutoHoldCode =
  "sandbox_interactive" | "sandbox_backend_unavailable" | "sandbox_egress_unavailable";

const AUTO_HOLD_TEXT: Record<AutoHoldCode, string> = {
  sandbox_interactive:
    "Autonomous spawn requires the autonomous or trusted profile (standard is interactive-only).",
  sandbox_backend_unavailable: "Autonomous spawn refused: no sandbox backend available.",
  sandbox_egress_unavailable: EGRESS_UNAVAILABLE_REASON,
};

/**
 * Returns the cause when an auto=true spawn must be refused, else null.
 *   trusted   -> null  (legacy: caller shows an "unconfined autonomy" banner)
 *   standard  -> ALWAYS refuse
 *   autonomous + backend null    -> refuse (no FS backend)
 *   autonomous + egressBackend null (explicitly passed) -> refuse (no egress backend)
 *   autonomous + backend present + egressBackend present-or-omitted -> null
 *
 * `egressBackend` is OPTIONAL for backward compatibility: existing callers that
 * pass only two args get identical behavior to before (undefined = "not considered").
 * Only an explicit `null` triggers the egress refuse path.
 */
export function autoHoldCode(
  profile: SandboxProfile,
  backend: SandboxBackend,
  egressBackend?: EgressBackend,
): AutoHoldCode | null {
  if (profile === "trusted") return null;
  if (profile === "standard") return "sandbox_interactive";
  // autonomous
  if (backend === null) return "sandbox_backend_unavailable";
  if (egressBackend === null) return "sandbox_egress_unavailable";
  return null;
}

/** The refusal text for {@link autoHoldCode}'s cause, else null. */
export function autoHoldReason(
  profile: SandboxProfile,
  backend: SandboxBackend,
  egressBackend?: EgressBackend,
): string | null {
  const code = autoHoldCode(profile, backend, egressBackend);
  return code ? AUTO_HOLD_TEXT[code] : null;
}

/**
 * Returns a hold reason when an auto=true spawn of `provider` must be refused under `profile` (the
 * repo's configured profile, NOT the spawn's effective one), else null. A Codex task session always
 * runs unconfined (`--dangerously-bypass-approvals-and-sandbox`, profile forced to trusted), so it
 * may run unattended only where the operator chose `trusted` anyway — never silently in a repo set
 * to a confining profile (F12).
 */
export function codexAutoHoldReason(
  provider: string | null | undefined,
  profile: SandboxProfile,
): string | null {
  if (provider !== "codex" || profile === "trusted") return null;
  return `Autonomous Codex spawn refused: Codex runs unconfined and this repo's sandbox profile is ${profile}.`;
}

/** Thrown when an auto spawn is refused (auto hold reason present). */
export class SandboxAutoRefused extends Error {
  readonly holdReason: string;
  constructor(holdReason: string, cause?: unknown) {
    super(holdReason);
    this.name = "SandboxAutoRefused";
    this.holdReason = holdReason;
    if (cause !== undefined) this.cause = cause;
  }
}

/**
 * Whether a degrade banner is warranted: a sandboxed profile (standard|autonomous)
 * was requested but no backend is available.
 */
export function isDegraded(profile: SandboxProfile, backend: SandboxBackend): boolean {
  return profile !== "trusted" && backend === null;
}

/**
 * Whether an egress-degraded banner is warranted for an INTERACTIVE autonomous
 * session: the FS sandbox is in place (backend present) but the network-egress
 * containment is absent (egressBackend null).
 *
 * Distinct from `isDegraded` (FS-backend-missing). Only meaningful for the
 * `autonomous` profile; standard/trusted return false regardless.
 */
export function isEgressDegraded(
  profile: SandboxProfile,
  backend: SandboxBackend,
  egressBackend: EgressBackend,
): boolean {
  return profile === "autonomous" && backend !== null && egressBackend === null;
}

/**
 * Whether the egress firewall applies to this profile at all.
 * Only `autonomous` sessions are egress-confined; trusted and standard are not.
 * Use this to decide whether to detect and wire the egress backend.
 */
export function egressApplies(profile: SandboxProfile): boolean {
  return profile === "autonomous";
}

/**
 * Whether this spawn will actually run egress-confined: an autonomous profile
 * (egressApplies) WITH both the FS sandbox backend AND the egress backend present.
 * The single source of truth for "egress wraps this spawn" — shared by prepareSpawn
 * (the wrap decision) and the agent base-URL decision (which control-plane address to
 * bake) so the two can never drift.
 */
export function willEgressConfine(
  profile: SandboxProfile,
  backend: SandboxBackend,
  egressBackend: EgressBackend,
): boolean {
  return egressApplies(profile) && backend !== null && egressBackend != null;
}
