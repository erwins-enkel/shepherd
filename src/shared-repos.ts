/**
 * Read-only access to other GitHub repos for sandboxed task sessions in GitHub App mode.
 *
 * The session's own App token covers only its own repo, and one installation token can't span
 * accounts. So every shared repo — listed on the session's repo (`RepoConfig.sharedRepos`) or
 * granted to the session (`sessions.sharedRepoGrantsJson`) — gets its own read-only token in a
 * per-session dir that the membrane binds read-only AS A DIRECTORY: a repo granted later shows up
 * in a running session. The dir holds
 *
 * - `tokens/<owner>@<name>` (lowercased): the token, read by `scripts/gh-shared-shim.sh` and by
 * - `gitconfig`: one credential helper per shared repo plus ssh→https rewrites, included at command
 *   scope (`GIT_CONFIG_COUNT`), the only scope the host's own `helper =` reset can't wipe.
 *
 * {@link SharedRepoSync} keeps the dir current; `GhHostsRefresher` drives it.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GithubAppConfigError, type AgentGhAppTokenSource } from "./agent-gh-app";
import { parseGithubSlug, parseRemote, type GithubRepo } from "./forge/remote";
import { GH_TOKEN_RE, keepTokenThroughFailure, membraneStateDir } from "./membrane-state";

/** Most repos one repo's list may name: each is a token minted per live session. */
export const MAX_SHARED_REPOS = 20;

/** `owner/name` from a slug, a github.com URL or an ssh remote; null for anything else. */
export function normalizeSharedRepo(raw: string): string | null {
  const text = raw.trim();
  const isRemote = text.includes("://") || text.includes("@");
  const remote = parseRemote(isRemote ? text : `https://github.com/${text}`);
  if (remote?.host.toLowerCase() !== "github.com") return null;
  const repo = parseGithubSlug(remote.slug);
  return repo ? sharedRepoSlug(repo) : null;
}

export const sharedRepoSlug = (repo: GithubRepo): string => `${repo.owner}/${repo.name}`;

/** GitHub names are case-insensitive. */
export const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export interface SharedRepoEntry {
  repo: string;
  /** `repo`: on the project's list; `session`: granted to this session only. */
  source: "repo" | "session";
}

/** What a session may read beyond its `own` repo: the project's list, then its session grants. */
export function effectiveSharedRepos(
  own: string | null,
  configured: readonly string[],
  granted: readonly string[],
): SharedRepoEntry[] {
  const out: SharedRepoEntry[] = [];
  const add = (source: SharedRepoEntry["source"]) => (repo: string) => {
    if (own !== null && sameRepo(repo, own)) return;
    if (!out.some((e) => sameRepo(e.repo, repo))) out.push({ repo, source });
  };
  configured.forEach(add("repo"));
  granted.forEach(add("session"));
  return out;
}

const DIR_NAME = "session.shared-repos";
/** `@` is in neither GitHub alphabet, so the file name is unambiguous. */
const tokenFileName = (repo: string) => repo.toLowerCase().replace("/", "@");

/** The session's shared-repos dir; it exists only once a spawn prepared it. */
export function sharedReposDir(sessionId: string): string {
  return join(membraneStateDir(sessionId), DIR_NAME);
}

/** The git config for `repos`: their https credential comes from the token file, and ssh remotes
 *  (no keys inside a membrane) go over https. Slugs are `[A-Za-z0-9._/-]`, safe to embed. */
export function sharedReposGitConfig(repos: readonly string[]): string {
  return repos
    .map((repo) => {
      const helper =
        `!f() { [ \\"$1\\" = get ] || exit 0; ` +
        `t=$(cat \\"$SHEPHERD_SHARED_REPOS_DIR/tokens/${tokenFileName(repo)}\\") || exit 0; ` +
        `echo username=x-access-token; echo \\"password=$t\\"; }; f`;
      const url = `https://github.com/${repo}`;
      const credential = (u: string) => `[credential "${u}"]\n\thelper =\n\thelper = "${helper}"\n`;
      return (
        credential(url) +
        credential(`${url}.git`) +
        `[url "${url}"]\n` +
        `\tinsteadOf = git@github.com:${repo}\n` +
        `\tinsteadOf = ssh://git@github.com/${repo}\n`
      );
    })
    .join("");
}

