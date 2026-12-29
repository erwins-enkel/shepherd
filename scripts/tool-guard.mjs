#!/usr/bin/env node
// Shepherd's PreToolUse tool guard (issue #2002).
//
// Two hazards used to ride EVERY spawn as ~2.2 KB of standing prompt text — the shared-`refs/stash`
// data-loss footgun (#1632) and the tmpfs inode exhaustion that bricks a session (#1862). Both are
// warnings about actions most sessions never take, so they are delivered here instead: as a
// `PreToolUse` denial at the call site, with the explanation attached to the refusal.
//
// Plain `.mjs` on purpose (same pattern as scripts/json-union-merge.mjs + .d.mts): Claude Code runs
// it as a `command` hook, and the interpreter is the node binary the sandbox membrane ALREADY binds
// (`config.nodeBin`). A TS entrypoint would need a second interpreter bound into every membrane.
//
// Every rule FAILS OPEN: anything unparseable, unknown, or merely suspicious returns no decision, so
// the guard can never wedge a session. It only ever blocks the shapes it positively recognizes.
// That contract is why `segments()` below is quoting- and heredoc-aware rather than a plain split:
// a hazard MENTIONED as data (in a commit message, a PR body, a heredoc) must never read as one
// INVOKED, and an ambiguous command line must produce no decision at all.
//
// A third denial is a workaround, not a hazard: a `<shell> -c` script Claude Code's inline-shell
// check cannot resolve, which it flags with a bypass-immune "runs rm" ask (anthropics/claude-code#99630).
// A fourth redirects a misleading source: `gh api rate_limit` misreports on this account, so the
// refusal points the agent at `self_status`, which carries Shepherd's real GitHub budget (#2860).
// A fifth stops agents polling CI Shepherd already tracks (#2852): `gh pr checks --watch` and a
// `gh run watch` of the session's own PR CI are denied, and one-shot CI reads get a hint pointing at
// `self_status`. A watched run Shepherd does NOT track (a deploy after merge, `workflow_dispatch`, a
// release) is allowed — the guard looks the run up once to tell the two apart. `gh event listen`,
// which `gh` itself suggests to agents, gets the same treatment by its PR (#4704).
//
// The one REWRITE (#3181): a heavy check — tests, type checks, builds — is routed through the
// host-wide heavy-check slot by replacing the command with `<node> heavy-slot.mjs -- '<command>'`
// (`updatedInput`, no permission decision). The runner asks Shepherd for the slot before anything
// starts. A `git push` counts as heavy when the repo's pre-push hook runs heavy checks. Recognition
// fails open like every rule here: an unknown shape runs unchanged.

import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statfsSync,
} from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

/** Reason attached to a denied `git stash` — the content of the retired worktree-stash notice. */
export const STASH_REASON =
  "Blocked by Shepherd: `refs/stash` is a SINGLE stack shared across every worktree of this repo, " +
  "so a bare `git stash` / `pop` / `drop` in one session can grab or discard another concurrent " +
  "session's entry. To inspect or diff base state without touching the working tree, use " +
  "`git show <ref>:<path>`, `git diff <ref>`, or a throwaway `git worktree add`. To shelve local " +
  "changes, use `git stash create` — it prints a commit SHA WITHOUT writing the shared stack " +
  "(tracked changes only; untracked files are not saved) — record that SHA and restore it later " +
  "with `git stash apply <sha>`. Never `git stash store`: it writes the same shared stack.";

/** Reason attached to a denied worktree-add under a tmpfs root (retired tmpfs notice, part 1). */
export function worktreeTmpfsReason(path) {
  return (
    `Blocked by Shepherd: \`${path}\` is on a memory-backed filesystem (tmpfs) with a HARD INODE ` +
    "CAP, independent of its byte size. A git worktree there exhausts the inode table, after which " +
    "every write fails with ENOSPC while `df -h` still shows plenty of free space (`df -i` is what " +
    "shows the real cause). Put the worktree on a disk-backed filesystem instead — your `$TMPDIR` " +
    "is one (Shepherd points it at a disk-backed scratch dir for exactly this reason), as is the " +
    "repo's own filesystem."
  );
}

/** Reason attached to a denied dependency install under a tmpfs root (retired notice, part 2). */
export function installTmpfsReason(path) {
  return (
    `Blocked by Shepherd: this would install dependencies under \`${path}\`, which is on a ` +
    "memory-backed filesystem (tmpfs) with a HARD INODE CAP. A package manager must keep its " +
    "content-addressable store on the SAME filesystem as the install target so it can hardlink, so " +
    "it forks a second store there — hundreds of thousands of tiny files that exhaust the tmpfs " +
    "INODE table. Every subsequent write then fails with ENOSPC while `df -h` still shows free " +
    "space (`df -i` shows the real cause). Run the install in the repo worktree, or under your " +
    "`$TMPDIR` (Shepherd points it at a disk-backed scratch dir for exactly this reason)."
  );
}

/**
 * Injected (not denied) when the agent is about to open a pull request. This is the deterministic
 * backstop for the `shepherd-pull-requests` skill: a skill only loads if the model reaches for it,
 * whereas this fires on the exact call that matters, so the two invariants that used to sit in the
 * standing prompt still bind even when the skill is never opened. It also names the four PR-body
 * sections a reviewer needs (#4589); the skill holds their template.
 */
export const PR_CREATE_CONTEXT =
  "Shepherd: this session tracks exactly ONE pull request — open this one and no second one, even " +
  "if the task describes multiple parts. Work too large for one PR? Promote the issue to an epic " +
  "(children + `#<n>` markers in the parent body, no PR from you), or ship this slice and " +
  "`gh issue create` a follow-up. Before opening it, declare any MANUAL OPERATOR STEPS the change " +
  "implies (feature flag, env var, backfill, restart, DNS, seeded record) in the PR body — either " +
  "a ```shepherd:manual-steps``` fenced block of `- [ ]` lines or column-0 `Manual-Step:` trailer " +
  "lines, prefixed `POST-MERGE:` when they must happen after merge. Most PRs need none — an " +
  "un-acked non-`POST-MERGE` step blocks the PR's auto-merge, so a spurious one strands a ready " +
  "PR; use `gh pr edit --body` if you only notice one later. Push only a branch freshly rebased " +
  "onto `origin/<base>` (the branch this PR targets) — a stale base re-runs CI and review later. " +
  "The PR body MUST carry four sections: `## Testing` (each command you ran, with its output), " +
  "`## Decisions`, `## Risk` and `## Revert` (how to undo it). The `shepherd-pull-requests` " +
  "skill has the template and the full rules.";

/**
 * Injected on every `git push`. Main moves under a running session, so a branch pushed without a
 * fresh rebase spends CI and the critic on a base the later "behind" rebase steer replaces anyway.
 * The hook cannot stop this push (context, not a denial), so it asks for the catch-up right away.
 */
export const PUSH_CONTEXT =
  "Shepherd: rebase before every push. If you did not `git fetch origin` and rebase onto " +
  "`origin/<base>` (the branch your PR targets) right before this push, do it now and push again " +
  "with `--force-with-lease`, before CI and review spend cycles on a stale base. Never merge the " +
  "base branch in — that breaks the linear-history gate.";

/**
 * Injected when a Bash call is backgrounded. A detached job reparents to PID 1 and outlives the
 * session — the hazard the standing posture block used to carry for every session, delivered here
 * only to the calls that can actually create it.
 */
