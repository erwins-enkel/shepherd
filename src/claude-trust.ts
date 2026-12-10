/**
 * Read/seed Claude Code's per-folder trust flag (`hasTrustDialogAccepted`) in the
 * `.claude.json` config file, so an ephemeral spawn (the /usage probe) doesn't wedge
 * on the "Do you trust the files in this folder?" dialog. `--dangerously-skip-permissions`
 * does NOT suppress that dialog, and no flag/env skips it — pre-seeding the flag is the
 * only unattended path (#1075). Also strips project settings from throwaway reviewer and
 * doc-agent checkouts ({@link stripProjectSettings}, #4439/#4440) — the other half of keeping
 * them dialog-free.
 *
 * Pure + injectable: every function takes explicit paths so the caller resolves the
 * config-dir target once and tests never touch a real `$HOME`.
 */

import { randomUUID } from "node:crypto";
import { lstat, readFile, writeFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";

/** Claude's unshortened project directory encoding: every non-ASCII-alphanumeric character → `-`. */
export function dashify(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/**
 * The `.claude.json` file Claude Code actually reads, mirroring the sandbox.ts:404 rule:
 *  - DEFAULT config dir (`${home}/.claude`) → `$HOME/.claude.json` (a SIBLING of `~/.claude`).
 *  - CUSTOM `CLAUDE_CONFIG_DIR` (anything else) → `${claudeDir}/.claude.json` (INSIDE it).
 *
 * Hardcoding `$HOME/.claude.json` would target the wrong file on a custom-config-dir
 * install: the seed would miss (dialog still fires) and the read would always report
 * untrusted (spurious rewrite every run). Pass `config.claudeDir` here.
 */
export function claudeConfigPath(home: string, claudeDir: string): string {
  return claudeDir === `${home}/.claude`
    ? join(home, ".claude.json")
    : join(claudeDir, ".claude.json");
}

/**
 * True iff `configPath`'s JSON records `projects[dir].hasTrustDialogAccepted === true`.
 * Any failure (missing file, malformed JSON, unreadable) → `false` — treat "can't
 * confirm trusted" as untrusted so the caller seeds it.
 */
export async function readRepoRootTrusted(configPath: string, dir: string): Promise<boolean> {
  try {
    const j = JSON.parse(await readFile(configPath, "utf8"));
    return j?.projects?.[dir]?.hasTrustDialogAccepted === true;
  } catch {
    return false;
  }
}

/**
 * Seed `projects[dir].hasTrustDialogAccepted = true` in `configPath`, PRESERVING every
 * other field. Writes unconditionally — the caller gates on {@link readRepoRootTrusted}
 * so this only runs when actually untrusted (one write per dir, ever).
 *
 * Whole-file read-modify-write via a temp file + atomic rename: the file is never left
 * torn, but Claude writes this file frequently (onboarding/project state), so a stale
 * read + our rename can CLOBBER concurrent Claude state written between them
 * (last-writer-wins). Accepted given the read-gate's rarity and the sub-ms window.
 *
 * The temp file is created exclusively under a random name with owner-only permissions:
 * the rename gives the config the temp file's mode, and the config holds account state.
 *
 * Emits COMPACT JSON (no pretty-print) to match Claude's on-disk format and avoid
 * reflowing a possibly-large file.
 */
export async function trustRepoRoot(configPath: string, dir: string): Promise<void> {
  let j: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(await readFile(configPath, "utf8"));
    if (parsed && typeof parsed === "object") j = parsed as Record<string, unknown>;
  } catch {
    // Missing or malformed → start from an empty config; Claude tolerates a minimal file.
    j = {};
  }
  const projects = (j.projects && typeof j.projects === "object" ? j.projects : {}) as Record<
    string,
    Record<string, unknown>
  >;
  const entry = projects[dir] && typeof projects[dir] === "object" ? projects[dir] : {};
  entry.hasTrustDialogAccepted = true;
  projects[dir] = entry;
  j.projects = projects;

  const tmp = `${configPath}.tmp.${randomUUID()}`;
  try {
    await writeFile(tmp, JSON.stringify(j), { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(tmp, configPath);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/**
 * Read-gated {@link trustRepoRoot}: seed the flag only when it is not already set, so a repeat
 * spawn in an already-trusted dir costs one read and no write. The pairing is what every caller
 * wants; having it in one place keeps the gate from drifting between them.
 */
export async function ensureRepoRootTrusted(configPath: string, dir: string): Promise<void> {
  if (!(await readRepoRootTrusted(configPath, dir))) await trustRepoRoot(configPath, dir);
}

/**
 * Remove the project settings files (`.claude/settings.json`, `.claude/settings.local.json`) from a
 * throwaway reviewer or doc-agent checkout (#4439/#4440). A PR can ship permission rules there;
 * Claude Code 2.1.337+ then wants explicit trust on the REPOSITORY ROOT (a dialog no one answers
 * on an unattended pane), and once trusted those rules widen the role's `--allowedTools`. Without the files the per-checkout
 * trust seed suffices and no PR-authored rule reaches the role.
 *
 * Never follows a symlink: a non-directory `.claude` (symlink included) is unlinked itself, and
 * `rm` on the final component removes a symlinked settings file, not its target.
 */
export async function stripProjectSettings(dir: string): Promise<void> {
  const claude = join(dir, ".claude");
  let st;
  try {
    st = await lstat(claude);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return; // no .claude → nothing to strip
    throw err;
  }
  if (!st.isDirectory()) {
    await rm(claude, { force: true });
    return;
  }
  for (const name of ["settings.json", "settings.local.json"]) {
    await rm(join(claude, name), { recursive: true, force: true });
  }
}
