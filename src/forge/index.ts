import { execGitSync } from "../safe-git";
import { GithubForge, type GhRunner } from "./github";
import { ENTIRE_WEB, EntireForge, isEntireSlug } from "./entire";
import { isEntireHost } from "./entire-auth";
import { GiteaForge } from "./gitea";
import { parseRemote } from "./remote";
import type { ForgeKind, ForgeMap, GitForge } from "./types";
import type { GithubReadCache } from "../github-read-cache";

/** Optional I/O clients a caller can supply to the constructed adapters — lets
 *  CountsService route its own `gh` runner / `fetch` (production: an untimed async
 *  runner; tests: injected fakes) into the resolved forge. `fetchFn` serves
 *  Gitea and direct GitHub Research issue publication. When omitted, the adapters
 *  use the shared gh runner or global `fetch`. */
export interface ForgeDeps {
  ghRunner?: GhRunner;
  fetchFn?: typeof fetch;
  githubCache?: GithubReadCache;
}

/** Decide the forge kind for a host: explicit config wins, else github.com is github. Entire is
 *  opt-in (#4758): its hosts need `type: "entire"`, and that type fits no other host. */
function kindFor(host: string, map: ForgeMap): ForgeKind | null {
  const cfg = map[host];
  if (isEntireHost(host) || cfg?.type === "entire")
    return isEntireHost(host) && cfg?.type === "entire" ? "entire" : null;
  if (cfg?.type) return cfg.type;
  if (host === "github.com") return "github";
  if (cfg) return "gitea"; // configured host with a baseUrl/token but no explicit type
  return null;
}

/** Web URL of a forge issue, or null when the repo has no web base (LocalForge)
 *  or the session has no linked issue. Works for GitHub (webUrl = https://github.com/{slug})
 *  and Gitea (webUrl = {base}/{slug}); both use the /issues/{n} path. */
export function buildIssueUrl(
  webUrl: string | null | undefined,
  issueNumber: number | null | undefined,
): string | null {
  if (!webUrl || issueNumber == null || webUrl.startsWith(`${ENTIRE_WEB}/`)) return null;
  return `${webUrl}/issues/${issueNumber}`;
}

/** Web URL of a pull request, or null when the repo has no web base (LocalForge) or there is no
 *  PR number. GitHub serves PRs under /pull/{n}, Gitea under /pulls/{n}. Entire's come from its
 *  API (`PrStatus.url`), so there is nothing to build. */
export function buildPrUrl(
  forge: Pick<GitForge, "kind" | "webUrl"> | null | undefined,
  prNumber: number | null | undefined,
): string | null {
  if (!forge?.webUrl || prNumber == null || forge.kind === "entire") return null;
  return `${forge.webUrl}/${forge.kind === "gitea" ? "pulls" : "pull"}/${prNumber}`;
}

/** Build a GitForge from a remote URL + forge config map, or null if unsupported.
 *  `deps` optionally supplies the adapter's I/O clients (see {@link ForgeDeps}). The URL is the
 *  clone's `origin` (see `detectForge`), so its host is the forge's `originHost`. */
export function forgeFor(remoteUrl: string, map: ForgeMap, deps?: ForgeDeps): GitForge | null {
  const parsed = parseRemote(remoteUrl);
  if (!parsed) return null;
  const kind = kindFor(parsed.host, map);
  if (!kind) return null;
  const cfg = map[parsed.host] ?? {};
  if (kind === "github")
    return new GithubForge(
      parsed.slug,
      cfg,
      deps?.ghRunner,
      undefined,
      undefined,
      deps?.githubCache,
      { host: parsed.host, fetchFn: deps?.fetchFn },
      parsed.host,
    );
  if (kind === "local") return null; // local repos have no remote forge
  if (kind === "entire") {
    // Native repos only: a `/gh/` mirror is someone else's GitHub repo.
    if (!isEntireSlug(parsed.slug)) return null;
    return new EntireForge(parsed.slug, cfg, parsed.host, deps?.fetchFn);
  }
  return new GiteaForge(parsed.slug, cfg, deps?.fetchFn, parsed.host);
}

/** Read a named remote's URL for a repo dir, or null if the remote is absent. */
export function remoteUrl(repoDir: string, remote: string): string | null {
  try {
    return execGitSync(["-C", repoDir, "remote", "get-url", remote], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Resolve the forge for a repo directory.
 *
 * Default: the forge targets the `origin` remote's slug.
 *
 * Fork mode: when an `upstream` remote exists whose slug differs from `origin`,
 * and both resolve to GitHub, the forge targets the **upstream** slug (so issues,
 * PRs, checks, backlog and the PR base all point at the original repo a
 * contributor works against) while carrying the `origin` slug as `forkSlug` (the
 * write target — pushes, the `pr create --head` qualifier, and the `canPush`
 * probe). This is exactly the topology `gh repo fork --clone` produces.
 *
 * The trigger leans on the git convention that a remote literally named `upstream`
 * is the repo `origin` was forked from — the dominant (and `gh`'s own) meaning. A
 * repo that keeps a differing-slug `upstream` for some OTHER purpose while actually
 * working within `origin` will read upstream's issues/PRs and target PRs there;
 * that is intentional (we follow the convention rather than a network fork-check,
 * which detectForge — sync and hot-path cached — must avoid). Rename the remote to
 * opt out.
 */
export function detectForge(repoDir: string, map: ForgeMap, deps?: ForgeDeps): GitForge | null {
  const origin = remoteUrl(repoDir, "origin");
  if (!origin) return null;

  const upstream = remoteUrl(repoDir, "upstream");
  if (upstream) {
    const originParsed = parseRemote(origin);
    const upstreamParsed = parseRemote(upstream);
    if (
      originParsed &&
      upstreamParsed &&
      upstreamParsed.slug !== originParsed.slug &&
      kindFor(upstreamParsed.host, map) === "github" &&
      kindFor(originParsed.host, map) === "github"
    ) {
      const cfg = map[upstreamParsed.host] ?? {};
      return new GithubForge(
        upstreamParsed.slug,
        cfg,
        deps?.ghRunner,
        originParsed.slug,
        undefined,
        deps?.githubCache,
        { host: upstreamParsed.host, fetchFn: deps?.fetchFn },
        originParsed.host,
      );
    }
  }

  return forgeFor(origin, map, deps);
}