export const BACKGROUND_CONTEXT =
  "Shepherd: this call backgrounds a process, which reparents to PID 1 and outlives your session " +
  "(silently burning CPU for days). Kill what you spawn from the SAME shell once the step that " +
  "needs it is done, or wrap it in a throwaway script whose `trap` reaps its jobs on exit.";

/**
 * Reason attached to a denied `<shell> -c` script that Claude Code's inline-shell `rm` check cannot
 * resolve (anthropics/claude-code#99630): a `$VAR` command name plus a `{…,…}` / `{a..b}` argument
 * makes it ask "This shell -c script runs rm and could not be checked" even with no `rm` present.
 * That ask ignores `--dangerously-skip-permissions` and auto-denies an unattended session after a
 * ~2 min stall, so denying here at once, with the rewrite, costs the agent nothing it would keep.
 */
export const INLINE_SHELL_REASON =
  "Blocked by Shepherd: Claude Code cannot check a `bash -c` / `sh -c` / `zsh -c` script that " +
  "runs a command through a variable (`$AB …`) with a `{…,…}` argument, so it stops for a manual " +
  'approval ("runs rm and could not be checked") that bypass mode does not skip and an unattended ' +
  "session auto-denies. Rewrite it: drop the `-c` wrapper and run the commands directly, spell " +
  "the command out on each line, or define a shell function (`ab() { agent-browser --session x " +
  '"$@"; }`) instead of a `$VAR` command.';

/**
 * Reason attached to a denied `gh api rate_limit` (#2860). Claude Code's own rate-limit reminder
 * tells agents to run exactly that, but on this account it misreports — a full `core` bucket while
 * real REST calls 403'd, GraphQL `used` far below the in-query reading, resets off the real window —
 * so an agent following it retries into the limit or sleeps until the wrong time.
 */
export const RATE_LIMIT_REASON =
  "Blocked by Shepherd: `gh api rate_limit` misreports on this account — it has shown a full " +
  "bucket while real calls were limited, and reset times that differ from the real window. Call " +
  "the `self_status` tool instead: `github.blockedUntil` is the real reset (null = Shepherd sees " +
  "no limit). Make no `gh` call before it; keep working locally — `git commit`/`git push` don't " +
  "use the API budget — and create or update the PR after the reset.";

/**
 * Reason attached to a denied CI watcher (#2852). Shepherd already polls every session's PR and
 * steers the agent when its checks finish, so a watcher only spends GitHub budget (~360 GraphQL
 * points/h for `gh pr checks --watch`, ~3,600 REST requests/h for `gh run watch`) on state
 * Shepherd already holds.
 */
export const CI_WATCH_REASON =
  "Blocked by Shepherd: don't watch CI. Shepherd already tracks your PR's checks and steers you " +
  "when they finish — end your turn and wait for that message. For the current state call the " +
  "`self_status` tool (`pr.checks`, `pr.runningChecks`). To read an already failed run, use " +
  "`gh run view <run-id> --log-failed`. To watch a run Shepherd doesn't track (e.g. a deploy), " +
  "pass its numeric run id: `gh run watch <run-id> --interval 30`.";

/** Injected on an allowed `gh run watch` of a run Shepherd doesn't track (a deploy, a release…)
 *  that polls faster than every 30 s — `gh run watch`'s 3 s default is ~3,600 REST requests/h. */
export const DEPLOY_WATCH_CONTEXT =
  "Shepherd doesn't track this run, so watching it is fine. Pass `--interval 30` or more: the 3s " +
  "default costs ~3,600 GitHub REST requests/h.";

/** Injected on a CI watch in a merge train session polling faster than every 30 s. */
export const TRAIN_WATCH_CONTEXT =
  "Shepherd: this merge train session may watch CI. Pass `--interval 30` or more: faster polling " +
  "spends GitHub budget (`gh run watch` defaults to 3 s, `gh pr checks --watch` to 10 s).";

/** Injected (not denied) on a one-shot CI read (#2852): allowed, but a loop of them is the same
 *  polling the watch denial stops. */
export const CI_POLL_CONTEXT =
  "Shepherd: don't repeat this to wait for your PR's CI. `self_status` has its check state, and " +
  "Shepherd steers you when the checks finish — end your turn and wait instead of polling.";

/** Shells whose `-c` script Claude Code's inline-shell check parses. */
const INLINE_SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

/** Package managers whose install/add/ci subcommands materialize a dependency tree. */
const PACKAGE_MANAGERS = new Set(["bun", "npm", "pnpm", "yarn"]);
/** Subcommands of those that write a node_modules tree (`yarn` with no subcommand also installs). */
const INSTALL_SUBCOMMANDS = new Set(["install", "add", "ci", "i"]);
/** `git stash` subcommands that READ the shared stack without mutating it. */
const SAFE_STASH_SUBCOMMANDS = new Set(["list", "show", "create"]);

/** `statfs` magic numbers for the memory-backed filesystems whose inode table this rule protects. */
const TMPFS_MAGIC = 0x01021994;
const RAMFS_MAGIC = 0x858458f6;

/**
 * Is `path` REALLY on a memory-backed filesystem? Asked of the kernel, not guessed from the path.
 *
 * Deliberately NOT a path allow/deny list, and emphatically NOT `$TMPDIR`: Shepherd points every
 * spawned agent's `TMPDIR` at the DISK-backed `agentTmpDir()` (`~/.cache/shepherd/tmp`, see
 * src/tmp-sweep.ts, #1875) precisely SO THAT worktrees and dependency installs can land there
 * safely. Treating `$TMPDIR` as a deny-root inverted that: it hard-blocked the exact location
 * Shepherd redirects agents to, with a reason falsely claiming the path was tmpfs. Asking statfs
 * makes the denial true by construction — and keeps the reason text honest — on any host layout.
 *
 * A path that does not exist yet (`git worktree add <new dir>`) is answered from its nearest
 * existing ancestor, which is the filesystem it would be created on. Any error → `false`, matching
 * the module's fail-open contract.
 */
export function isTmpfsPath(path, statfs = statfsSync) {
  let p = resolve(path);
  for (;;) {
    try {
      const { type } = statfs(p);
      return type === TMPFS_MAGIC || type === RAMFS_MAGIC;
    } catch {
      const parent = dirname(p);
      if (parent === p) return false; // reached "/" without a readable answer
      p = parent;
    }
  }
}

/** Strip one layer of surrounding quotes from a shell word (the guard never evaluates a word;
 *  it only needs the literal path a quoted arg denotes). */