export interface SharedRepoTarget {
  sessionId: string;
  repoPath: string;
}

export interface SharedRepoStatus extends SharedRepoEntry {
  status: "ready" | "unavailable";
  reason?: string;
}

export interface SharedRepoSyncDeps {
  source: Pick<AgentGhAppTokenSource, "sharedToken" | "releaseSession">;
  /** The repos `target` may read right now ({@link effectiveSharedRepos}), without its `own`. */
  entries: (target: SharedRepoTarget, own: string | null) => SharedRepoEntry[];
  /** The repo behind the session's `origin`; null when unknown. Asked once per sync. */
  ownRepo: (repoPath: string) => Promise<string | null>;
  /** During every sync: the repos whose token is in place. */
  onReady?: (sessionId: string, repos: string[]) => void;
  /** During a sync that finds repos no longer shared: exactly those. */
  onRemoved?: (sessionId: string, repos: string[]) => void;
  /** default `Date.now`. */
  now?: () => number;
}

interface RepoState {
  /** Expiry of the token this process wrote; null when the file holds none it can vouch for. */
  expiresAt: number | null;
  failure: string | null;
}

/** tmp + rename: the dir is bound, so a reader sees the old or the new file, never a partial one. */
async function writeAtomic(file: string, content: string): Promise<void> {
  const tmp = `${file}.tmp.${randomUUID()}`;
  await writeFile(tmp, content, { mode: 0o600 });
  await rename(tmp, file);
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Keeps each session's shared-repos dir matching its {@link SharedRepoSyncDeps.entries}. One repo's
 * failure never affects another. Same policy as the own-repo token: an unusable App config drops
 * that repo's token at once, a transient failure keeps a token that is still valid.
 */
export class SharedRepoSync {
  private readonly states = new Map<string, Map<string, RepoState>>();
  /** Each session's own repo as of its last sync, so {@link status} needs no git call. */
  private readonly own = new Map<string, string>();
  /** Per-session tail, so two syncs of one session never interleave. */
  private readonly chains = new Map<string, Promise<void>>();

  constructor(private readonly deps: SharedRepoSyncDeps) {}

  /** Create the dir for a spawn and fill it; returns the path to bind. */
  async prepare(target: SharedRepoTarget): Promise<string> {
    const dir = sharedReposDir(target.sessionId);
    await mkdir(join(dir, "tokens"), { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    await this.sync(target);
    return dir;
  }

  /** Bring the session's dir up to date. A no-op without a dir (a spawn from before this feature,
   *  or a torn-down session). Never throws. */
  sync(target: SharedRepoTarget): Promise<void> {
    const { sessionId } = target;
    const run = () =>
      this.syncNow(target).catch((err: unknown) =>
        console.warn(`[shared-repos] ${sessionId}: sync failed: ${messageOf(err)}`),
      );
    const next = (this.chains.get(sessionId) ?? Promise.resolve()).then(run);
    this.chains.set(sessionId, next);
    return next;
  }

  /** Session teardown: wait out a running sync and drop its state. The caller then releases the
   *  session's tokens and removes the dir with the membrane state. */
  async forget(sessionId: string): Promise<void> {
    await this.chains.get(sessionId);
    this.chains.delete(sessionId);
    this.states.delete(sessionId);
    this.own.delete(sessionId);
  }

  /** Can the running membrane receive repos at all? */
  isPrepared(sessionId: string): boolean {
    return existsSync(sharedReposDir(sessionId));
  }

  /** Each repo the session may read and whether its token is in place. */
  status(target: SharedRepoTarget): SharedRepoStatus[] {
    const state = this.states.get(target.sessionId);
    const own = this.own.get(target.sessionId) ?? null;
    return this.deps.entries(target, own).map((entry) => {
      const s = state?.get(entry.repo.toLowerCase());
      if (s && s.expiresAt !== null) return { ...entry, status: "ready" };
      return { ...entry, status: "unavailable", reason: s?.failure ?? "not synced yet" };
    });
  }

  /** {@link SharedRepoSyncDeps.entries}, asking for the own repo only when something is shared. A
   *  failed lookup keeps the last known one. */
  private async wantedRepos(target: SharedRepoTarget): Promise<string[]> {
    const { sessionId, repoPath } = target;
    if (this.deps.entries(target, null).length === 0) return [];
    const found = await this.deps.ownRepo(repoPath);
    if (found) this.own.set(sessionId, found);
    return this.deps.entries(target, this.own.get(sessionId) ?? null).map((e) => e.repo);
  }

  private async syncNow(target: SharedRepoTarget): Promise<void> {
    const { sessionId } = target;
    const dir = sharedReposDir(sessionId);
    if (!existsSync(dir)) return;
    const tokens = join(dir, "tokens");
    const wanted = await this.wantedRepos(target);
    const before = this.states.get(sessionId);
    const removed = await this.removedRepos(wanted, before, tokens);
    if (removed.length > 0) this.deps.onRemoved?.(sessionId, removed);
    const state = new Map<string, RepoState>();
    await Promise.all(
      wanted.map(async (repo) => {
        const key = repo.toLowerCase();
        state.set(key, await this.refreshToken(sessionId, repo, tokens, before?.get(key)));
      }),
    );
    this.states.set(sessionId, state);
    const live = wanted.filter((repo) => state.get(repo.toLowerCase())!.expiresAt !== null);
    const config = sharedReposGitConfig(live);
    const file = join(dir, "gitconfig");
    // best-effort: a missing file is the first sync
    const current = await readFile(file, "utf8").catch(() => null);
    if (current !== config) await writeAtomic(file, config);
    this.deps.onReady?.(sessionId, live);

    const keep = new Set(live.map(tokenFileName));
    for (const name of await readdir(tokens)) {
      if (!keep.has(name)) await rm(join(tokens, name), { force: true });
    }
    // End the removed repos' tokens at GitHub too, so a copy stops working.
    for (const slug of removed) {
      const shared = parseGithubSlug(slug);
      if (!shared) continue;
      const r = await this.deps.source.releaseSession(sessionId, { shared });
      if (!r.ok) {
        console.warn(
          `[shared-repos] ${sessionId}: token for ${slug} not revoked at GitHub (expires within 1 h): ${r.failure}`,
        );
      }
    }
  }

  /** Repos (lowercased) shared until now but not `wanted` any more: those of the last sync, whose
   *  token file a config failure may have dropped, plus any file left from before a restart. */
  private async removedRepos(
    wanted: readonly string[],
    before: ReadonlyMap<string, RepoState> | undefined,
    tokens: string,
  ): Promise<string[]> {
    const files = (await readdir(tokens)).map((name) => name.replace("@", "/"));
    const known = new Set([...(before?.keys() ?? []), ...files]);
    return [...known].filter((repo) => !wanted.some((w) => sameRepo(w, repo)));
  }

  /** Mint (or reuse) `repo`'s token into its file. `expiresAt` null means: no usable token. */
  private async refreshToken(
    sessionId: string,
    repo: string,
    tokens: string,
    before: RepoState | undefined,
  ): Promise<RepoState> {
    try {
      const parsed = parseGithubSlug(repo);
      if (!parsed) throw new GithubAppConfigError(`${repo} is not a GitHub owner/name`);
      const minted = await this.deps.source.sharedToken(parsed, sessionId);
      if (!minted) throw new GithubAppConfigError("GitHub App mode is no longer configured");
      const token = minted.token.trim();
      if (!GH_TOKEN_RE.test(token)) throw new Error("minted token is malformed");
      await writeAtomic(join(tokens, tokenFileName(repo)), token);
      return { expiresAt: minted.expiresAt, failure: null };
    } catch (err) {
      const failure = messageOf(err);
      if (failure !== before?.failure)
        console.warn(`[shared-repos] ${sessionId}: no fresh token for ${repo}: ${failure}`);
      const expiresAt = before?.expiresAt ?? null;
      const now = (this.deps.now ?? Date.now)();
      const keep = keepTokenThroughFailure(err instanceof GithubAppConfigError, expiresAt, now);
      return { expiresAt: keep ? expiresAt : null, failure };
    }
  }
}