function unquote(word) {
  const m = /^(['"])(.*)\1$/.exec(word);
  return m ? m[2] : word;
}

/**
 * Split a command line into the segments that are genuinely COMMAND POSITIONS: the separator scan
 * runs only outside quotes and skips heredoc bodies entirely.
 *
 * Quoting awareness is load-bearing, not polish. A naive split would treat a hazard MENTIONED as
 * data as a hazard INVOKED — `git commit -m "a; git stash pop"`, or a `gh pr create --body` whose
 * text has a column-0 `git stash pop` line — and hard-block a legitimate call. That is the exact
 * inverse of this module's fail-open contract, so the parse errs the other way instead: an
 * ambiguous command (unterminated quote or unterminated heredoc) yields NO segments at all, and
 * therefore no decision.
 *
 * A backslash at the end of a line outside quotes continues the command on the next line, so a
 * command wrapped over several lines is ONE segment.
 *
 * Everything inside `$( … )` / backticks is left in its segment and still read as a command
 * position, which is correct — that IS a command position.
 */
export function segments(command) {
  const out = [];
  const lines = command.split(/\r?\n/);
  let cur = "";
  let quote = null; // "'" or '"' while inside a quoted string (may span lines)
  let heredoc = null; // terminator of the heredoc body currently being skipped
  let pending = null; // terminator queued by a `<<WORD` seen earlier on this line

  const flush = () => {
    const s = cur.trim();
    if (s) out.push(s);
    cur = "";
  };

  for (const line of lines) {
    if (heredoc !== null) {
      // Inside a heredoc body: pure data, never a command position.
      if (line.trim() === heredoc) heredoc = null;
      continue;
    }
    let continued = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quote === "'") {
        if (c === "'") quote = null;
        cur += c;
        continue;
      }
      if (quote === '"') {
        if (c === "\\" && i + 1 < line.length) {
          cur += c + line[++i];
          continue;
        }
        if (c === '"') quote = null;
        cur += c;
        continue;
      }
      if (c === "\\") {
        if (i + 1 < line.length)
          cur += c + line[++i]; // escaped char is data, never a separator
        else continued = true;
        continue;
      }
      if (c === "'" || c === '"') {
        quote = c;
        cur += c;
        continue;
      }
      // `<<WORD` / `<<-WORD` opens a heredoc whose body is data; `<<<` is a here-STRING (not one).
      if (c === "<" && line[i + 1] === "<" && line[i + 2] !== "<") {
        const rest = line.slice(i + 2);
        const m = /^-?\s*(?:'([^']*)'|"([^"]*)"|([A-Za-z_][A-Za-z0-9_]*))/.exec(rest);
        if (m) {
          pending = m[1] ?? m[2] ?? m[3];
          i += 1 + m[0].length;
          continue;
        }
      }
      if (c === ";" || c === "|" || c === "&") {
        flush();
        if (line[i + 1] === c) i++; // `&&` / `||`
        continue;
      }
      cur += c;
    }
    if (continued) continue; // a heredoc opened on this line starts after the continued command
    // A newline outside quotes ends the command; inside a quote it is part of the string.
    if (quote === null) flush();
    else cur += "\n";
    if (pending !== null) {
      heredoc = pending;
      pending = null;
    }
  }
  // Ambiguous parse ⇒ no opinion, rather than a decision taken on a misread command line.
  if (quote !== null || heredoc !== null) return [];
  flush();
  return out;
}

/** Tokenize a segment and drop the parts that never carry meaning for these rules: leading `sudo`,
 *  `command`, and `FOO=bar` env assignments. Returns [] for an empty segment. */
function words(segment) {
  const raw = segment.split(/\s+/).filter(Boolean);
  let i = 0;
  while (
    i < raw.length &&
    (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw[i]) || raw[i] === "sudo" || raw[i] === "command")
  )
    i++;
  return raw.slice(i);
}

/** git's global options that consume the FOLLOWING word (`git -C <path> stash` must still read as
 *  a stash invocation, not as an operand list starting with the path). */
const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
]);

/** Positional operands of a `git` invocation: global flags (and their values) removed. */
function gitOperands(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (GIT_GLOBAL_VALUE_FLAGS.has(a)) {
      i++; // skip its value
      continue;
    }
    if (a.startsWith("-")) continue;
    out.push(a);
  }
  return out;
}

/** Resolve `arg` against `cwd`, tolerating `~` and a missing/relative cwd (fail open → null). */
function resolvePath(arg, cwd) {
  const a = unquote(arg);
  // Anything the SHELL would expand is not ours to guess: `~`, `$VAR`, `$(…)`, backticks, globs.
  // Joining such a word produces a FABRICATED path — `cd $HOME/r` under `/tmp/x` would "resolve"
  // to `/tmp/x/$HOME/r` — which could then be denied, naming a directory that never existed.
  if (/^~|[$`*?]/.test(a)) return null;
  if (isAbsolute(a)) return resolve(a);
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return null;
  return resolve(cwd, a);
}

/** The `git stash` invocations that touch the SHARED stack. `create`/`list`/`show` never do, and
 *  `apply <sha>` is the sanctioned recovery path — but a bare `apply` (or `apply stash@{n}`) reads
 *  the shared stack by index and is therefore denied like the rest. */
function stashTouchesSharedStack(args) {
  const rest = args.filter((a) => !a.startsWith("-"));
  const sub = rest[0];
  if (sub && SAFE_STASH_SUBCOMMANDS.has(sub)) return false;
  if (sub === "apply") {
    const target = rest[1];
    return target === undefined || target.startsWith("stash@{");
  }
  return true; // bare `git stash`, push, save, pop, drop, clear, store, branch
}

// ── Heavy checks (#3181) ─────────────────────────────────────────────────────────────────────

/** The runner beside this guard. Bound into the sandbox membrane next to the guard itself
 *  (toolGuardMembranePaths), so the same path resolves on both sides. */
const HEAVY_RUNNER = resolve(dirname(fileURLToPath(import.meta.url)), "heavy-slot.mjs");
/** Scripts and package.json files larger than this are never read (a binary, a generated bundle). */
const MAX_SCRIPT_BYTES = 256 * 1024;
/** How deep `run X` → `run Y` → script-file references are followed. */
const MAX_HEAVY_DEPTH = 4;

/** The repo's own check, which the stop gate (src/stop-gate.ts) always runs through the slot. Heavy
 *  by name: it may start its tools through a shell function, which reading it does not see. */
export const CHECK_SCRIPT = "scripts/check.sh";
/** Shepherd's own pre-push orchestrator. Heavy by name too: its type and build lanes live in
 *  TypeScript, which this shell parse cannot read. */
const PRE_PUSH_SCRIPT = "scripts/pre-push.ts";

/** Binaries that are heavy whatever their arguments (apart from --help / --version). */
const HEAVY_BINARIES = new Set(["vitest", "jest", "svelte-check", "tsc", "vue-tsc", "xcodebuild"]);
/** Tools whose first operand decides: `cargo clippy` is heavy, `cargo fmt` is not. */
const HEAVY_SUBCOMMANDS = new Map([
  ["cargo", new Set(["build", "b", "check", "c", "clippy", "test", "t", "nextest", "bench"])],
  ["swift", new Set(["build", "test"])],
  ["playwright", new Set(["test"])],
]);

/** What {@link runsTestSuite} looks for: test runners only — no lint, types or builds. */
const TEST_SUITES = {
  binaries: new Set(["vitest", "jest"]),
  subs: new Map([
    ["cargo", new Set(["test", "t", "nextest"])],
    ["swift", new Set(["test"])],
    ["playwright", new Set(["test"])],
  ]),
  byName: false,
};

/**
 * The built-in "counts as heavy" list as plain data — the ONE list (#3552). Settings → Resources
 * shows it as the "default" entries, and the operator's edits (a {@link HeavyListOverride}) are
 * layered over it here; nothing else keeps a copy.
 * @returns {{ command: string, subcommands: string[] }[]} `subcommands: []` = heavy whatever the arguments
 */
export function heavyDefaults() {
  return [
    ...[...HEAVY_BINARIES].map((command) => ({ command, subcommands: [] })),
    ...[...HEAVY_SUBCOMMANDS].map(([command, subs]) => ({ command, subcommands: [...subs] })),
  ];
}

const HEAVY_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

/** The operator's edits read from the file `SHEPHERD_HEAVY_LIST_FILE` names, or null (unset,
 *  missing, malformed — the built-in list then applies unchanged). */
function readHeavyListOverride() {
  const path = process.env.SHEPHERD_HEAVY_LIST_FILE;
  if (!path) return null;
  const text = readSmallText(path);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The built-in list with `override` (`{ custom: {command, subcommands}[], disabled: string[] }`)
 *  applied: a disabled command drops out whole, a custom one replaces the rule for that command. Anything malformed in the override is ignored. */
function effectiveHeavy(override) {
  const binaries = new Set(HEAVY_BINARIES);
  const subs = new Map([...HEAVY_SUBCOMMANDS].map(([k, v]) => [k, new Set(v)]));
  if (!override || typeof override !== "object") return { binaries, subs, byName: true };
  const names = (list) =>
    Array.isArray(list) ? list.filter((x) => typeof x === "string" && HEAVY_NAME.test(x)) : [];
  const custom = Array.isArray(override.custom) ? override.custom : [];
  for (const entry of custom) {
    if (!entry || typeof entry.command !== "string" || !HEAVY_NAME.test(entry.command)) continue;
    const extra = names(entry.subcommands);
    if (extra.length === 0) {
      binaries.add(entry.command);
      subs.delete(entry.command);
    } else {
      binaries.delete(entry.command);
      subs.set(entry.command, new Set(extra));
    }
  }
  for (const command of names(override.disabled)) {
    binaries.delete(command);
    subs.delete(command);
  }
  return { binaries, subs, byName: true };
}

/** Package-manager flags that take a value; the cwd-moving ones relocate the script lookup. */
const PM_VALUE_FLAGS = new Set([
  "--cwd",
  "-C",
  "--dir",
  "--prefix",
  "--filter",
  "-F",
  "--workspace",
  "-w",
]);
const PM_CWD_FLAGS = new Set(["--cwd", "-C", "--dir", "--prefix"]);
/** Words in front of the real command that only wrap it: shell keywords, `env`, `timeout`… */
const SHELL_KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "do",
  "while",
  "until",
  "!",
  "{",
  "(",
  "time",
  "nohup",
  "exec",
]);

/** Read a small text file, or null (missing, too big, unreadable). */
function readSmallText(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    if (fstatSync(fd).size > MAX_SCRIPT_BYTES) return null;
    return readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The runner and the node to start it with, or null when the runner isn't reachable from here
 *  (e.g. a membrane spawned before the runner existed — then nothing is rewritten). */
function defaultHeavyRunner() {
  return existsSync(HEAVY_RUNNER) ? { node: process.execPath, script: HEAVY_RUNNER } : null;
}

/** Drop the wrappers in front of the command proper: assignments, shell keywords, `env [-u X]`,
 *  `cross-env`, `timeout [opts] DURATION`, `nice [-n N]`, `time -p`. */
function stripPrefixes(w) {
  let i = 0;
  const assignment = (x) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(x ?? "");
  for (;;) {
    const c = w[i];
    if (c === undefined) return [];
    if (assignment(c) || SHELL_KEYWORDS.has(c)) {
      i++;
      if (c === "time" && w[i] === "-p") i++;
      continue;
    }
    if (c === "env" || c === "cross-env") {
      i++;
      while (w[i] !== undefined && (w[i].startsWith("-") || assignment(w[i]))) {
        if (w[i] === "-u" || w[i] === "--unset") i++;
        i++;
      }
      continue;
    }
    if (c === "timeout") {
      i++;
      while (w[i]?.startsWith("-")) {
        if (["-s", "--signal", "-k", "--kill-after"].includes(w[i])) i++;
        i++;
      }
      i++; // the duration
      continue;
    }
    if (c === "nice") {
      i++;
      if (w[i] === "-n") i += 2;
      else if (/^-\d+$|^--adjustment=/.test(w[i] ?? "")) i++;
      continue;
    }
    return w.slice(i);
  }
}

/** The pre-push hook git would run for a push from `dir`, with the worktree root it runs in — or
 *  null (none, not executable, not a repo). husky's generated `.husky/_/pre-push` only starts the
 *  committed `.husky/pre-push`, so that one is named. */
function lookupPushHook(dir) {
  const args = ["rev-parse", "--show-toplevel", "--git-path", "hooks/pre-push"];
  const [root, hook] = commandText("git", args, dir, 2000)?.split("\n") ?? [];
  if (!root || !hook) return null;
  const path = resolve(dir, hook);
  try {
    accessSync(path, fsConstants.X_OK);
  } catch {
    return null; // git runs no hook here
  }
  const stub = basename(dirname(path)) === "_";
  return { path: stub ? resolve(dirname(path), "..", "pre-push") : path, root };
}

/** The nearest package.json at or above `dir`, parsed, with its directory — or null. */
function nearestPackageJson(dir, deps) {
  let d = dir;
  for (let n = 0; n < 12; n++) {
    const text = deps.readText(resolve(d, "package.json"));
    if (text !== null) {
      try {
        const pkg = JSON.parse(text);
        return pkg && typeof pkg === "object" ? { pkg, dir: d } : null;
      } catch {
        return null;
      }
    }
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
  return null;
}

/** Is package script `name` (looked up from `dir`) a heavy check? Follows its body. */
function heavyScript(name, dir, deps, depth, seen) {
  if (typeof dir !== "string" || !isAbsolute(dir)) {
    deps.onUnknownPath?.();
    return false;
  }
  const found = nearestPackageJson(dir, deps);
  const body = found?.pkg?.scripts?.[name];
  if (typeof body !== "string") return false;
  const key = `${found.dir}#${name}`;
  if (seen.has(key)) return false;
  seen.add(key);
  return heavyText(body, found.dir, deps, depth + 1, seen);
}

/** `cd "$(git rev-parse --show-toplevel)"`, optionally with a literal path below it. In a hook that
 *  is `deps.root`, where git starts it. */
const CD_TOPLEVEL =
  /^cd\s+(?:--\s+)?"?(?:\$\(git rev-parse --show-toplevel\)|`git rev-parse --show-toplevel`)"?(\/[\w./-]*)?"?$/;

/** Does any command position in `text` (a command line, script body or file) run a heavy check?
 *  Tracks `cd` like the deny rules do, so `cd ui && bun run check` resolves against `ui/`. */
function heavyText(text, cwd, deps, depth, seen) {
  if (depth > MAX_HEAVY_DEPTH) return false;
  let dir = cwd;
  for (const segment of segments(text)) {
    const w = words(segment);
    if (w[0] === "cd") {
      const target = w.slice(1).find((a) => !a.startsWith("-"));
      const inRoot = deps.root && CD_TOPLEVEL.exec(segment);
      if (inRoot) dir = resolve(deps.root, `.${inRoot[1] ?? ""}`);
      else dir = target ? (resolvePath(target, dir) ?? undefined) : undefined;
      if (dir === undefined) deps.onUnknownPath?.();
      continue;
    }
    if (heavySegment(segment, dir, deps, depth, seen)) return true;
  }
  return false;
}

/** One command position: a `<shell> -c '…'` script is read as text, anything else as words. */
function heavySegment(segment, cwd, deps, depth, seen) {
  const script = inlineShellScript(segment);
  if (script !== null) return heavyText(script, cwd, deps, depth + 1, seen);
  return heavyWords(words(segment), cwd, deps, depth, seen);
}

/** A script file's text without its full-line comments: an apostrophe in one (`CI's`) would
 *  otherwise read as an open quote and make the whole script unparseable. */
function withoutComments(text) {
  return text.replace(/^[ \t]*#.*$/gm, "");
}

/** Does this `git` invocation push through a pre-push hook that runs a heavy check? The hook is its
 *  own entry point, so it keeps the caller's depth; `seen` stops a hook that pushes again. */
function heavyPush(args, cwd, deps, depth, seen) {
  let dir = cwd;
  let i = 0;
  for (; args[i]?.startsWith("-"); i++) {
    const flag = args[i];
    // Another repository or another hooks directory than the lookup below would find.
    if (/^--(git-dir|work-tree)(=|$)/.test(flag)) return false;
    if (!GIT_GLOBAL_VALUE_FLAGS.has(flag)) continue;
    const value = args[++i];
    if (value === undefined) return false;
    if (flag === "-C") dir = resolvePath(value, dir) ?? undefined;
    if (flag === "-c" && /^core\.hookspath=/i.test(value)) return false;
  }
  if (args[i] !== "push" || args.includes("--no-verify", i)) return false;
  if (typeof dir !== "string" || !isAbsolute(dir)) return false;
  const hook = deps.pushHook(dir);
  if (!hook || seen.has(hook.path)) return false;
  seen.add(hook.path);
  const text = deps.readText(hook.path);
  const inHook = { ...deps, root: hook.root };
  return text !== null && heavyText(withoutComments(text), hook.root, inHook, depth, seen);
}

/** The script a package manager invocation runs, the command it executes, and where. */
function packageManagerTarget(cmd, args, cwd) {
  let dir = cwd;
  const ops = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (PM_VALUE_FLAGS.has(a)) {
      const value = args[++i];
      if (PM_CWD_FLAGS.has(a) && value !== undefined) dir = resolvePath(value, cwd) ?? undefined;
      continue;
    }
    if (a.startsWith("-")) continue;
    ops.push(a);
  }
  const [sub, ...rest] = ops;
  if (sub === undefined) return null;
  if (cmd === "bun" && sub === "test") return { heavy: true };
  const execs = cmd === "bun" ? ["x"] : cmd === "npm" ? ["exec"] : ["exec", "dlx"];
  if (execs.includes(sub)) return { exec: args.slice(args.indexOf(sub) + 1), dir };
  if (sub === "test" || sub === "t" || (cmd === "npm" && sub === "tst"))
    return { script: "test", dir };
  if (sub === "run" || sub === "run-script") return rest[0] ? { script: rest[0], dir } : null;
  // `bun <script>`, `pnpm <script>`, `yarn <script>` run a package script when one has that name.
  return cmd === "npm" ? null : { script: sub, dir };
}

/** Is this tokenized command a heavy check? `seen` guards script/file cycles. */
function heavyWords(w, cwd, deps, depth, seen) {
  if (depth > MAX_HEAVY_DEPTH) return false;
  const argv = stripPrefixes(w).map(unquote);
  if (argv.length === 0) return false;
  const [head, ...args] = argv;
  if (args.some((a) => a === "--help" || a === "-h" || a === "--version")) return false;
  const cmd = head.split("/").pop();
  if (deps.heavy.binaries.has(cmd)) return true;
  const subs = deps.heavy.subs.get(cmd);
  if (subs) {
    const sub = args.find((a) => !a.startsWith("-") && !a.startsWith("+"));
    return sub !== undefined && subs.has(sub);
  }
  if (cmd === "git") return heavyPush(args, cwd, deps, depth, seen);
  if (cmd === "npx" || cmd === "bunx" || cmd === "pnpx") {
    return heavyWords(
      args.filter((a) => !a.startsWith("-")),
      cwd,
      deps,
      depth + 1,
      seen,
    );
  }
  if (PACKAGE_MANAGERS.has(cmd)) {
    const target = packageManagerTarget(cmd, args, cwd);
    if (!target) return false;
    if (target.heavy) return true;
    if (target.exec) {
      const rest = target.exec.filter((a) => !a.startsWith("-"));
      return heavyWords(rest, target.dir, deps, depth + 1, seen);
    }
    const file = deps.heavy.byName ? resolvePath(target.script, target.dir) : null;
    if (cmd === "bun" && file?.endsWith(`/${PRE_PUSH_SCRIPT}`)) return true;
    return heavyScript(target.script, target.dir, deps, depth, seen);
  }
  // A shell script, run through a shell or by path: heavy when it is the repo's check or its own
  // commands are.
  const shell = INLINE_SHELLS.has(cmd);
  // An inline `-c` script the segment parse could not extract stays unread (fail open).
  if (shell && args.some((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a))) return false;
  const file = shell ? args.find((a) => !a.startsWith("-")) : head.includes("/") ? head : undefined;
  if (file === undefined) return false;
  const path = resolvePath(file, cwd);
  if (!path) {
    // A glob in command position is a `case` pattern (`refs/heads/*)`), not a script.
    if (shell || !/[*?]/.test(file)) deps.onUnknownPath?.();
    return false;
  }
  if (seen.has(path)) return false;
  seen.add(path);
  const text = deps.readText(path);
  if (text === null) return false;
  if (deps.heavy.byName && path.endsWith(`/${CHECK_SCRIPT}`)) return true;
  return heavyText(withoutComments(text), cwd, deps, depth + 1, seen);
}

/**
 * Is `command` a heavy check — tests, type checks, builds, or a push whose hook runs them? The single source of that decision:
 * the PreToolUse guard (Claude) and the PATH shims (Codex, scripts/slot-shim.mjs) both ask it.
 */
export function isHeavyCommand(command, cwd, deps = {}) {
  return heavyText(command, cwd, withHeavyList({ ...DEFAULT_DEPS, ...deps }), 0, new Set());
}

/**
 * Does hook script `text`, run from the worktree root `cwd`, start a test suite — directly, or through package scripts
 * and shell scripts? Readiness asks this of a repo's pre-push hook. Judged by content alone: the
 * by-name rules and the operator's heavy-list edits don't apply. Null: none found, but the script
 * moves to a directory or starts a script this parse can't name, so what runs there stayed unread.
 */
export function runsTestSuite(text, cwd, readText) {
  let unknownPath = false;
  const deps = {
    readText,
    pushHook: () => null,
    heavy: TEST_SUITES,
    root: cwd,
    onUnknownPath: () => {
      unknownPath = true;
    },
  };
  if (heavyText(withoutComments(text), cwd, deps, 0, new Set())) return true;
  return unknownPath ? null : false;
}

/** The settings files Claude Code loads for `cwd`: managed (with its drop-ins), user, and a
 *  project's own at or above it. Policy delivered another way (MDM, server) is not visible here. */
function settingsFiles(cwd) {
  const files = [
    resolve(process.env.CLAUDE_CONFIG_DIR || resolve(homedir(), ".claude"), "settings.json"),
  ];
  for (const dir of ["/etc/claude-code", "/Library/Application Support/ClaudeCode"]) {
    files.push(resolve(dir, "managed-settings.json"));
    const dropIns = resolve(dir, "managed-settings.d");
    if (existsSync(dropIns))
      for (const name of readdirSync(dropIns))
        if (name.endsWith(".json")) files.push(resolve(dropIns, name));
  }
  for (const start of [process.env.CLAUDE_PROJECT_DIR, cwd]) {
    if (!start || !isAbsolute(start)) continue;
    for (let dir = resolve(start); ; dir = dirname(dir)) {
      for (const name of ["settings.json", "settings.local.json"])
        files.push(resolve(dir, ".claude", name));
      if (dir === dirname(dir)) break;
    }
  }
  return files;
}

/** The Bash deny and ask patterns in one settings file; [] when there is no such file. Throws when
 *  it exists but can't be read or parsed. */
function bashRules(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return [];
    throw err;
  }
  const { deny, ask } = JSON.parse(text)?.permissions ?? {};
  return [deny, ask].flat().flatMap((r) => /^Bash\((.*)\)$/s.exec(r)?.[1] ?? []);
}

/** Can Bash rule `rule` match text inside this line? Only if the line holds every literal word of the
 *  rule, each ending where the rule's word does (`--force *` is not about `--force-with-lease`);
 *  a side touching `*` or `:` is open. A word with an escape is not compared: that only adds matches. */
function ruleMayMatch(rule, command) {
  return [...rule.matchAll(/[^\s*:]+/g)].every(({ 0: word, index }) => {
    if (word.includes("\\")) return true;
    const open = (c) => c === "*" || c === ":";
    const before = open(rule[index - 1]) ? "" : "(?<![\\w-])";
    const after = open(rule[index + word.length]) ? "" : "(?![\\w-])";
    const literal = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(before + literal + after).test(command);
  });
}

/** May a deny or ask rule from the loaded settings be about a command in this line? Also yes when a
 *  settings file can't be read: a false hit only skips the slot. */
function lookupSettingsRule(command, cwd) {
  try {
    return settingsFiles(cwd)
      .flatMap(bashRules)
      .some((rule) => ruleMayMatch(rule, command));
  } catch {
    return true;
  }
}

/** Could a permission deny rule (AGENT_MERGE_DENY, PROBE_DENY) match part of this line? Those rules
 *  read the command text, which a rewrite hides inside a quoted runner argument. A plain text test
 *  on purpose: a parse could miss a shape the rules match, and a false hit only skips the slot.
 *  Every merge rule names `gh` plus merge or review; a probe's rules name git or gh. */
function mayBeDenied(command, probe) {
  if (probe) return /\b(?:git|gh)\b/.test(command);
  return /\bgh\b/.test(command) && /merge|review/i.test(command);
}

/**
 * The rewrite that routes a heavy check through the host-wide slot (#3181), or null. The whole
 * command line is wrapped (one compound command holds the slot as one job); an already-wrapped
 * command, one with no reachable runner, or one a deny rule may match is left alone.
 */
function heavyRewrite(input, command, eventCwd, deps) {
  if (command.includes("heavy-slot.mjs") || mayBeDenied(command, deps.probe)) return null;
  const cwd = typeof eventCwd === "string" ? eventCwd : undefined;
  if (!isHeavyCommand(command, cwd, deps)) return null;
  if (deps.settingsRule(command, cwd)) return null;
  const runner = deps.heavyRunner();
  if (!runner) return null;
  const q = (x) => `'${x.replaceAll("'", `'\\''`)}'`;
  return {
    updatedInput: { ...input, command: `${q(runner.node)} ${q(runner.script)} -- ${q(command)}` },
  };
}

/**
 * Decide what to do about one `PreToolUse` event. Returns `null` for "no opinion" (the normal
 * permission flow applies), or the `hookSpecificOutput` payload minus its `hookEventName`.
 *
 * `event` is the raw hook body. `deps` is the ONLY environment this touches — injected so the rules
 * stay pure and testable: `isTmpfs` (default {@link isTmpfsPath}, which asks the kernel), and the
 * `runInfo` / `prHead` / `currentBranch` / `defaultBranch` lookups (default: one `gh` / `git` call
 * each, null on any failure) that only a literal-id `gh run watch` or a `gh event listen` on a PR URL
 * consults.
 */
export function decideToolGuard(event, deps = {}) {
  if (!event || typeof event !== "object") return null;
  if (event.tool_name !== "Bash") return null;
  const input = event.tool_input;
  if (!input || typeof input !== "object") return null;
  const command = typeof input.command === "string" ? input.command : "";
  if (!command.trim()) return null;

  const decided = denyFor(command, event.cwd, { ...DEFAULT_DEPS, ...deps });
  if (decided?.permissionDecision) return decided;
  if (runsUncheckableInlineShell(command)) {
    return { permissionDecision: "deny", permissionDecisionReason: INLINE_SHELL_REASON };
  }
  const heavy = heavyRewrite(input, command, event.cwd, { ...DEFAULT_DEPS, ...deps });
  // The one note the call earns also rides on a rewrite: `git push && gh pr create` may be both.
  const note = decided ?? contextFor(input, command, deps);
  return heavy ? { ...heavy, ...note } : note;
}

/** The guidance to inject for a call no rule denied, or null. At most one note, first match wins. */
function contextFor(input, command, deps) {
  if (opensPullRequest(command)) return { additionalContext: PR_CREATE_CONTEXT };
  if (pushesBranch(command)) return { additionalContext: PUSH_CONTEXT };
  if (!deps.ciWatchAllowed && readsCi(command)) return { additionalContext: CI_POLL_CONTEXT };
  if (isBackgrounded(input, command)) return { additionalContext: BACKGROUND_CONTEXT };
  return null;
}

/** True when any segment of `command` is a `<shell> -c` script Claude Code cannot check. */
function runsUncheckableInlineShell(command) {
  return segments(command).some((segment) => {
    const script = inlineShellScript(segment);
    return script !== null && unresolvableInlineScript(script);
  });
}

/** `gh api` flags that consume the following word — mirrors `API_VALUE_FLAGS` in
 *  src/forge/rate-limit.ts, which this plain .mjs cannot import. */
const GH_API_VALUE_FLAGS = new Set([
  "-X",
  "--method",
  "-f",
  "--raw-field",
  "-F",
  "--field",
  "-H",
  "--header",
  "-q",
  "--jq",
  "-t",
  "--template",
  "--input",
  "--hostname",
  "--cache",
  "-p",
  "--preview",
]);

/** The endpoint of a `gh api` invocation (first positional after `api`, flag values skipped), or
 *  null when the words are not one. */
function ghApiEndpoint(w) {
  if (w[0] !== "gh" || w[1] !== "api") return null;
  for (let i = 2; i < w.length; i++) {
    if (GH_API_VALUE_FLAGS.has(w[i])) i++;
    else if (!w[i].startsWith("-")) return unquote(w[i]);
  }
  return null;
}

/** True when a segment's words run `gh api rate_limit`. */
function readsRateLimit(w) {
  const endpoint = ghApiEndpoint(w);
  return endpoint === "rate_limit" || endpoint === "/rate_limit";
}

/** Shell keywords that can precede a command in a polling loop (`until gh pr checks 1; do …`). */
const LOOP_KEYWORDS = new Set(["while", "until", "do", "then", "if", "!"]);

/** A segment's `gh` words with leading loop keywords dropped, or null when it isn't `gh`. */
function ghWords(segment) {
  const w = words(segment);
  let i = 0;
  while (i < w.length && LOOP_KEYWORDS.has(w[i])) i++;
  return w[i] === "gh" ? w.slice(i) : null;
}

/** The `gh` subcommand pair (`["pr", "checks"]`) — the first two non-flag words. */
function ghSubcommand(w) {
  return w
    .slice(1)
    .filter((a) => !a.startsWith("-"))
    .slice(0, 2)
    .join(" ");
}

const CI_WATCH_DENIAL = { permissionDecision: "deny", permissionDecisionReason: CI_WATCH_REASON };

/** Workflow events whose runs ARE a PR's checks. Shepherd tracks only the session's own PR (head ==
 *  session branch); a repair session pushing to another PR's head has none (`pr: null`). */
const PR_CI_EVENTS = new Set(["pull_request", "pull_request_target"]);

/** `gh run watch` flags that consume the following word. */
const RUN_WATCH_VALUE_FLAGS = new Set(["-i", "--interval", "-R", "--repo"]);

/** The run id, `-R/--repo` and `-i/--interval` of `gh run watch` words (null when absent). */
function runWatchArgs(w) {
  const out = { id: null, repo: null, interval: null };
  const set = (flag, value) => {
    if (flag === "-R" || flag === "--repo") out.repo = unquote(value ?? "");
    else out.interval = Number(unquote(value ?? ""));
  };
  for (let i = w.indexOf("watch") + 1; i < w.length; i++) {
    const a = w[i];
    const eq = /^(--interval|--repo)=(.*)$/.exec(a);
    if (eq) set(eq[1], eq[2]);
    else if (RUN_WATCH_VALUE_FLAGS.has(a)) set(a, w[++i]);
    else if (!a.startsWith("-")) out.id ??= unquote(a);
  }
  return out;
}

/** True when `run` is the session's own PR CI: a merge-queue run, a PR-event run whose head is the
 *  session's branch (unknown branch → own, as before), or a `push` run on the session's branch when
 *  that branch is not the default branch (a push to the default branch has no PR). A PR run on
 *  another head is a PR Shepherd doesn't track for this session, so nothing would steer it. An
 *  unknown run, or an unknown branch for a push run, reads as untracked — fail open. */
function isPrCiRun(run, cwd, deps) {
  if (!run) return false;
  if (run.event === "merge_group") return true;
  if (PR_CI_EVENTS.has(run.event)) {
    const branch = deps.currentBranch(cwd);
    return !branch || branch === run.headBranch;
  }
  if (run.event !== "push") return false;
  const branch = deps.currentBranch(cwd);
  if (!branch || branch !== run.headBranch) return false;
  const base = deps.defaultBranch(cwd);
  return base !== null && base !== branch;
}

/** The PR a `gh event listen --resource <url>` names (web or REST URL), or null when there is none
 *  to read (`--subscription`, `$URL`, no target, another kind of URL). */
function listenTarget(w) {
  let url = "";
  for (let i = 0; i < w.length; i++) {
    if (w[i] === "--resource") url = unquote(w[++i] ?? "");
    else if (w[i].startsWith("--resource=")) url = unquote(w[i].slice("--resource=".length));
  }
  const m =
    /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#]|$)/i.exec(url) ??
    /^https:\/\/api\.github\.com\/repos\/([\w.-]+\/[\w.-]+)\/pulls\/(\d+)\/?$/i.exec(url);
  return m && { repo: `github.com/${m[1]}`, number: m[2] };
}

/** The decision for `gh event listen` (#4704): denied on the session's own PR and on a target it
 *  can't tie to a PR, `null` (allowed) on any other PR and in a merge train session. No interval
 *  hint: a listener doesn't poll. */
function eventListenDecision(w, cwd, deps) {
  if (deps.ciWatchAllowed) return null;
  const pr = listenTarget(w);
  if (!pr) return CI_WATCH_DENIAL;
  const headBranch = deps.prHead(pr.number, pr.repo, cwd);
  const run = headBranch ? { event: "pull_request", headBranch } : null;
  return isPrCiRun(run, cwd, deps) ? CI_WATCH_DENIAL : null;
}

/**
 * The decision for a CI watcher (#2852): deny `gh pr checks --watch`, and deny `gh run watch` of the
 * session's own PR CI or of a run it can't name (no id, or `$ID`). A run Shepherd doesn't track (a
 * deploy, a release, `workflow_dispatch`, another branch's PR) is allowed, with a hint unless it
 * already polls ≥ 30 s. `gh event listen` is decided by {@link eventListenDecision}.
 * Returns `undefined` when `w` is no watcher, `null` for an allowed watch that needs no hint.
 *
 * `deps.ciWatchAllowed` marks a merge train session, which Shepherd doesn't steer about the CI of
 * the PRs it lands: every watcher is allowed there, with no lookup.
 */
function ciWatchDecision(w, cwd, deps) {
  const sub = ghSubcommand(w);
  if (sub === "event listen") return eventListenDecision(w, cwd, deps);
  if (sub !== "run watch" && !(sub === "pr checks" && w.some((a) => /^--watch(=|$)/.test(a))))
    return undefined;
  const { id, repo, interval } = runWatchArgs(w);
  if (deps.ciWatchAllowed)
    return interval >= 30 ? null : { additionalContext: TRAIN_WATCH_CONTEXT };
  if (sub === "pr checks") return CI_WATCH_DENIAL;
  if (!id || !/^\d+$/.test(id)) return CI_WATCH_DENIAL;
  if (isPrCiRun(deps.runInfo(id, repo, cwd), cwd, deps)) return CI_WATCH_DENIAL;
  return interval >= 30 ? null : { additionalContext: DEPLOY_WATCH_CONTEXT };
}

/** stdout of `cmd args` in `cwd`, trimmed, or null on any failure (non-zero exit, timeout, spawn). */
function commandText(cmd, args, cwd, timeout) {
  try {
    const r = spawnSync(cmd, args, {
      cwd,
      timeout,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return r.status === 0 ? r.stdout.trim() : null;
  } catch {
    return null;
  }
}

/** `gh run view <id> --json event,headBranch` → `{ event, headBranch }`, or null on any failure. A
 *  repo that isn't a plain `[host/]owner/repo` is never passed to gh (no flag injection). */
function lookupRun(id, repo, cwd) {
  if (repo && !/^[\w.-]+(\/[\w.-]+){1,2}$/.test(repo)) return null;
  const args = ["run", "view", id, "--json", "event,headBranch", ...(repo ? ["-R", repo] : [])];
  try {
    const run = JSON.parse(commandText("gh", args, cwd, 5000) ?? "null");
    return typeof run?.event === "string" ? { event: run.event, headBranch: run.headBranch } : null;
  } catch {
    return null;
  }
}

/** The head branch of PR `number` in `repo`, or null on any failure. */
function lookupPrHead(number, repo, cwd) {
  const args = ["pr", "view", number, "-R", repo, "--json", "headRefName", "--jq", ".headRefName"];
  return commandText("gh", args, cwd, 5000) || null;
}

/** The real lookups behind the injectable deps (the hook's budget is 10 s, src/tool-guard-hook.ts). */
const DEFAULT_DEPS = {
  isTmpfs: (path) => isTmpfsPath(path),
  runInfo: lookupRun,
  prHead: lookupPrHead,
  currentBranch: (cwd) => commandText("git", ["rev-parse", "--abbrev-ref", "HEAD"], cwd, 2000),
  defaultBranch: (cwd) =>
    commandText("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], cwd, 2000)?.replace(
      /^origin\//,
      "",
    ) ?? null,
  readText: readSmallText,
  pushHook: lookupPushHook,
  settingsRule: lookupSettingsRule,
  heavyRunner: defaultHeavyRunner,
  heavyList: readHeavyListOverride,
};

/** `deps` with the effective heavy list resolved once, so a command line's every segment sees the
 *  same list (and the override file is read once per decision, not once per word). */
function withHeavyList(deps) {
  return deps.heavy ? deps : { ...deps, heavy: effectiveHeavy(deps.heavyList()) };
}

/** True when any segment does a one-shot CI read: `gh pr checks`, `gh run view` without its logs,
 *  or a check-runs / check-suites API call (#2852). */
function readsCi(command) {
  return segments(command).some((segment) => {
    const w = ghWords(segment);
    if (!w) return false;
    const sub = ghSubcommand(w);
    if (sub === "pr checks") return true;
    if (sub === "run view") return !w.some((a) => /^--log(-failed)?(=|$)/.test(a));
    return /\/check-(runs|suites)\b/.test(ghApiEndpoint(w) ?? "");
  });
}

/** True when any segment of `command` opens a pull request. */
function opensPullRequest(command) {
  return segments(command).some((segment) => {
    const w = words(segment);
    if (w[0] !== "gh") return false;
    const operands = w.slice(1).filter((a) => !a.startsWith("-"));
    return operands[0] === "pr" && operands[1] === "create";
  });
}

/** True when any segment of `command` runs `git push`. */
function pushesBranch(command) {
  return segments(command).some((segment) => {
    const w = words(segment);
    return w[0] === "git" && gitOperands(w.slice(1))[0] === "push";
  });
}

/** True when the call detaches a process: the explicit tool flag, or a trailing `&` (but not the
 *  `&&` operator, which `segments` has already split on). */
function isBackgrounded(input, command) {
  return input.run_in_background === true || /(^|[^&])&\s*$/.test(command.trim());
}

/** The denial rules — the two hazards this guard exists to stop, plus the misreporting
 *  `gh api rate_limit` (#2860) and CI watchers (#2852). `null` = nothing recognized; a context-only
 *  decision = an allowed deploy-run watch that should poll slower, and no later segment denied. */
function denyFor(command, eventCwd, deps) {
  const { isTmpfs } = deps;
  let cwd = typeof eventCwd === "string" ? eventCwd : undefined;
  let watchHint = null;

  for (const segment of segments(command)) {
    const w = words(segment);
    if (w.length === 0) continue;
    const [cmd, ...args] = w;

    // `cd <path>` moves the effective directory for every LATER segment of the same command line.
    // An UNRESOLVABLE target (`~/repo`, `$VAR`, `$(…)`) drops the claim entirely rather than
    // keeping the previous cwd: the shell has moved somewhere this parse cannot name, so judging a
    // later install against the OLD directory would deny a legitimate `cd ~/repo && bun install`
    // whenever the starting cwd happened to be a tmpfs — and name the stale path as the reason.
    // `cd` with no operand is `cd $HOME`, equally unknowable here.
    if (cmd === "cd") {
      const target = args.find((a) => !a.startsWith("-"));
      cwd = target ? (resolvePath(target, cwd) ?? undefined) : undefined;
      continue;
    }

    if (readsRateLimit(w)) {
      return { permissionDecision: "deny", permissionDecisionReason: RATE_LIMIT_REASON };
    }
    const gh = ghWords(segment);
    const watch = gh ? ciWatchDecision(gh, cwd, deps) : undefined;
    if (watch?.permissionDecision) return watch;
    watchHint ??= watch ?? null;

    if (cmd === "git") {
      const sub = gitOperands(args);
      if (sub[0] === "stash" && stashTouchesSharedStack(sub.slice(1))) {
        return { permissionDecision: "deny", permissionDecisionReason: STASH_REASON };
      }
      if (sub[0] === "worktree" && sub[1] === "add") {
        // EVERY operand after `add`, not just the first: a flag's VALUE survives the flag filter
        // (`git worktree add -b feat /tmp/x` leaves `feat` in front of the real path), so checking
        // only sub[2] would miss the hazard. A branch name never resolves under a tmpfs root
        // unless the cwd already is one — which is itself the condition being denied.
        for (const operand of sub.slice(2)) {
          const path = resolvePath(operand, cwd);
          if (path && isTmpfs(path)) {
            return {
              permissionDecision: "deny",
              permissionDecisionReason: worktreeTmpfsReason(path),
            };
          }
        }
      }
      continue;
    }

    if (PACKAGE_MANAGERS.has(cmd)) {
      const sub = args.filter((a) => !a.startsWith("-"));
      const installs = sub.length === 0 ? cmd === "yarn" : INSTALL_SUBCOMMANDS.has(sub[0]);
      if (installs && typeof cwd === "string" && isAbsolute(cwd) && isTmpfs(cwd)) {
        return { permissionDecision: "deny", permissionDecisionReason: installTmpfsReason(cwd) };
      }
    }
  }
  return watchHint;
}

/**
 * The script a `<shell> -c` segment runs, or `null`. Only a single- or double-quoted script
 * directly after a short-flag cluster containing `c` (`-c`, `-lc`, `-ec`) is read; anything else
 * is no opinion (fail open).
 */
function inlineShellScript(segment) {
  const w = words(segment);
  if (w.length === 0 || !INLINE_SHELLS.has(w[0].split("/").pop())) return null;
  const m = /\s-[A-Za-z]*c[A-Za-z]*\s+(?:'([^']*)'|"((?:[^"\\]|\\.)*)")/.exec(segment);
  if (!m) return null;
  return m[1] ?? m[2].replace(/\\(.)/g, "$1");
}

/** True when `script` has the shape Claude Code's inline-shell check cannot resolve: a command
 *  position starting with `$` AND a brace pattern with a comma or a `..` range. */
function unresolvableInlineScript(script) {
  return (
    /\{[^{}]*(?:,|\.\.)[^{}]*\}/.test(script) &&
    segments(script).some((s) => words(s)[0]?.startsWith("$"))
  );
}

/** Wrap a decision in the `hookSpecificOutput` envelope Claude Code reads, or `null` for silence. */
export function hookOutput(decision) {
  if (!decision) return null;
  return { hookSpecificOutput: { hookEventName: "PreToolUse", ...decision } };
}

/** Read all of stdin as text (the hook body arrives there). */
function readStdin() {
  return new Promise((done) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (buf += c));
    process.stdin.on("end", () => done(buf));
    process.stdin.on("error", () => done(""));
  });
}

/** CLI entry: body on stdin, decision on stdout, always exit 0 (a non-zero exit would surface as a
 *  hook error to the agent; silence is the correct "no opinion" signal). */
async function main() {
  // The hook command names the operator's heavy-list file (the sandbox clears the environment).
  const at = process.argv.indexOf("--heavy-list");
  if (at > 0 && process.argv[at + 1]) process.env.SHEPHERD_HEAVY_LIST_FILE = process.argv[at + 1];
  let out = null;
  try {
    const ciWatchAllowed = process.argv.includes("--ci-watch-allowed");
    const probe = process.argv.includes("--probe");
    out = hookOutput(decideToolGuard(JSON.parse(await readStdin()), { ciWatchAllowed, probe }));
  } catch {
    out = null; // fail open on malformed input — never block on a parse error
  }
  if (out) process.stdout.write(JSON.stringify(out));
}

/**
 * Is this module the process entry point (i.e. run as the hook command, not imported)?
 *
 * `realpathSync(argv[1])`, not a bare `resolve` — Node realpath-resolves the ENTRY module behind
 * `import.meta.url` (`--preserve-symlinks-main` defaults off) but leaves argv[1] merely resolved, so
 * ANY symlinked path component makes a bare compare false. Getting this wrong is silent and severe
 * here: `main()` would never run, the hook would emit nothing, and every `git stash` / tmpfs install
 * would be ALLOWED — while composeSystemPromptBlocks has already dropped both hazard notices from
 * the prompt on the strength of this guard existing. Verified: invoking this file through a
 * symlinked directory emitted nothing before this fix. Same idiom (and same reasoning) as
 * `isMainModule` in scripts/check-model-mirror.mjs; `fileURLToPath` rather than a `file://` concat
 * because `import.meta.url` is percent-encoded.
 */
function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === fileURLToPath(import.meta.url);
  } catch {
    // argv[1] isn't a resolvable path (eval / bundler harness) → not the CLI entry.
    return false;
  }
}

if (isMainModule()) {
  await main();
}
