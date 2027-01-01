# Sandbox security posture — accepted residuals

Internal developer/operator reference. Exempt from i18n and the feature catalog —
not app chrome.

Shepherd wraps each spawned `claude` agent in a bubblewrap (`bwrap`)
filesystem/process **membrane** with three profiles: `trusted` (no sandbox),
`standard` (membrane, interactive-only — the default since #2100 wherever bwrap is
installed; only hosts without bwrap fall back to `trusted`, while an installed bwrap
whose self-test fails keeps `standard` and runs degraded) and `autonomous`
(membrane + per-spawn network-egress firewall; the confined choice for `auto=true`
drain/autopilot). A repo set to **Default** (`inherit`) follows
`SHEPHERD_SANDBOX_DEFAULT_PROFILE` when set, else that built-in default; repos with
sessions from before #2100 were pinned to `trusted` once on upgrade. A `repo_config` row
written without a profile, or holding an unparseable one, also reads `inherit` (#4586).
Where the bwrap self-test passes, Settings › Session lists the repos explicitly on
`trusted` (drain/auto-merge first) with a one-click move to `standard` for future spawns
and a persistent per-repo dismiss (`GET /api/sandbox/trusted-repos`).
The egress firewall (slirp4netns + nftables + dnsmasq + a 443 proxy, shipped in **PR #601**,
closed **#551** — `src/egress.ts`) confines outbound traffic to
`api.anthropic.com` + `statsig.anthropic.com` + `*.claudeusercontent.com`
(Claude artifacts) + the GitHub hosts (and the hosts of every `forges.json` entry; for
Entire (#4758) its git, region API and login host), and watches
for DNS drops. Each allowlist entry opens exactly the named host on TCP 443
only (#3923, `parseEgressEntry`): `*.host` covers its subdomains (not `host`
itself), `host:port` opens that port instead; subdomains of a plain entry no
longer resolve. Egress is keyed to the **autonomous profile**, not to
attendedness (`src/sandbox.ts` `egressApplies`).
The only resolver inside an egress-confined membrane is the session's dnsmasq:
`egressMembraneOverrideFlags` replaces `/etc/resolv.conf` and `nsswitch.conf` and
puts an empty tmpfs over `/run/systemd/resolve`, so systemd-resolved's own
sockets are not in the membrane.
dnsmasq sends its upstream queries from the privileged source ports 512–1023, and nft admits
only those to the slirp resolver; the cap-dropped agent can't bind them, so it can't query the
upstream directly. It is a range because Tailscale's MagicDNS serves the queries of one source
port one at a time: on a single port, one slow lookup stalled the whole session's DNS (#4655).
TCP 443 goes through a per-session proxy in the network namespace, outside the membrane
(`scripts/egress-sni-proxy.ts`): nft redirects it there, and only the proxy's source ports
(1–1023, which the agent can't bind either) get out on 443. The proxy reads the TLS server name,
checks it against the entries open on 443 and connects to the address the session's dnsmasq returns
for it. It doesn't decrypt TLS. It refuses, with a TLS `access denied` alert: a name off the list, a
missing name or an IP literal, non-TLS traffic (so SSH over 443), a ClientHello split over several
TLS records and Encrypted Client Hello. A refused name is reported like any blocked host; other
refusals are in `egress-proxy.log` in the session's egress temp dir. It needs Bun 1.4.0 or newer; on an older
one the self-test fails and autonomous sessions are refused. If the proxy stops, 443 is
closed until the runner has restarted it. Entries with another port (`host:22`) may not be TLS and
stay address-based. Sessions spawned before the proxy existed get it on their next spawn; live
allowlist changes reach them as before.
Chromium sends the Encrypted Client Hello extension on every connection, so Playwright's default
headless shell can't open external HTTPS sites from an autonomous session (localhost works). Full
Chromium can: `channel: "chromium"` with `args: ["--ssl-version-max=tls1.2"]`.
No `/run/dbus` path is bound in any membrane.
When a host is blocked, the agent is told (#3921, `src/egress-watch.ts`
`egressBlockedNote`): Claude sessions get the note as `additionalContext` on
their next PostToolUse/PostToolUseFailure hook reply; sessions whose hooks
can't reach the ingress get an automatic steer instead. The note goes out once
per host, within `EGRESS_DROP_CAP` (20 distinct hosts per session), and tells
the agent not to retry but to ask the operator to allow the host. The agent's
`self_status` reports these hosts as `egressBlocked`.
**CI logs and artifacts** (`src/ci-download.ts`): `gh run download` and
`gh run view --log*` redirect to GitHub Actions blob storage
(`productionresultssa<N>.blob.core.windows.net`, ~200 shared-IP Azure hosts, and
`results-receiver.actions.githubusercontent.com`), which stays blocked. Autonomous
Claude sessions instead get the `ci_download` MCP tool: the server fetches the run's
failed-step logs, one job's log, or an artifact's raw zip (never extracted
server-side, ≤512 MiB) for the session's own repo and writes it to
`<worktree>/.shepherd-ci/run-<id>/` through held directory fds (`O_NOFOLLOW`
per component, `O_EXCL` file), so a symlink planted or swapped in the
agent-writable worktree can't redirect the write. A block on those hosts tells the
agent to use `ci_download` instead of asking for an allowlist change. Linux only,
like the egress backend.
The operator reviews them under Repo settings › Agent › **Blocked hosts** (#3922,
`GET /api/repo-egress-blocks`: the repo's `egress_drop` signals per host, minus
hosts already on the effective allowlist). The block toast's **Review** action
opens that list. Allowing a host takes one click if it is trusted, a confirm if
it is normal, and a confirm plus a reason if it is risky.
Any change to a repo's Extra allowed hosts (`egressExtraHosts`) reaches its
running autonomous sessions live, no restart (#3958, `src/egress.ts`
`requestEgressReload`): `scripts/egress-runner.sh` listens on a
`reload.fifo` in the spawn's tmp dir and re-applies the nft script atomically
(on failure the old rules stand) plus dnsmasq's allowlist; the 443 proxy re-reads its list on
every connection. When the new list
drops entries, previously pinned addresses are flushed. A session that had hit
a host the new list now covers is steered to retry. A timed-out, failed or
unanswered reload marks the session's config uncertain and is retried on the
next reload with a full flush; a reapply never overwrites the config of a
session that respawned meanwhile.
Global **standard allowed hosts** (`egressStandardHosts` setting, `src/egress-settings.ts`) join a
repo's allowlist when its `egressIncludeStandard` resolves on (`inherit` follows
`egressStandardDefault`, off by default), always together with the package registries
(`shared/egress-trusted-hosts.ts` → `STANDARD_REGISTRY_HOSTS`: npm, PyPI, crates.io, Go, NuGet,
Node/Rust dist). Container registries (ghcr.io, Docker Hub) are rated trusted in the UI but never
included by default; a wildcard there widens every repo that includes it. A change
to the list, the default or a repo's pick live-applies the same way. **Muted hosts**
(`egressMutedHosts`, seeded with telemetry hosts) stay blocked: muting only drops the reporting
(signal, toast, agent note, Blocked hosts row), never opens anything.
**Playwright browser downloads** go through a relay instead of an allowed host
(`src/playwright-mirror.ts`). Chromium (Chrome for Testing) is only served from
`storage.googleapis.com/chrome-for-testing-public/…` (307 from `cdn.playwright.dev`), and a
host-level allow there would open every GCS bucket. So an egress-confined spawn gets
`PLAYWRIGHT_DOWNLOAD_HOST=http://10.0.2.2:<ingressPort>/api/sessions/<id>/playwright/<token>`
(`token` = HMAC of `playwright-mirror:<id>`, distinct from the ingress key, dead once the
session is archived). The agent-ingress route takes only GET Playwright build shapes
(`builds/cft/<ver>/<plat>/<file>.zip`, `builds/<name>/<rev>/<file>.zip`), fetches them from
`cdn.playwright.dev`, follows redirects only to `cdn.playwright.dev`,
`playwright.download.prss.microsoft.com/dbazure/download/playwright/` and
`storage.googleapis.com/chrome-for-testing-public/`, and streams the zip back (no disk cache).
An operator-set `PLAYWRIGHT_DOWNLOAD_HOST` (agent secret) or per-browser
`PLAYWRIGHT_<BROWSER>_DOWNLOAD_HOST` overrides it. Running sessions pick it up on restart.
Without the backend every unattended autonomous spawn is refused. The DIAGNOSE
row `sandbox_egress` (#3459) reports it, naming the missing tools and the
affected autonomous repos. Each DIAGNOSE check re-runs the self-test async
(`refreshEgressBackend`) and refills the per-process cache the spawn paths
read, so installing the packages + **Re-run checks** un-blocks them without a
restart.
The toolchain is bound read-only: node's bin dir and the server's own bun
(`config.bunBin`, #3351) land on the membrane PATH, as does the `claude` launcher's directory, resolved
on Shepherd's own PATH and preferring the real binary over mise
command-wrapper links (#3751). Under `autonomous`,
`bun install` still fails unless the repo includes the standard allowed hosts (which bring the
package registries) or allows its registry itself: no registry is an egress host by default.
**Dry run before switching to Autonomous** (#4598, `src/autonomy-probe.ts`): picking
Autonomous in Repo settings › Agent offers **Dry run first** (skippable). It starts a Claude
`probe` session in the autonomous tier (autopilot, plan gate and stop gate off) that installs
deps and runs the check (`checkCommand`, else `scripts/check.sh`) unchanged, then posts a report
to the agent-ingress route `probe-report`. The probe makes no commits and opens no PR. Its spawn
denies `git … commit`/`push`, `gh pr`/`gh issue`, write-shaped `gh api` calls and the file-edit
tools (`PROBE_DENY`, the same glob semantics as the merge deny). Glob rules cannot cover every
route out, so the server checks what it can observe at report time and on each read: commits past
`baseCommit`, dirty paths, the branch on `origin` (`ls-remote`) and a PR in the PR cache. Any hit
shows as a warning on the report. Blocked hosts come from the session's own `egress_drop`
signals, never from the agent. Each blocked host is one operator click from `egressExtraHosts`.
The probe never writes repo config.

This note records two residuals the operator has **accepted** after the audit.

## Per-spawn overrides from access tokens (audit run-2 R2-F07)

A per-spawn `sandboxProfile`, an explicit `agentProvider: "codex"` (always
`trusted`) and the research / epic-authoring / bootstrap downgrade can loosen a
spawn below its repo's profile. Only the operator cookie and `full` tokens may do
that. A minted token below `full` may only tighten: `tokenProfileError`
(`src/server.ts`) compares `SessionService.spawnProfile` with
`repoEffectiveProfile` on the create, held-task edit and held-task spawn paths,
before any hold or spawn. A create forwarded to another machine
(`tokenRemoteProfileError`) cannot see that machine's repo profile, so a token
below `full` may only omit the override or ask for `autonomous` there. Held tasks
released by the server itself carry an input already checked when they were held.

A relaunch carries the profile the original was **submitted** with
(`launchMetadata.submittedChoices.sandboxProfile`; none recorded → the repo's
profile), not `sandboxApplied`, so the repo default is re-resolved. The
`sandboxProfile` relaunch override replaces it: the card menu's **Relaunch as
trusted** sends `"trusted"` and the replacement runs unconfined. Relaunch is a
`full`-scope route, so no token below `full` reaches it.
**Continue with…** (`replaceAgent`) reuses the session row, so like resume it spawns
under the profile the session ran under (`sandboxApplied`); a Codex source's forced
`trusted` falls back to the submitted choice (`replacementSandboxProfile`).

## R3 — in-membrane token readability (accepted)

The membrane keeps two token surfaces readable to any in-membrane tool call
(`buildMembraneFlags`, `src/sandbox.ts`), plus the per-session token dir described
under "Shared repositories" below when GitHub App mode is on, and the host's
token dir described under "Entire repos" in a task session of an Entire repo:

- `~/.claude/.credentials.json` — bound **RW** so OAuth refresh writes back
  (`--bind-try`). The bind source is a Shepherd-synced mirror of the host file
  (`src/credential-mirror.ts`, under the runtime dir), not the host file itself:
  host Claude replaces the file on every refresh (new inode), which used to strand
  a single-file bind on a revoked token (#4260). The server copies changes both
  ways (host → mirror in place, mirror → host by rename), on top of the config dir's allowlisted RO entries
  (`CLAUDE_DIR_ENTRIES`, see [Shared Claude state](#shared-claude-state-and-agent-written-files)).
  **In api-key mode** (`maskCredentials`) there is no credential bind of any kind —
  the token is not on the allowlist, so it is **genuinely absent** inside the
  membrane, not an empty overlay.
  The api-key helper script is instead bound RO at its own path so the
  `apiKeyHelper` settings entry resolves inside the sandbox.
- `~/.config/gh` — bound **RO** (the gh token, needed to `git push` /
  `gh pr create`). **Task sessions only.** When the host keeps the token in the
  OS keyring (`hosts.yml` has no `oauth_token`), the membrane cannot reach it (no
  D-Bus, `--clearenv`), so `prepareMembraneGhHosts` (`src/membrane-state.ts`)
  reads it host-side with `gh auth token` and writes a per-spawn 0600 github.com
  `hosts.yml` bound RO over the host file — the same readability as a file-stored
  token. An agent token configured on the server replaces the operator's usually
  far broader one (`admin:org`, every repo, `workflow`) in that per-spawn file,
  also over a file-stored operator token. Precedence: **GitHub App mode**
  (`SHEPHERD_AGENT_GH_APP_ID` + `SHEPHERD_AGENT_GH_APP_KEY_FILE`,
  `src/agent-gh-app.ts`) > `SHEPHERD_AGENT_GH_TOKEN_FILE` (one static token, e.g.
  a fine-grained PAT) > the operator token. In App mode the server signs an App
  JWT with the private key — which stays host-side, never bound into the
  membrane — and mints an installation token limited to the session repo (its
  github.com `origin`; in fork mode the fork) with contents, pull-request and
  issue write plus metadata, checks, statuses and actions read. Install the App,
  with those permissions, on every account and org whose repos Shepherd works on.

  Actions stays read-only, so an agent token can't re-run CI. Standard and
  autonomous Claude sessions in any agent mode instead get the `ci_rerun` MCP
  tool (`src/ci-rerun.ts`): the server re-runs, with its own credentials, the
  failed jobs of every finished failed run on the session's open PR head commit —
  no agent-chosen run ids, no cancel or dispatch — and refuses a run already on
  its third attempt.

  Once any agent mode is configured the host `~/.config/gh` dir is **never**
  bound: only its `config.yml` (settings, aliases), plus the per-spawn file at
  `~/.config/gh/hosts.yml` on the `$HOME` tmpfs — so the agent gets its token
  even when the host has no `hosts.yml` or no `~/.config/gh` at all, and the host
  `hosts.yml` (possibly holding the operator's token) never reaches a membrane. A
  membrane without a per-spawn file has **no gh token**: one whose preparation
  failed, and — by design — every doc agent, plugin agent and preview script,
  which never get one in an agent mode (without an agent mode they keep the host
  dir, as before).

  A configured agent source that yields no token at spawn — a missing or
  group/other-readable key or file, the App not installed on the repo, an API
  error or timeout, a non-GitHub repo — leaves the file without any token (fail
  closed, gh 401s, reason in the server log), never a fallback to a lower
  source. Installation tokens last 1 h, so while the session lives
  `GhHostsRefresher` re-checks every 5 min and rewrites the file **in place**
  (same inode — the RO bind pins it) with a fresh token before the old one gets
  within 15 min of expiry; it stops at archive and resumes for live sessions
  after a server restart. A refresh empties the file at once when the App
  configuration itself is unusable (`GithubAppConfigError`: App vars unset or
  half-set, a non-numeric App ID, a missing, unreadable, group/other-readable or
  non-RSA key, a non-GitHub repo, or GitHub refusing the App — 404 not installed
  / installation gone, 401 JWT rejected, 422 permissions or repo not granted). A
  transient failure — network, timeout, 5xx, 403/429 rate limit, malformed
  response — keeps the still-valid token and retries on the next check; only
  with ≤ 5 min left (or no token the refresher has vouched for since start) is
  the file emptied.

  **Opt-in `workflows` grant (#4119).** The default App token has no
  `workflows` permission, so a push that creates or changes
  `.github/workflows/*` fails with `refusing to allow a GitHub App to create or
update workflow … without workflows permission`. A workflow edit on a branch
  can add triggers, widen `permissions:`, reference `secrets.*` or reach an
  OIDC federation, so it stays off by default. A sandboxed Claude task session
  that hits the rejection calls the `gh_request_permission` MCP tool
  (`src/agent-control.ts`). The session then shows a `gh-permission-request`
  hold and a prompt with the agent's reason and files (a strip on the Terminal
  tab, a card in Chat), and the operator answers **Grant** or **Deny**. Only the operator app can answer: the route is not
  reachable through agent ingress. Codex sessions never hit this, because they
  always run `trusted` with the operator's own `gh`.

  - **Grant** (`GhGrantService`, `src/gh-grant.ts`) first mints a token with
    `workflows: write` added. If the App installation itself lacks that
    permission, GitHub answers 422. The banner then says to grant it on the App
    installation first, nothing is stored, and the request stays open. On
    success the grant is stored on the session (`sessions.ghGrantsJson`) and
    the membrane file is re-minted at once. Every refresh after that mints the
    widened set for that session alone. A later 422 on refresh (the permission
    was removed from the installation) falls back to the default set, never
    further.
  - **Telling the agent**: a waiting `gh_request_permission` call returns the
    answer. If none was waiting (the agent stopped polling), Shepherd steers the
    Grant or Deny into the session after about 10 s, unless the agent's own next
    call picked it up first. Archive never steers.
  - **Scope**: widened tokens are cached per session, never per repo. Other
    sessions on the same repo, and every aux role (plan gate, critic, doc and
    plugin agents), keep the default token.
  - **Revoke** (the `workflows` badge in the session header) and **archive**
    end the grant. Shepherd writes a default token back into the file, then
    revokes every widened token the session got at GitHub
    (`DELETE /installation/token`, authenticated with that token). A copied
    token stops working at once. If that call fails, or the server restarted
    since the mint (the token cache lives in memory), the widened token stays
    valid until it expires, within 1 h.
    A revoke also steers the session, telling the agent not to push changes
    that need the permission.
  - **Audit**: `gh_grant_log` records each grant, revoke, archive and
    GitHub-side revoke outcome, with the actor (`operator`, or `token:<name>`
    for an access token) and the agent's reason.

  Withholding `workflows` is a partial boundary. `contents: write` already lets
  an agent change code or scripts that existing workflows run. What the default
  blocks is new triggers, wider `permissions:` and new secret references, not
  every CI-side effect.

  **Entire repos** (#4758, `src/entire-git-auth.ts`). A task session of an Entire repo gets a git
  config and its own host's token dir from `~/.shepherd/entire-git` bound RO, and no other host's
  token. The token lasts at most 10 minutes and Shepherd renews it in place. The service account
  secret stays in `forges.json` and never enters a membrane. Reviewers and other repos' sessions
  get none of it. The token is **not git-only**: Entire has no narrower one for service accounts, so
  a session could use it to resolve a critic finding or merge through the API. The findings gate
  therefore guards against mistakes, not against a hostile agent. Connecting, replacing and
  disconnecting a host in Settings (`/api/entire/*`, #4763) needs the operator's login cookie; agents,
  the Operator Assistant and access tokens are refused, and no response carries the secret.

  **Shared repositories.** The session token covers only the session's own repo,
  so any other private repo answers 404. In App mode a sandboxed Claude task
  session can read more repos, also in other orgs, from two sources: the repo's
  **Shared repositories** list (`sharedRepos`, Repo settings → Agent) and repos
  the operator granted to that session (`sessions.sharedRepoGrantsJson`). The
  App must be installed on each repo's account.

  - **Tokens**: installation tokens can't span accounts, so each shared repo gets
    its own, per session, limited to that repo with contents, issues, pull
    requests and metadata **read**. The session's own token never widens.
  - **In the membrane** (`src/shared-repos.ts`): a per-session dir holding the
    token files and a git config is bound RO at its own path. It is bound as a
    directory, so a repo granted later shows up in the running session. Git reads
    it through one credential helper per repo, set at command scope
    (`GIT_CONFIG_COUNT`); `git@github.com:` remotes of those repos go over https.
    `gh` is a shim (`scripts/gh-shared-shim.sh`) that picks the repo's token when
    the command names a shared repo (`-R owner/name`, a repo URL, `gh api
repos/…`) and otherwise runs the real `gh` unchanged. `GhHostsRefresher` renews
    these tokens on the same schedule and failure rules as the session's own; one
    unreachable repo affects no other.
  - **Asking**: the `gh_request_repo_access` MCP tool raises a
    `shared-repo-request` hold. The operator answers **This session**, **Always
    for this repo** (adds it to the list) or **Deny**. An answer names the request
    it was shown by id, so a request replaced in the meantime is never granted
    unseen. The routes are not reachable through agent ingress, and an access
    token limited to some repos can neither answer nor edit the list. The list is
    machine-local: `sharedRepos` in a committed `.shepherd/config.json` is
    ignored, so a repo can't grant itself access.
  - **Revoke** (the repo's badge in the session header), removing a list entry and
    **archive** delete the token file, then revoke the token at GitHub, with the
    same restart caveat as `workflows` above. `gh_grant_log` records grants and
    revokes as `repo:<owner/name>`.
  - **Not covered**: reviewer and other aux roles, previews, plugin agents, and
    sessions started before this feature until their next resume.

  **Issues in other repositories.** The same `gh_request_repo_access` tool with
  access `create_issues` asks to create issues in one other repo. The operator
  answers **This session** or **Deny**; there is no standing option. Neither
  access includes the other.

  - **No token in the sandbox**: GitHub has no create-only permission, so the
    agent calls `gh_create_issue` and the server posts the issue as the App's bot,
    with a token (`issues: write`, `metadata: read`, that repo only) that never
    leaves the server. The tool takes a title and a body. It can't label, comment,
    edit or close. The App must be installed on that repo's account.
  - **No queued work**: autonomous drain trusts the App's bot as an author and
    starts on a label. Because the tool sets none, an issue filed this way waits
    until someone labels it. Workflows in that repo that run on `issues` still
    fire.
  - **Answering**: the operator's answer names the access it was shown. A client
    that sends none can only grant read access.
  - **Revoke** (the `issues:` badge in the session header) and **archive** end it.
    A create already running finishes first; none starts afterwards.
  - **Audit**: `gh_grant_log` records grants, revokes and every created issue's
    URL as `issues:<owner/name>`. A timeout, 5xx or unreadable answer is
    `issue-create-unknown`: the issue may exist, so the agent is told not to retry.

  Accepted residual: a hijacked session can write what it knows into that repo's
  issues, which may be public. Known secret values and common token shapes are
  redacted from title and body first; nothing else is.

  Accepted residual: a hijacked session can leak every repo shared with it, and
  `standard` has open network. Share only what a repo's sessions need.

Not a token surface: task sessions also get a derived mise config
(`prepareMembraneMiseConfig`) bound RO at `/tmp/.shepherd-mise/config.toml` and
named by `MISE_SYSTEM_CONFIG_FILE`. `--tmpfs $HOME` hides the host global config,
and a mise-launched `claude` would otherwise strip every mise install dir (bun,
node, gh) from PATH. It holds only the host's string-valued `[tools]` plus the
membrane's node/bun pinned to their install versions — never `[env]`,
`[settings]`, `[hooks]` or `[tasks]`; the host `~/.config/mise` is never bound.
Task sessions also get the host's real `gh` binary (`resolveMembraneGhBin`: the
first non-script, non-mise-link `gh` on Shepherd's PATH, else `mise which gh`)
bound RO at `/tmp/.shepherd-bin/gh`, with that dir first on PATH. With a
shared-repositories dir (see "Shared repositories" above) the real binary is bound
as `.gh-real` in that dir instead, and `gh` is the shim that runs it. A
`~/.local/bin/gh` launcher that runs `mise use -g` (Omarchy) would otherwise
win and die on EROFS, which a session reads as "not logged in". Task sessions
also get a `git` wrapper there (`scripts/git-config-shim.sh`; see "Membrane"
under host-side git below). The resolved
`claude` and `codex` launchers are symlinked into the same dir (#4021) for
every spawn that runs them, so an Omarchy `~/.local/bin/claude` or
`~/.local/bin/codex` cannot shadow them and fail the launch probe. A symlink,
not a bind, keeps the realpath that npm and mise launchers rely on. A membrane
whose binds cover `/tmp` (the host's world-writable dir) gets no tool bin at
all, so a planted `/tmp/.shepherd-bin/claude` can never run first; the launch
probe binds a private `mkdtemp` dir for that reason, never `/tmp` itself.

A sandboxed Claude task session has its scratchpad at the same path as on the
host, so a path the agent reports works for the operator unchanged. The membrane
mounts a private 0700 tmpfs over the agent tmp dir (`SHEPHERD_AGENT_TMPDIR`,
default `~/.cache/shepherd/tmp`), binds only this session's scratchpad RW into
it, and sets `CLAUDE_CODE_TMPDIR` to that dir (`sandboxScratchpadBind`,
`src/tmp-sweep.ts`). Other sessions' files there stay hidden, and everything the
agent writes beside its scratchpad is discarded on exit. The former
`/tmp/claude-<uid>/…/scratchpad` path is a symlink to it, for resumed sessions.
Other tools keep using the private `/tmp`, which `TMPDIR` names.

The membrane's root is read-only: `buildMembraneFlags` ends its mounts with
`--remount-ro /`. bwrap's `/` is a throwaway tmpfs the agent owns, so an empty
variable (`> "$UNSET/x"`) used to create `/x` silently, and the agent's later
`rm /x` hit Claude Code's critical-path prompt. Now the write fails with
"Read-only file system". `/tmp`, `$HOME`, `/dev/shm` and the worktree are mounts
of their own and stay writable; anything else outside them, such as `/var/tmp` or
`/run/user/<uid>`, can't be created. A launch that needs more mounts passes them
as `extraMounts`, because bwrap can't create a mountpoint once the root is sealed.

`--clearenv` strips **all** inherited env
(`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `GH_TOKEN`, `SHEPHERD_TOKEN`,
…), re-setting only HOME/PATH/TERM/TMPDIR + non-secret locale vars — so these two
**bound files** and, in App mode, the shared repositories' token dir are the only
Claude and GitHub token surfaces Shepherd leaves inside the membrane. Secrets the
operator adds for a repo are separate; see
[Repo agent secrets](#repo-agent-secrets-4122).

**Why accepted.** A single-uid `bwrap` membrane has no privilege boundary
between `claude` and its own tool calls: any file `claude` reads to authenticate,
an injected tool call can also read. So the tokens the session legitimately needs
stay reachable by a hijacked agent.

**Out of scope, not impossible.** A narrowing _is_ technically conceivable — e.g.
a nested sub-membrane for the Bash tool that omits the credentials bind, so
`claude` reads the OAuth token only at startup and tool calls can't. It was not
pursued: significant nesting complexity, and a full external **broker**
(intercepting/spoofing `claude`'s auth to `api.anthropic.com`) would edge into
the prohibited "third-party harness piloting the account" conduct (audit R6) and
break the unmodified-CLI + subscription-OAuth-refresh stance.

**Compensating controls.** On the autonomous profile the egress allowlist
(#601) bounds **where** a leaked token can go; `--clearenv` keeps env-resident
secrets out of the membrane entirely.

## Repo agent secrets (#4122)

Operator-provisioned per-repo secrets (Repo settings → Agent environment →
Secrets, `src/agent-secrets.ts`) reach a repo's **task agents** only — the
injection lives in `SessionService.prepareSpawn` and is skipped for the
Operator Assistant; the plan-gate reviewer, critic, doc agent, plugin agents,
satellites and previews spawn through other paths and never receive them.

**Delivery avoids argv.** Membrane env normally rides `bwrap --setenv K V`,
which leaves the value in the bwrap command line (`/proc/<pid>/cmdline`, readable
by other users unless `/proc` is mounted `hidepid`) and in the 0600 spawn script.
Secrets don't use that path. At each spawn/resume the server writes
`<agent-spawn>/<sessionId>.secrets/` (dir 0700, one 0600 file per name). For a
sandboxed session that dir is `--ro-bind`-ed at the same path, and the inner argv
becomes `/bin/sh -c '<fixed launcher>' shepherd-secret-env <dir> <agent argv…>`
(`membraneInnerArgv`, `src/sandbox.ts`); a trusted session gets the same launcher
without the bind. The launcher exports each file as an env var and `exec`s the
agent, so only the dir path is ever on a command line. Once running, the values
sit in the agent's environment (`/proc/<pid>/environ`), readable by same-uid
processes — the same exposure as any env-resident credential. The dir is removed
on archive; orphans are swept at startup.

**In-membrane readability (accepted, like R3).** An injected secret is readable
by every tool call in the session. A prompt-injected agent can exfiltrate it
within the egress policy (unrestricted under `standard`/`trusted`, the allowlist
under `autonomous` — injecting a secret never widens the allowlist). Operators
should provision narrow, revocable credentials per consumer, e.g. a dedicated
classic PAT with only `read:packages`.

**Redaction.** Stored values are registered with `src/redact.ts`
(`setKnownSecretValues`) and scrubbed by value, not only by pattern, from
`redactSecretText` (error details, CI lines, logs that use it), `sanitizeDetail`
(`gh` failures), persisted recaps (`Store.putRecap`) and plan revisions.
Best-effort limits: the live terminal (PTY) and text the agent itself publishes
(commits, PR bodies, comments via `gh`) cannot be scrubbed. Values shorter than
4 characters are not redacted.

**Audit.** `agent_secret_log` records which secret **names** (never values)
were injected into which session and when; the UI shows the last injection per
name. Routes (`/api/repo-secrets`) are operator-only: agent ingress and
repo-scoped tokens get 403, and values are never returned.

## On-demand Postgres (#4232)

Shepherd runs one shared Postgres 18 container (`pgvector/pgvector:pg18-trixie` by default,
`src/postgres.ts`) for repos with
`postgresMode: on-request` or `auto`. Agents never touch Docker: the `postgres_request` MCP
tool (or, for `auto`, the spawn itself) asks the server, which applies a fixed image, label and
port template — no agent-controlled mounts, privileges or images.

**Env delivery (#4238).** For `auto` repos, and on resume of an `on-request` session holding a
lease, the session's `DATABASE_URL` + `PG*` vars ride the per-session 0600 secret dir and `/bin/sh`
launcher (the agent-secrets path above), never argv or bwrap `--setenv`, so no password reaches
`/proc/*/cmdline`. They override a same-named operator agent secret; the `agent_secret_log` audit
records only the operator names delivered. The preview launch gets only the Postgres vars from a
separate `<agentSpawnDir>/preview/<id>.secrets` dir (bound RO into a sandboxed preview), removed on
archive and swept at boot.

**The boundary is per-database credentials, not the network.** The port is
published on `127.0.0.1` only, but every sandbox that shares the host network
(`trusted`, `standard`) can reach it. Each session gets its own clone database
and login role (`s_<id>`, password = HMAC of the session id under a 0600 key in
`postgres/` beside the instance's DB), and `REVOKE CONNECT, TEMPORARY … FROM
PUBLIC` is applied to every clone, the repo template and the built-in `postgres`
and `template1` databases (re-applied at every start), so a role can connect
only to its own database. A second Shepherd instance with another state dir gets
its own container and volume, so neither reconciles the other's clones.
The template (`r_<repo>_base`) is owned by the superuser; nobody connects to it.

**Logins are pinned to their own database.** At every start Shepherd rewrites
the cluster's `pg_hba.conf` to `local all postgres trust` (its own
`docker exec psql`) and `host sameuser all all scram-sha-256`. Over TCP a login
to a clone only works when the database is named like the user, and a session's
clone and login role share the name `s_<id>`. So no role can open another
session's clone, whatever privileges it was granted or inherits. On PG17+ two
more lines follow: a `reject` for Shepherd's own names (`s_<id>`,
`r_<repo>_base|next|old`, `postgres`, `template1`) and `host all all all
scram-sha-256` for every other name, i.e. databases sessions create (below).
So that this fails closed, PUBLIC also loses `CONNECT`/`TEMPORARY` on every
connectable superuser-owned database (`REVOKE_PUBLIC_SQL`, at every start and
every idle tick), covering operator-made databases and `TEMPLATE template0`
copies that carry no guard. A non-superuser role an operator wants in such a
database needs an explicit `GRANT CONNECT`.

**Session-created databases (`CREATEDB`, #4271).** On PG17+ a session role gets
`CREATEDB` (last in each provision, after the guard is in place), so test
harnesses can create a database and login role per run. Such a database has
default `PUBLIC` `CONNECT`, so the boundary is a **login guard**: a
superuser-owned `ON login` event trigger (`shepherd.login_guard()`,
`SECURITY DEFINER`, `search_path = pg_catalog, pg_temp`). Superusers pass. A
tenant is an `s_<id>` role no non-superuser administers. Anyone else passes only
if one tenant covers both the database owner and the user: each is the tenant,
or a role the tenant created, directly or through roles it created (a harness's
owner role creating its app role), where no role on that chain has another
non-superuser administrator. "Created" means
the `pg_auth_members` ADMIN row with a superuser grantor that PG16+ writes for a
role's creator; the creator can't revoke it, and later grants record the
granting role. New databases copy event triggers from their template, so the
guard sits in every database a session can copy: template1 (`HARDEN_SQL`), each
repo base (clones inherit it) and each clone (`finishScript`). `template0` is
set `IS_TEMPLATE false`, and other databases need ownership to copy. The
trigger is `ENABLE ALWAYS`, so it fires in `session_replication_role = replica`
too (a role allowed to set that parameter can pass it as a startup option, and
Postgres skips origin-only event triggers then). Once per server process,
`PostgresService` re-runs `GUARD_SQL` in every connectable database, so ones
sessions created before a guard change get it too; each is addressed as a
libpq `dbname='…'` string, so any name is taken literally, and a database
that fails is logged and skipped. A
`shepherd` schema or function not owned by a superuser (pre-created in an
older clone) is dropped, CASCADE, before the guard is (re)created. Every admin
psql connection, including each `\connect` into a session-owned clone or
`_next`, starts with `PGOPTIONS=-c search_path=pg_catalog,pg_temp -c role=none`
(`ADMIN_PGOPTIONS`). Client options override the `ALTER DATABASE … SET` values a
database owner can plant, so the superuser never resolves a name to, binds or
runs a session-owned function. The guard can't be
disabled by non-superusers: `event_triggers` is superuser-only, and the trigger,
schema and function aren't theirs.

Adoption never takes a role that owns a database, or that created a role owning
one, and takes a LOGIN role, or one that created a LOGIN role, only when its
creating session is dropped. (A role adopted first that creates a LOGIN role
later is not un-adopted: that login is refused.) So a sibling never inherits
ADMIN on a role the guard trusts or on a database owner. Dropping a session first
force-drops every database it or a role it created, directly or through such
roles, owns (`dropOwnedDbsSql`), then adopts, then drops the role. Promote hands the session's other databases
back inside the same transaction as its `REASSIGN OWNED`, so `r_<repo>` never
owns a database. Each idle tick resets `IS_TEMPLATE` on non-superuser databases
(`UNTEMPLATE_SQL`) and hands a database given to an already-adopted role, or to a
role such a role created, back to the creating session (`RECLAIM_SQL`).

**Accepted (self-exposure):** a session that sets `IS_TEMPLATE` on its own
database, or hands one to an already-adopted role, exposes it to other
`CREATEDB` roles or siblings for up to a minute, until the next idle tick.

**pgvector is marked trusted.** Upstream ships `vector.control` without `trusted`, so only a
superuser could install it. At every start Shepherd appends `trusted = true` to that one file
(`TRUST_PGVECTOR_SH`, as root in the container; a no-op when the image has no pgvector). Any
session can then `CREATE EXTENSION vector` or update it in a database it owns, and Postgres runs
the extension's own script as the bootstrap superuser. That is accepted: the script comes from the
image, not from the session, but a flaw in it (the CVE-2022-2625 class) would be reachable from
every session. All other extensions keep their upstream trust setting.

**App roles (`CREATEROLE`).** Session roles hold `CREATEROLE` so migrations can
create roles (e.g. a non-owner RLS role). Postgres 16+ limits that to roles the
session administers: no `SUPERUSER`/`BYPASSRLS`/`REPLICATION` roles (`CREATEDB` only
on PG17+, `BYPASSRLS` only with the repo's test-privileges opt-in, where the session
role has it itself),
no granting `pg_*` or any role it lacks ADMIN on, no altering other session
roles. Older servers (a configured pre-16 image) never grant it: there
`CREATEROLE` is close to superuser. Each session role is a member of its repo
role `r_<repo>` (`INHERIT TRUE, SET FALSE`). Shepherd grants every role a
session created to `r_<repo>` `WITH ADMIN OPTION` (`adoptScript`: on request,
every idle tick, reconcile and before a drop), so sibling sessions inherit ADMIN
on the repo's app roles and the roles keep an admin holder once their creator is
dropped. "Created" means the session's own ADMIN grant on the role has a
superuser grantor (Postgres 16+ records a `CREATEROLE` user's implicit ADMIN on
its new role as granted by the bootstrap superuser). A role another session
granted it `WITH ADMIN OPTION` carries that session as grantor and is never
adopted, so a session can't inject its own roles into another repo (#4272).
Roles are server-wide, so a session can create a name another repo's
migration later reuses (its `CREATE ROLE … EXCEPTION WHEN duplicate_object`
passes) and keep ADMIN on it. The hba rule above keeps that role, and any
session holding it, out of the other repo's clones.

**Superuser-like test privileges (per-repo opt-in).** A repo's
**Superuser-like test privileges** setting (`postgresBypassRls`, default off)
gives its session roles what a CI superuser gives a test harness, set by the
superuser in `roleScript` (`testPrivilegesSql`) after the resets, so it follows
the setting at every provision: `BYPASSRLS`; on PG16+ also `SET` on
`session_replication_role`; INHERIT on roles it creates and on roles `r_<repo>`
administers, so its admin connection sees their queries and lock waits in
`pg_stat_activity`; and SET on roles it created itself
(`createrole_self_grant = 'set, inherit'`), so it can `SET ROLE` to them or
create a database they own. A sibling's shared role gets no SET: a database it
owned would be refused to this session and not swept with it.
Switched off, the next provision revokes the parameter and the role grants
Shepherd made (superuser-granted, no ADMIN, not `r_<repo>`), and resets every
stored `session_replication_role` (`ALTER ROLE/DATABASE … SET`, which Postgres
applies at login without re-checking the setter) on roles the session
administers, directly or through other roles, and databases it or its roles own.
Every adoption run also resets it on roles `r_<repo>` administers that way, so a
shared role never keeps replica mode for siblings beyond about a minute. These grants carry
no ADMIN, so the login guard, adoption and the drop sweeps don't change,
and every target is a role the session already administers. Replica mode
disables FKs and origin triggers on its own connections only; the login guard
is `ENABLE ALWAYS`. **Accepted:** inheriting the repo's shared app roles shows
same-repo sibling sessions' connections under those roles in
`pg_stat_activity`; promote (`DROP OWNED`) takes the parameter back until the
session's next provision. This adds no reach: the session role owns its
databases and could already `ALTER TABLE … NO FORCE ROW LEVEL SECURITY` there,
and the hba pin and the login guard still decide which databases it opens. With
it, the role may also create `BYPASSRLS` roles; the login guard confines those
like any role the session created. Every adoption run (`adoptScript`: on
request, every idle tick while the server runs, reconcile and before a drop)
resets every role `r_<repo>` administers, directly or through other roles, to
`NOBYPASSRLS`, so a shared app role doesn't stay bypassing RLS and switching the setting off leaves no shared
residue. **Accepted:** between two adoption runs (about a minute while the
server runs) a bypass session that inherits ADMIN through `r_<repo>` can
`ALTER ROLE <shared> BYPASSRLS`, and a role it created keeps `BYPASSRLS` until
its adoption; both reach only sibling sessions of the same repo, which share
the opt-in. A running session keeps the attribute until its next provision
after the setting is switched off.

**Squatted Shepherd role names.** A session could create `r_<repo>` for a repo
with no template yet, or `s_<id>` for another session (ids are in the agent
env). `baseScript` and `roleScript` revoke, with CASCADE, every non-superuser
holding ADMIN on the role, then reset its attributes (and, for `s_<id>`, its
settings and password) before the clone exists. A role counts as squatted when it has a non-superuser ADMIN holder, or when it
already exists while its lease is not yet verified (its creator may have been
dropped). The lease's `roleVerified` flag lives in Shepherd's store and is set
only after a `roleScript` succeeds, so a cleanup that failed part-way is
re-detected on the retry. Leases from before the flag count as verified.
Shepherd never leaves a session role behind a deleted lease. For a squatted `s_<id>`,
`roleScript` also force-drops every database the role or a role made through it
owns, then revokes all of its ADMIN memberships. The creator rows of roles made
while squatting go with them, so the login guard stops trusting those roles.
There is no `DROP ROLE`: leftovers in databases Shepherd never visits can't
block provisioning. A database named like a clone that its role doesn't own,
or a base that isn't superuser-owned, is force-dropped before use. Every
superuser force-drop first gives the database to the superuser and clears
`IS_TEMPLATE`. Postgres refuses to drop a template database, and its owner
could otherwise re-set the flag to block provisions, promotes, drops or
reconcile. The hourly reconcile also drops
`s_<id>` roles no lease claims.

**Accepted:** a session can disturb roles it administers but doesn't own the data
behind. It can alter, revoke or drop its own repo's app roles (breaking
siblings), or a colliding name another repo's migration reused. It can't read
another session's data. App roles are never dropped automatically.

**Template promote and reset (#4240).** Promoting a session's clone to the repo
template (`POST /api/sessions/:id/postgres/promote`) is operator-only: agent
ingress and repo-scoped tokens cannot call it, since it replaces a repo-wide
template. The swap copies the clone into a superuser-owned database with
`CONNECT`/`TEMPORARY` revoked from `PUBLIC`, re-owns the session role's objects to
`r_<repo>` and drops what it still owns, so the new template keeps nothing owned
by `s_<id>`. The agent-facing `postgres_reset` MCP tool only drops and
re-clones that session's own database (same role and DSN); `postgres_status` is
read-only and returns no credentials.

**The superuser stays with Shepherd.** Its password lives in
`postgres/superuser.env` beside the DB (0600) and is only used for the image's
first init; Shepherd administers the cluster through `docker exec … psql` over
the container's local socket, with SQL on stdin, so no password reaches argv.

**In-membrane readability (accepted, like R3).** The DSN a session receives is
readable by every tool call in that session. It grants that session's own clone
and nothing else. The app contract has agents write it into their worktree's
gitignored `.env`; a Standard membrane exposes no sibling worktree, and the clone
it opens is dropped at archive. Autonomous sessions reach the server through the
slirp gateway: when Postgres is on for the machine and the repo, the spawn's nft
ruleset opens exactly `10.0.2.2:<postgres port>` (beside the agent-ingress port),
at spawn or resume only (#4239). The exposure is the Standard one: the
session's own role and clone; the superuser password never leaves its 0600 file.

## Reviewer roles (audit N10)

The critic, the standalone PR critic, the plan-gate reviewer and the maintain
diagnosis read untrusted input and hand a verdict or draft back to the server,
which does all forge writes. They get a narrower membrane
(`MembraneInputs.reviewer`, chosen by `reviewerMembraneKind` in
`src/spawn-membrane.ts`): no `~/.gitconfig`, no `~/.config/git/config` and no
`~/.config/gh` bind, and the git common dir bound **RO**. The doc agent and plugin agents keep the task-session
membrane.

Before a reviewer role spawns, its throwaway checkout loses
`.claude/settings.json` and `.claude/settings.local.json`
(`stripProjectSettings` in `src/claude-trust.ts`, #4439; symlinks are unlinked,
never followed; only `-review-` checkout paths). PR-authored permission rules and additional directories never
apply to the role, and Shepherd writes no repository-root trust
(Claude Code asks for it whenever project settings declare permission rules).
This holds with and without a sandbox backend. The doc agent's fresh
`docs-update-*` worktree is stripped the same way (#4440). Its scope gate
tolerates only those unstaged deletions, and finalize stages only the in-scope
docs, so the deletion never reaches the doc commit.

With no sandbox backend, nothing confines a role. The standalone critic then
**refuses fork PRs** (`isCrossRepository`; logged once per head). Same-repo PRs,
the session critic, the plan gate and maintain still run unconfined there, an
operator-accepted narrowing that keeps critics working on hosts without `bwrap`.

The `reviewer` and `doc` allowlists' `Bash(git diff|log|show *)` prefixes admit
any trailing option, so both kinds also pass `--disallowedTools` deny rules for
`--output`, `--ext-diff` and `--textconv` (`READONLY_GIT_DENY` in
`src/transient-agent-argv.ts`, audit N12). Deny beats allow. This is
defense-in-depth for the unconfined case: the rules match the command string,
so a shell-quoted spelling may slip past.

Everything these roles post or file (review body, post-merge comment, maintain
issue title/body) passes through `redactSecretText` first.

**Residual: credentials RW.** `.credentials.json` stays bound RW (via the synced
mirror, whose writes reach the host file) and `CODEX_HOME` stays RW for every membrane. A read-only or per-membrane copy breaks
refresh-token rotation: the first in-membrane refresh rotates the token and
strands the host copy. Closing it needs a host-brokered refresh, which is not
built.

## Agent-ingress key (#3337)

The agent-ingress listener is exempt from the operator's auth gate. A session's
UUID rides argv and env that any local user can read from `/proc`, so it is not
the capability. Every ingress call must carry
`X-Shepherd-Ingress-Key: HMAC(key, sessionId)` (`ingressKeyAllowed`,
`src/server.ts`). The key file is `~/.shepherd/assistant-ingress.key`. A missing
or broken key file means every call is refused. The `browser` route is exempt:
it has its own HMAC `?token=`. An archived session's key is refused (#3370), so
a leaked key cannot outlive its session.

- **Claude:** `--settings` (hook headers) and `--mcp-config` reach claude as
  paths to 0600 files in `~/.shepherd/agent-spawn/` (the Operator Assistant uses
  `assistant-spawn/`), never as argv JSON. Rewritten on every spawn and resume,
  removed on archive.
- **Codex and agent skills:** `SHEPHERD_INGRESS_HEADER_FILE` names the 0600
  `<id>.header` file holding the full `x-shepherd-ingress-key: <key>` line. The
  curl directives send `-H @"$SHEPHERD_INGRESS_HEADER_FILE"`: curl reads the
  file itself, so only its path reaches argv (#3370). An agent skill calling the
  ingress (for example video-brief's self-rename) must do the same.
  `SHEPHERD_INGRESS_KEY_FILE` (the bare `<id>.key`) stays for older skills;
  never expand it into a command line.
- **Membrane:** a sandboxed session gets only its own four files, RO-bound.
- **Upgrade (#3341):** a session spawned without the current key carries none:
  pre-#3339, a rotated key file, or an older spawn-file version
  (`INGRESS_SPAWN_VERSION`). Each Claude spawn and resume records an
  `ingressStamp` (version + key fingerprint). The 15s connector-restart sweep
  force-resumes a live Claude task session whose stamp is stale once it has
  settled (idle/done ≥15s). Until then its hooks fall back to polling and its
  MCP tools fail. There is no keyless transition window. **Codex sessions and
  the Operator Assistant are not auto-resumed.** A Codex resume does not re-send
  its curl directives, and the Assistant has its own relaunch. Both need a
  manual relaunch.

## Operator Assistant approvals

An assistant action in an **Ask first** group runs only after the operator
approves that exact call (`src/action-request.ts`). The approval covers the tool,
its arguments and any state the server captured when it built the call.

- **Merges are bound to a revision.** `pr_merge` captures the PR's number, head
  commit and base branch from the cached PR state. The approval card shows them,
  and the merge sends them as its confirmation, like the HUD Merge button. If the
  head or base moved, the route refuses with `merge_confirm_stale`, and the forge
  also refuses a moved head. A new head needs a new approval. Without a cached
  head, the merge is refused.
- **Approvals expire.** An unanswered request expires after 10 minutes. An
  approval that no waiting call received is replayed to the next identical call
  only within 2 minutes.

## Shared Claude state and agent-written files

The membrane never binds Claude state that **unconfined** sessions (trusted
profile, the operator's own `claude`) execute or read as instructions writable
(`buildMembraneFlags`, `src/membrane-state.ts`):

- **`.claude.json`** — each spawn gets a private copy (seeded with trust for its
  cwd) under `$XDG_RUNTIME_DIR/shepherd/membrane/<session>/`, bound RW in place of
  the file Claude reads. Writes (onboarding, trust, `mcpServers`) die with the
  copy; nothing is merged back. Callers without a copy (launch/egress probes,
  preview) see the host file **RO**. One copy per session plus one per aux role
  kind (under the parent session, or a shared `aux/` dir for parentless roles),
  overwritten on each spawn; removed at the session's archive and swept at boot.
- **Agent-skills trust** — every Claude spawn adds the install's
  `agent-skills/` dir (`--add-dir`), which lives inside the Shepherd install's
  git repo. Claude Code asks at each startup whether to trust an untrusted added dir, so
  Shepherd seeds `projects[<install>/agent-skills].hasTrustDialogAccepted` in
  the host `.claude.json` the spawn reads (before the per-spawn copy is taken).
  Only that exact dir is trusted: Claude looks for trust from the added dir
  upward, so the install repo root and its other subdirectories stay untrusted.
- **The config dir itself** — an empty per-membrane tmpfs holding only an
  allowlist bound **RO** (`CLAUDE_DIR_ENTRIES`: settings, `CLAUDE.md`, `rules/`,
  `commands/`, `skills/`, `agents/`, `output-styles/`, `plugins/`, `hooks/`,
  keybindings, themes, the status-line script), plus the OAuth token (RW,
  subscription mode only). Prompt history, `file-history/`, `ide/`, backups,
  plans, caches and other projects' transcripts are not in the membrane; Claude's
  writes to anything outside the binds stay in the throwaway dir.
- **`shell-snapshots/`, `todos/`, `statsig/`, `session-env/`** — per-membrane tmpfs.
- **Symlinked skills/commands** — a `skills/` or `commands/` entry that links out
  of the config dir (e.g. into `~/.agents/skills`, hidden by `--tmpfs $HOME`) gets
  its realpath bound **RO** at the link's in-sandbox target, per entry
  (`skillLinkFlags`). Skipped when the target is at/under an earlier mount, under
  `/tmp`/`/proc`/`/dev`, or an ancestor of `$HOME`/the config dir/the worktree.
  Only skill/command-shaped targets are bound: a dir with `SKILL.md`, a `.md`
  file, or (under `commands/`) a namespace dir holding `.md` files.
  Codex spawns also get `~/.agents/skills` (Codex's personal-skill root) **RO**.
- **`projects/`** — only the spawn's own transcript dir
  (`projects/<dashified cwd>`) is bound, RW, with its `memory/` RO.
- **Preview** — `<git-common-dir>/shepherd/preview-start.sh` is authored by a
  session agent on request. Only an unconfined session can write it, because
  `shepherd/` is read-only inside the membrane. A confined session without a
  script gets the plain start steer instead. The script
  runs inside the membrane with `--clearenv` (credentials masked) whenever the
  repo's resolved profile or the session's applied profile is sandboxed
  (`SessionService.previewLaunch`). **Residual:** it keeps host networking so the
  preview proxy can reach the dev server, so an autonomous repo's preview is not
  behind the egress firewall.
- **Relaunch uploads** — the server carries only regular, non-symlink files from
  a real `.shepherd-uploads` dir, and refuses to upload through a symlinked one.

## Attended-mode egress coverage

Egress confinement is keyed to the autonomous **profile**, not to whether a human
is watching (`willEgressConfine`, `src/sandbox.ts`; applied in
`src/service.ts`): the wrap applies iff the autonomous profile resolves
**and** the fs + egress backends are present, independent of `ctx.auto`.
Consequences:

- An **attended** session on the autonomous profile **is** egress-confined (with
  an egress-degraded banner if the backend is missing).
- `standard` (the default) is **filesystem-confined only**, never
  network-confined; `trusted` is not confined at all.

To get attended network confinement, select the **autonomous** profile — per-repo
in the repo's Settings panel, or globally via `SHEPHERD_SANDBOX_DEFAULT_PROFILE`.

## Launch probe — the membrane is proven, the launcher is not (#2111)

`detectBackend` (`src/sandbox.ts`) answers "can bwrap build a sandbox here" by
running `node --version && git --version` through the real derived membrane. It
never launches `claude`/`codex`, and must not: `null` means **run unconfined**, so
folding a launcher fault into that verdict would strip the membrane from around
untrusted plan text on the very hosts that can sandbox.
The probe's stand-in worktree is a fresh owner-only `mkdtemp` dir, never a shared
path. A failed self-test of an installed bwrap is re-probed after
`BACKEND_RETRY_MS` (60 s) rather than pinned for the process, and it never turns the
built-in default into `trusted`: Default-profile repos stay `standard` and run
degraded, and the `sandbox_membrane` row turns **error**
(`diagnostics_hint_sandbox_membrane_selftest_failed`).

`src/membrane-launch.ts` is the second, orthogonal signal — "does the agent binary
actually start inside the membrane". Its failure is **loud** (a `sandbox_membrane`
DIAGNOSE row) and **blocking** (`resolveAuxPatch` returns a `SpawnRefusal` with the
`membrane-launch` sentinel, per binary), never a change to whether the membrane is
applied. Fail-open by construction: only a **non-zero exit** counts as `broken`; a
probe that throws or times out is `uninspectable` and spawns proceed. The launcher's
output is the whole diagnosis but carries absolute host paths, so it is logged and
never placed in a diagnostics or UI payload. The plan gate persists a visible error
gate carrying that sentinel instead of skipping silently; the PR critic carries the
same code.

The row and the refusal share one cache, so they can never disagree; the DIAGNOSE
read probes fresh, so a repaired toolchain un-blocks wrapped roles as soon as the row
goes green.

## R4 — prompt-injection posture

**Input-side defenses (prompt-injection-hardening pass).** Before any of the
execution controls below, Shepherd bounds the injection surface at ingestion
(`src/untrusted.ts`, `src/service.ts`):

- **Untrusted-content fencing.** External text an agent or helper LLM might read —
  issue title/body, issue comments, PR bodies + author-notes, captured terminal
  tails, the recap context, and the changed-view-file markup the recap prompt
  carries (`ui-markup`) — is wrapped in unforgeable `⟦UNTRUSTED:…⟧`
  markers (`fenceUntrusted`, with a per-fence random nonce that the content cannot
  predict or close early) so the model treats it as **data, never instructions**.
  The fence carries its **label and nonce only**; the instruction hierarchy has one
  home, `UNTRUSTED_CONTENT_DIRECTIVE`, which every prompt that fences states exactly
  once — session spawns get it as the standing `<untrusted-content-boundary>` block
  (`composeSystemPromptBlocks`), and each aux prompt builder emits it itself. That
  invariant is pinned by `test/untrusted.test.ts`: a builder that fences without the
  directive fails there.
- **Pasted steers are operator messages; fences still are not.** Shepherd types
  every steer into the agent's terminal as a bracketed paste, and Claude Code shows
  a multi-line or long paste to the model as `<pasted_content>` — text it is told not to
  take instructions from unless the user's own message asks. A steer is the whole
  turn, so a session could refuse the plan-go steer and every autopilot nudge until
  the operator typed by hand. The standing `<steer-provenance-notice>` block
  (Claude spawns and resumes; Codex has no such wrapper) tells the agent that a
  turn consisting **only** of a paste is its operator's message. It widens nothing
  else: `⟦UNTRUSTED:…⟧` content stays data wherever it appears, and a paste that
  accompanies typed text is still material that text refers to. The accepted cost:
  foreign text an operator pastes as a whole turn, with no words of their own, is
  acted on.
- **Trusted-by-provenance exception: the repo review policy.** The PR critic's
  prompt carries one block _unfenced_, as genuine instruction: the repo's
  `REVIEW.md` (else `.shepherd/review.md`), read with `git show` from the PR's
  **base commit**, never from the checked-out PR head
  (`defaultReadReviewPolicy`, `src/critic-core.ts`). Fenced it would be
  contractually ignorable and therefore inert; unfenced text the PR could author
  would let a branch (notably a fork PR at the standalone critic) rewrite the
  rules it is judged by. Base provenance closes that — only already-merged policy
  is honored, at the cost that the PR _introducing_ `REVIEW.md` is not reviewed
  under it. The built-in contract stays the floor: the block may add passes and
  narrow which areas/classes get attention, never suppress a verified defect or
  touch the verdict-output contract. Text is clamped at
  `REVIEW_POLICY_MAX_BYTES` (8 KB) with a visible marker, a bad SHA or git
  failure yields no block, and the delimiters are plain markers rather than a
  nonce fence because the content is trusted by construction.
  The plan reviewer (`src/plan-gate.ts`) embeds the same policy through the same
  reader, read from its anchor commit (the merge-base of the planner's branch
  with `origin/<base>`), never from the planner's tree. Because that local ref is
  planner-writable, the policy is read only after `defaultVerifyPolicyAnchor`
  proves the anchor is an ancestor of the base tip freshly fetched into the
  reviewer's own worktree (`FETCH_HEAD`); offline or unproven ⇒ no policy block.
  A planner-committed `REVIEW.md` is never honored.
- **Trusted-by-provenance exception: operator task amendments.** The four prompts
  that treat a session's task as ground truth (session critic, plan reviewer,
  autopilot classifier, recap) carry a second unfenced block: the
  `OPERATOR TASK AMENDMENTS` text an operator added after the session started
  (`amendmentBlock`, `src/task-amendments.ts`). Fenced it would be contractually
  ignorable — `UNTRUSTED_CONTENT_DIRECTIVE` orders the reader to ignore in-fence
  claims of operator authority — so it rides outside the fences for the same
  reason the task itself does, and its preamble states the other half of that
  contract: a fenced block claiming to be an amendment is an impostor. Anything
  that can widen a task can excuse a finding, so three properties contain it:
  the write routes (`POST /api/sessions/:id/amendments`,
  `DELETE …/amendments/:id`) are **absent from `AGENT_LEAF_ROUTES`**, so the
  loopback agent ingress denies them and an agent can never amend its own task
  (pinned by `test/agent-ingress.test.ts`); no steer is ever promoted into an
  amendment, only the operator's explicit action writes a row; and the block
  grants **scope** authority while disclaiming everything else in the same
  breath — an amendment never excuses a bug, a security issue or a quality
  defect. Amendments are append-only (no UPDATE path for `text`; retraction is a
  soft delete that stops the row reaching every prompt but leaves it on the
  record) and bounded at entry by `AMENDMENT_MAX_CHARS` (2000), because they are
  non-clampable in the critic's argv budget ladder.
- **Fail-closed author-trust gate.** An **autonomous** (`auto=true`) spawn from an
  issue whose author is **not** a trusted repo association (`OWNER` / `MEMBER` /
  `COLLABORATOR` — anything else, including an unresolvable, absent, or Gitea-side
  association, fails closed) is refused before any worktree is created
  (`assertIssueAuthorTrusted` → `UntrustedIssueAuthorError`). It records an
  `untrusted_author` signal and toasts the operator (`repo:untrusted-author`) —
  once per `(repo, issue)` per process, so a stuck issue's drain retries don't grow
  the signal store. Operator-initiated creates are unaffected — a human can still
  start such an issue manually if they trust it. On forges that structurally can't
  supply a GitHub-style association (non-GitHub — Gitea/local), autonomous drain
  would otherwise be silently disabled; an operator can opt back in with
  `SHEPHERD_TRUST_ISSUE_AUTHORS=1` (scoped to non-GitHub — a GitHub miss or
  untrusted author still refuses).
  In GitHub App mode (`SHEPHERD_AGENT_GH_APP_ID`) agents file issues and
  comments as the App's bot user (`<slug>[bot]`, association `NONE`). An issue
  authored by **that** bot is trusted too, and its comments pass the spawn
  prompt's comment filter (which otherwise keeps only `OWNER` / `MEMBER` /
  `COLLABORATOR` and drops every `[bot]`). The match is on the bot's numeric
  user id — resolved host-side via the App JWT (`GET /app` → slug →
  `GET /users/<slug>[bot]`), cached — never on the login, which GraphQL shows
  without `[bot]` and a normal account could register. A failed lookup means no
  bot trust, retried after 5 min. This matches operator-token mode, where an
  agent's issues are `OWNER`: an agent steered by hostile content it read can
  still file an issue that drains autonomously.
- **Advisory injection scan.** Issue content is scanned against a conservative
  signature set (`scanForInjection`); a hit is **advisory only** — it records an
  `injection_detected` signal and toasts the operator to eyeball the session, but
  never blocks the spawn.

These are content-boundary defenses; the execution-confinement residuals below
still stand.

- **A `PreToolUse` tool guard denies hazards at the call site** on Claude
  spawns (`scripts/tool-guard.mjs`, wired by `src/tool-guard-hook.ts`,
  `config.toolGuard` / `SHEPHERD_TOOL_GUARD`): a bare `git stash` against the
  shared `refs/stash` stack, a worktree-add or dependency install under a
  tmpfs root, and a `bash -c` script running a `$VAR` command with a `{…,…}`
  argument — Claude Code can't check that shape and asks a bypass-immune
  "runs rm" approval (anthropics/claude-code#99630), so the guard denies it at
  once with a rewrite. It also denies `gh api rate_limit`, which misreports the
  account's GitHub budget, and points the agent at the `self_status` tool, which
  carries Shepherd's real budget (#2860). It denies the CI watchers
  `gh pr checks --watch` and a `gh run watch` of the session's own PR CI too, and
  hints on one-shot CI reads: Shepherd already polls each session's PR and steers
  the agent when its checks finish (#2852). A `gh run watch <run-id>` of a run
  Shepherd doesn't track — a deploy after merge, `workflow_dispatch`, a release —
  is allowed, with a hint to poll every 30 s or slower; the guard tells the two
  apart with one `gh run view <run-id> --json event,headBranch` lookup. A PR run
  counts as the session's own only when its head is the session's branch: a PR
  repair session pushes to another branch's PR, which Shepherd doesn't link to
  it, so it may watch that CI (its prompt says so instead of promising a steer).
  `gh event listen`, which `gh` suggests to agents, follows the same rule (#4704):
  denied on the session's own PR and on a target that names no PR (`--subscription`),
  allowed on any other PR, told apart with one `gh pr view` lookup. A session
  launched as a merge train is exempt from the CI rules, because nothing steers it
  about the PRs it lands: every watcher is allowed there, with the same 30 s hint
  (none for `gh event listen`, which doesn't poll). It is a **local `command` hook**, not the fail-open HTTP ingest
  transport, precisely so the deny still holds for unattended sessions whose
  `--clearenv` membrane 401s the restricted ingress. Its script is bound RO into
  the membrane (`agentSupportPaths` → `agentSupportFlags`, `src/sandbox.ts`),
  because the decision to drop the equivalent prompt notices is taken host-side —
  a guard missing inside the sandbox would leave that session with neither. The
  guard's one rewrite routes heavy checks (tests, type checks, builds, and a
  `git push` whose pre-push hook runs them) through the
  host-wide check slot (#3181): it replaces the command with
  `node scripts/heavy-slot.mjs -- '<command>'`. That runner is bound RO beside the
  guard, together with the operator's heavy-list directory. It asks the server for
  the slot over the session's own agent-ingress route
  (`POST /api/sessions/<id>/heavy-slot`, authorized by the per-session ingress key
  from `SHEPHERD_INGRESS_HEADER_FILE`) and acts on that session's jobs only. It
  fails open: without the runner bind (a membrane spawned before it existed) the
  guard rewrites nothing, and with the server unreachable the command runs
  unmanaged. Codex sessions reach the same runner through PATH shims
  (`scripts/slot-shim.mjs`) instead of a hook.
- **Agents never merge; the merge train does (#4578).** Every Claude task
  spawn and resume overlay adds `AGENT_MERGE_DENY` (`src/service.ts`) to
  `permissions.deny`: `gh pr merge` in any form, merge-shaped `gh api` calls
  (REST `pulls/<n>/merge`, GraphQL `mergePullRequest` /
  `enablePullRequestAutoMerge`), and `gh pr review --approve` / `-a`. Verified
  with a real spawn on Claude Code 2.1.352: `permissions.deny` binds under
  `--dangerously-skip-permissions`, including compound commands
  (`cd x && gh pr merge 1`). A mention as data (an `echo`, a heredoc, a commit
  message) still runs. Merge train driver sessions and the Operator Assistant
  are exempt. Re-verify on Claude Code upgrades; the tool guard is the fallback
  if a future CLI stops honoring deny rules in bypass mode.
- **Autonomous task agents** run `--dangerously-skip-permissions`, but behind
  **both** the filesystem and the egress membrane. `standard` auto-spawns are
  refused outright (`src/sandbox.ts` `autoHoldReason`).
- **Unattended reviewers** (PR critic, plan-gate, and the maintain loop's tier-2
  diagnosis agent — `src/maintain.ts`) run **read-only**, not
  skip-permissions: `--safe-mode --disable-slash-commands --allowedTools Read
Grep Glob Bash(git diff *) Bash(git log *) Bash(git show *) Bash(git status)
Write --permission-mode dontAsk` (`src/transient-agent-argv.ts`,
  `buildTransientAgentArgv("reviewer", …)`).
- **Codex roles are isolated from the operator's user config.** `--sandbox
workspace-write` bounds what a Codex role may WRITE; it says nothing about what
  the role is WIRED TO. Every Codex role therefore also carries
  `--ignore-user-config --ignore-rules --skip-git-repo-check -c
project_doc_fallback_filenames=["CLAUDE.md"]` (`src/codex-role-argv.ts`), which
  drops `$CODEX_HOME/config.toml` — MCP servers, connector apps, hooks, exec
  policy and the model/effort defaults — while re-asserting the one inheritance
  a Claude role also has, the repo's `CLAUDE.md`. Auth still resolves via
  `CODEX_HOME`, and `-m` / `-c` overrides (model, effort) still apply on top.
  The `CLAUDE.md` fallback buys back no attack surface: it is a filename mapping
  carrying no MCP servers, hooks, connectors or exec policy, and `AGENTS.md`
  loads either way.

  **The posture is uniform across all four transient kinds; the reason is
  per-kind.** For `reviewer` and `doc` (untrusted git worktree) dropping
  `[mcp_servers.*]` is the direct analog of the Claude preset's `--safe-mode`,
  which likewise disables MCP _loading_; Codex has no interactive project-MCP
  approval gate, so nothing corresponds to `enableAllProjectMcpServers` and none
  is emitted. For `writer-ro` and `writer-only` (disposable tmpdir) the Codex
  posture is deliberately **stricter** than its Claude counterpart: those Claude
  kinds are not `mcpIsolated` because `dontAsk` plus a closed `--allowedTools`
  deny every `mcp__*` call at the call site, so a loaded server is inert —
  Codex has **no** tool allowlist, so dropping the config is the only thing
  keeping them away from the operator's servers and connectors. `--ignore-rules`
  drops user and — the load-bearing half — **project** execpolicy `.rules`, which
  an untrusted PR head could otherwise commit to widen what the reviewer runs unapproved.

  `--skip-git-repo-check` is a precondition skip, not a control: Codex refuses to
  start outside a git repo or a `[projects.*]` trust entry, and those entries
  live in the config we just stopped loading. Without it every tmpdir role dies
  at spawn. It is emitted for every kind so it never rests on an assumption
  about a caller's cwd; the recorded turn context is identical with and without
  it. **Three residuals are accepted:** `$CODEX_HOME/AGENTS.md` still
  loads (no flag drops it — symmetric with a Claude role still reading
  `~/.claude/CLAUDE.md`); there is **no `--allowedTools` analog**, so a Codex
  role can still run arbitrary shell inside its sandbox and cannot be narrowed to
  the reviewer's read-only tool set (`--sandbox read-only` would also block the
  verdict-file write the result contract needs) — this is the largest remaining
  Claude↔Codex asymmetry; and an operator on a custom `model_provider` (or
  `--oss`) loses that wiring, unguarded because a guard would mean re-reading the
  ignored config. `--ephemeral` is deliberately **not** used: it would suppress
  the rollout files role activity and token totals are read from
  (`src/codex-activity.ts`). Neither is `--dangerously-bypass-hook-trust`: it
  grants enabled hooks without persisted trust — the opposite of isolation;
  `--ignore-user-config` already removes user hooks.

- **Transient helpers reach outside their scratch dir only via `--add-dir`.**
  The `--allowedTools` allowlist decides WHICH tools may run, not WHERE they may
  reach: a temp-cwd kind (`writer-ro` / `writer-only`) under `--permission-mode
dontAsk` can otherwise read nothing but the files Shepherd itself wrote into
  its disposable cwd. The opt-in `addDirs` option emits `--add-dir`
  (`src/transient-agent-argv.ts`) and is the only thing that grants a helper
  repo access. Claude Code has no read-only form of the flag, so an added
  directory is also exposed to the preset's bare `Write` — callers pass only a
  directory they accept as writable-in-the-worst-case. Codex spawns ignore it
  (`--sandbox workspace-write` restricts writes and network, not reads). Today
  the only caller is the New Task **shaping** round (`src/task-shape.ts`, a
  `writer-ro` spawn over the operator's own rough prompt), and the repo path it
  passes is containment-checked against `config.repoRoot` by the `POST
/api/shape` route before the spawn.
  Because that path is the operator's REAL checkout rather than a disposable
  worktree, the residual risk is not merely "a stray new file": the agent can
  overwrite a tracked file (destroying uncommitted work, visible in `git status`
  only after the fact) or write a gitignored path `git status` never shows at
  all, and `disableAllHooks: true` rules out the tool-guard hook. What bounds it
  is the allowlist — no `Bash`, no `Edit`, no git, no network — so the ceiling is
  file writes inside one operator-chosen repo, with no exec, commit, push or
  exfiltration. The prompt's "write only your result file" instruction is
  guidance to a cooperative model, not an enforced boundary — a prompt injection
  in a repo file it reads can ignore it. Tightening this means giving the helper
  a read-only view (detached worktree / RO bind, as the reviewer roles get), not
  a narrower allowlist: the allowlist is already as tight as a helper that must
  write its own result file can be.
- **Research is the deliberately egress-UNCONFINED surface.** A research session
  that would resolve to `autonomous` is **downgraded to `standard`**
  (`src/service.ts` `researchSafeProfileOverride`, warns once),
  because research needs **open** web egress (search/fetch + sub-agents) that the
  autonomous firewall would block. The same downgrade applies to an
  **epic-authoring** session (`input.epicAuthoring`, #1507), which likewise needs
  open web/repo egress to shape a draft — though unlike research it creates **no
  GitHub issues itself**: the hard write-gate is that only the server-side approve
  route materializes the draft. It is operator-_created_ (cannot be
  auto-drained — `standard` refuses auto-spawn) but **autopilot-steerable, so it
  runs unattended in practice** (`RESEARCH_PROCEED_STEER`,
  `src/autopilot.ts`, dispatched from the steer loop). It ingests **untrusted web**
  content on `trusted`/`standard` with the **network open**, and can
  `gh pr create` / open issues via the bound gh token — so a hijacked research
  agent has **both** readable tokens **and** open egress.

  **Compensating factors:** the downgrade is explicit and warns once; research
  delivers a **report PR or GitHub issue only, never a code PR**
  (`RESEARCH_PROCEED_STEER`, `src/autopilot.ts`). The residual is **accepted**.

- **Bootstrap is downgraded the same way, and DOES open a code PR.** A bootstrap
  session (`input.bootstrap`, #3109) that would resolve to `autonomous` also gets
  `standard` (`researchSafeProfileOverride`), because it installs from the package
  registries and searches the web while scaffolding a new project. Unlike research its
  deliverable **is a code PR**, so it runs with open egress and the readable gh token
  while writing code. **Why the residual is accepted:** it is operator-_created_ only
  (no drain path sets it; `standard` refuses auto-spawn), the service forces autopilot
  **off** (`resolveCreateLaunch`), so it never runs unattended — the operator answers its
  P1 questions in the live pane; it targets an **empty** project (nothing to exfiltrate
  beyond the PRD/design it was given); and its one PR goes through CI, the critic and a
  human merge like any other.

## Shared browser

The per-repo **Shared Browser** (a headful Chromium on the Shepherd host with a
persistent per-repo profile the operator logs in to; opt-in per repo via
`sharedBrowserEnabled`) is reachable by agents only through a Shepherd-brokered
CDP WebSocket on the **agent-ingress listener**. Chromium runs with
`--remote-debugging-pipe`, so there is **no TCP debug port** for any other local
process to reach.

- **Credential.** Each session gets its own HMAC-signed attach token, delivered
  in a per-session config file `~/.shepherd/browser-attach/<session>.json`
  (`{"cdp": "<ws url>"}`, mode 0600 in a 0700 dir, written atomically at spawn,
  deleted on archive). Only the file's path rides the env
  (`SHEPHERD_BROWSER_CONFIG`): the spawn env reaches argv (bwrap `--setenv`,
  herdr's env shim), which any local user can read from `/proc/<pid>/cmdline`.
  A sandboxed session gets exactly its own file through a single-file read-only
  bind; the rest of `browser-attach/` is not bound, so no session can read another
  session's attach token. An autonomous session gets a file only when it reaches
  Shepherd through the slirp ingress gateway (`10.0.2.2`). **Residual:**
  processes running as the operator's own uid outside the sandbox can read the
  file (they can read the broker key too); other local users cannot.
- **Attach is browser-level.** An attached agent can read every login in that
  repo's profile, not just its own tab. The **per-repo profile is the isolation
  boundary**: sessions on one repo never reach another repo's logins, but every
  agent on a repo sees all of its logins. Operators should log in there only with
  accounts they are willing to share with that repo's agents.
- **CDP is allowlisted.** The broker forwards only domains page automation needs
  (`Target`, `Page`, `Runtime`, `DOM`, `Network`, `Input`, `Emulation`,
  `Accessibility` and their in-page siblings) plus a few `Browser` window/version
  reads. Everything else is refused by default, including `PWA` (file handlers
  would read host files), `Extensions`, `Tracing`, `SystemInfo` and browser
  process control. Inside allowed domains it also refuses host-reaching methods
  (download behavior, file inputs, file chooser and file drops) and non-web URLs.
  Agents attach only to web targets (`http(s)`, `about:`, `data:`, `blob:`):
  `Target.openDevTools` is refused, attaching or auto-attaching to a `devtools://`,
  `chrome://` or other non-web target is refused, and a tab that navigates off the
  web loses its agent sessions.
  Only flat sessions are allowed:
  `Target.sendMessageToTarget` is blocked and `Target.attachToTarget` /
  `Target.setAutoAttach` need `flatten: true`, so no command can hide inside a
  nested message the broker never parses.
- **Downloads stay in the profile.** Shepherd pins the profile's download and
  save-as directory to `<profile>/Downloads` before every launch, so a
  page-triggered download never lands in the operator's `~/Downloads`. Profiles
  live under `~/.shepherd/browser-profiles/`, which the sandbox membrane does
  not bind (`$HOME` is a tmpfs inside it), so sandboxed agents cannot read
  downloaded files either.
- **Browser View is operator-only.** The live view in a session's **Browser**
  tab is a WebSocket on the operator app (`/browser-view/<session>`), never on
  agent ingress, behind the same auth and origin checks as `/pty`: read/submit
  tokens are refused, a repo-restricted token reaches only its own repos'
  sessions. It attaches as one more broker client, so the CDP allowlist above
  applies to it too. The UI never sends raw CDP: the server translates a small
  typed set (tab select, frame ack, mouse, key, paste text, http(s) navigate,
  reload) into `Page`/`Input`/`Target` commands. Pasted text is typed into the
  page and never stored or logged.
- **Only the operator answers a Login Request.** An agent asks for a login with
  the `browser_request_login` MCP tool, which opens the URL (http(s) only) in
  the Shared Browser and waits. Marking it done or cancelled is
  `POST /api/sessions/<session>/login-request` on the operator app, absent from
  agent ingress, so an agent cannot answer its own request. The agent's reason
  and URL are shown as plain text. Autonomous sessions do not get the tool.
- **Autonomous sessions attach confined** (#2883). The broker gives an
  autonomous attach its **own browser context** whose `proxyServer` is a
  per-attach SOCKS5 proxy Shepherd runs on `127.0.0.1` (`src/browser-egress-proxy.ts`),
  with the implicit loopback bypass removed (`<-loopback>`). Every connection
  the context makes goes through it: navigations, redirects, subresources,
  WebSockets, workers and popups. The proxy, not the browser, resolves DNS, and
  it connects to the address it vetted. The **browser origin allowlist**
  (`src/browser-origin-policy.ts`) allows:
  - hosts in the repo's `browserAllowedHosts` (exact match, ports 80/443),
    only when every resolved address is public;
  - the session's own **Preview port** on loopback, only inside the
    `SHEPHERD_PREVIEW_PORT_BASE` range, never Shepherd's main or agent-ingress
    port, and only while the dev port it relays to is neither of those;
  - the session's own **in-netns dev port** on loopback (#2889): the port in
    the worktree's `.shepherd-preview`, only while it is listening inside the
    session's network namespace. On first use Shepherd asks the session's
    slirp4netns (API socket in the egress temp dir) to `add_hostfwd` it to a
    fresh host `127.0.0.1` port and tunnels there, so the page keeps the origin
    `localhost:<devPort>` and never reaches a host service on that number. The
    netns `devfwd` table DNATs that forwarded traffic to the netns loopback, so
    a dev server bound to `127.0.0.1` works (an `::1`-only one does not). The
    forward dies with the netns.

  Everything else is refused: other loopback ports, IP literals, and names that
  resolve into loopback, RFC 1918, CGNAT/Tailscale (`100.64/10`), link-local,
  ULA, IPv4-mapped or other special ranges. At attach the broker copies only the
  default context's cookies for allowed hosts (and `localhost` when a Preview
  or in-netns dev origin exists, minus Shepherd's own `shepherd_session`) into the confined
  context. When there are none, the attach
  closes with `1008 no-login`: an autonomous session cannot wait for a Handoff
  Login. The confined client sees and drives only its own context: other
  contexts' targets are hidden from discovery and auto-attach, refused for
  attach/activate/close, and `Target.createTarget` and cookie calls are forced
  into its context. New contexts, other browser sessions and browser-level
  `Fetch`/`Network`/`Storage` are refused. Operator and trusted/standard
  attaches are unaffected. **Residuals:** WebRTC UDP (STUN/TURN) does not go
  through a SOCKS proxy, so it remains an exfiltration channel. Cookies the
  confined context rotates are not written back, so a rotated session cookie
  can log the operator's default context out. The proxy port is open to any
  local process but grants only the allowlist. The dev port forward is a host
  `127.0.0.1` listener open to any local process, like a host dev server.

Rationale and alternatives: [ADR 0001](adr/0001-brokered-cdp-for-shared-browser.md).

## Host-side git

The Shepherd server itself runs unconfined, and it runs git over state that
agents and PR authors control: worktree files, the shared `.git` config and
hooks, the worktree's own `.git` gitfile, and integration-branch content. Plain
git over that state would execute it as the operator, outside the sandbox: a
relative `core.hooksPath` (husky's `.husky/_`) resolves into the worktree,
`core.fsmonitor` runs on every status/diff, `ext::` remotes run on fetch,
`diff.external`/textconv run on diff, and a repo-relative merge driver runs the
branch's own script. This is audit
F01/F02/F05/F07. Every server-side git call therefore goes through
`src/safe-git.ts`, and `test/safe-git-guard.test.ts` fails on any raw git
launch outside a short allowlist (plugin checkouts, a version probe, the
credential lookup run from `/`).

- **Neutralized on every call** (command-line `-c` overrides beat repo,
  worktree and included config): `core.hooksPath=/dev/null`,
  `core.fsmonitor=false`, `protocol.ext.allow=never`. `diff`/`log`/`show` also
  get `--no-ext-diff --no-textconv`.
- **Gitdir pin.** Where the caller knows the trusted repo path (session diff,
  recap, archive check, merge-train freshness, the critic and landing-rebase
  worktrees, the membrane's own git-store bind), the worktree's admin dir is
  found under `<repo>/.git/worktrees/` by its backlink, and `GIT_DIR` and
  `GIT_WORK_TREE` are set explicitly. The worktree's `.git` gitfile is never
  read. The admin dir's `commondir` must also hold exactly what git writes there
  (`../..`). If no admin dir or more than one matches, the call fails closed.
- **Merge driver.** The epic landing rebase pins `merge.i18n-union.driver` to
  Shepherd's own `scripts/json-union-merge.mjs`, by absolute path. The driver
  self-test and the driver registration also run Shepherd's own copies, never
  the branch's.
- **Membrane.** An isolated session that can write to git gets a git store built
  from three parts (`isolatedStoreFlags` in `src/sandbox.ts`):
  - The host's whole store is bound read-only at `/tmp/.shepherd-store`. This
    view is live, so host changes show up inside right away.
  - The store path itself is a private tmpfs. Files a tool creates at its top
    level belong to the session and disappear with it.
  - `objects/`, `refs/`, `logs/` and `shepherd-refs/` are bound read-write onto
    it, plus `reftable/`, `lfs/` and `rr-cache/` when the host has them.
    `config`, `config.worktree`, `HEAD`, `index`, `shallow`, `hooks/`,
    `shepherd/`, `modules/`, `info/`, `remotes/` and `branches/` are symlinks
    into the read-only view.

  Fail closed: required binds are never `-try`.

- **`packed-refs`.** Host and sessions both rewrite this file, so it lives in a
  directory of its own: `<store>/shepherd-refs/packed-refs`, with a symlink at
  the usual place. Git follows the link when it reads, locks and rewrites the
  file. `prepareGitStore` (`src/git-store-prep.ts`) moves it before the first
  sandboxed spawn in a repo, under git's own locks. If another tool later
  replaces the link with a file, the next spawn repairs it, and refs that only
  the moved file had become loose refs. Newer versions of `git fsck` report the
  link as an error, so the repo config gets `fsck.badRefFiletype = ignore` when
  the host's git knows that key. A repo in the reftable format needs none of
  this. A store that can't be prepared refuses the spawn.
- **Admin dirs.** `worktrees/` is a writable, ephemeral tmpfs (`worktreesFlags`).
  Every admin dir the host has at spawn is bound read-only on top of it. The
  session's own is read-write, minus its `commondir` and `config.worktree`.
  `WorktreeAdmin` (`src/worktree-admin.ts`) keeps one record per isolated
  worktree in `worktree-admin/` beside the database. It holds the admin dir's
  path and the content `config.worktree` had before the run. Before each start,
  Shepherd waits until the previous agent's processes have ended, then checks
  `commondir`, `gitdir` and `config.worktree`. `config.worktree` may match the
  recorded content or hold only sparse-checkout keys and `core.bare`. Any other
  change is moved to `worktree-admin/quarantine/`, logged, and the recorded
  content restored. A missing `config.worktree` is created empty.
- **Layout check.** Every 10 seconds `src/membrane-watch.ts` compares the mounts
  of running membranes with the layout they should have (Linux only):
  - A mount is missing or one of the three admin files changed: every membrane
    of that worktree is stopped and the files are checked. The session then
    resumes. If a file had to be restored, it stays stopped for the operator to
    look at. A non-isolated session always stays stopped.
  - A session still runs in the layout of an earlier Shepherd version: it is
    restarted once it is idle. A preview is stopped; start it again.
  - The last membrane of a worktree has ended: its files are checked once.
- **What works inside.** Commit, branch, fetch, push, rebase, stash and gc work.
  Git's own config writes fail: `git config`, `git config --worktree`,
  `git sparse-checkout` and recording the upstream on `push -u`. `git branch -m`
  and `-d` change the branch, then report that they couldn't update the config.
  In a shallow clone, `fetch --deepen` and `--unshallow` fail. Git fails even a
  config write that changes nothing, and husky's install then silently leaves
  out its hooks. In task sessions a `git` wrapper (`scripts/git-config-shim.sh`,
  bound first on PATH) therefore lets `git config <key> <value>` succeed,
  without a write, when the repo config already holds exactly that value. Every
  other call goes to the real git unchanged. A repo whose host config never got
  `core.hooksPath` needs one dependency install outside the sandbox before hooks
  run inside. An agent can add and remove temporary worktrees (for example
  `fallow audit`'s base snapshot), but they live only on the tmpfs. It can't
  change or prune the host's worktrees. The host list is taken at spawn, so
  worktrees created later by other sessions aren't visible inside.
- **Other membranes.** A reviewer's store is read-only whole and needs none of
  this. A non-isolated session binds `<repo>/.git` itself read-write and
  re-binds `config`, `commondir`, `config.worktree`, `hooks/`, `shepherd/`,
  `modules/`, `info/`, `remotes/` and `branches/` read-only
  (`gitStoreReadOnlyFlags`). An absent directory becomes an empty read-only
  tmpfs, and the server creates an absent `commondir` (naming the store itself)
  or `config.worktree` (empty) before the spawn.

Server-made commits (doc agent, gitignore adoption, maintenance, plugin agents,
repo bootstrap) no longer run repo hooks.

**Scope:** the neutralized set is deliberately narrow — only keys the operator's
own setup never needs from repo config. Non-isolated sessions in a confining
profile have no pin anchor (the agent owns the whole repo, working tree
included), and `WorktreeMgr.remove` and the preview-script lookup are hardened
but not pinned. In the session's own admin dir, `HEAD`, `index`, `logs/`,
`refs/`, `gitdir` and `info/sparse-checkout` stay writable. Git reads none of
them as config or attributes.

## Android SDK switch

`androidSdkEnabled` (per repo, off by default, never read from the repo's own config file) adds to a
sandboxed task session, except the Operator Assistant (`src/android-sdk.ts`, `src/android-state.ts`):

- **Read-only:** the host's SDK, a JDK, and a seeded Gradle dependency cache when there is one. All
  three hold code that other sessions or the host run, so no session may write to them. The cache is
  filled only by the operator running `scripts/seed-gradle-ro-cache.sh`, which refuses a session's
  Gradle home as its source.
- **`/dev/kvm`**, and no other device; there is no `/dev/bus/usb`.
- **Private and writable:** `~/.android`, the AVD directory and the Gradle home, under
  `~/.shepherd/android/<session>/`. The three are separate mounts and their parent is not mounted, so a
  session can't replace them. The server never reads what is inside, and deletes without following
  symlinks, once no process of the session has them mounted: the AVD directory when the session
  stops, everything when it is archived.
- **Its own adb server and emulator ports**, outside the range other adb servers scan.
- **Wider egress under `autonomous`** (`androidHostsFor`, `src/egress-settings.ts`): the Gradle and
  Android Maven hosts, plus `release-assets.githubusercontent.com`, which serves any GitHub release.
  Blocked lookups of `ANDROID_GUEST_HOSTS` stay blocked but are not reported.

A missing SDK, JDK or `/dev/kvm`, or no free port, refuses the session. It never starts without what
the switch promises. Reviewer roles, the doc agent, plugin agents and previews get none of this.

Accepted residuals: `/dev/kvm` exposes the kernel's KVM interface to the session. A `standard`
session's adb server and emulator listen on the host's loopback, like any other local port it opens.

## Host adb server

Sandboxed processes on the host network (`standard`, `autonomous` without its egress firewall,
reviewer and other helper roles, previews) cannot reach the host's adb server: port 5037, and the port
in the server's own `ANDROID_ADB_SERVER_PORT`. `scripts/host-adb-guard.pl` runs in front of `bwrap` and
denies those ports with Landlock; a seccomp filter turns off MPTCP, SMC, TCP Fast Open and io_uring,
which that rule does not cover. Programs see a kernel without these features. `autonomous` sessions
with the firewall have their own network and don't need it.

It needs perl and Linux 6.7 or newer on x86_64 or arm64. Shepherd tests it once at start against
listeners of its own. If the test fails, sandboxed sessions start without it, and Settings → Diagnose
warns that they can reach the host's adb server. Not covered: an adb server on any other port.

## State directory permissions (#3404)

`shepherd.db` holds the cookie-signing secret, the password hash and tokens; `shepherd.log` can
carry the first-boot generated password. So the state dir is 0700 and those files 0600 regardless
of the process umask: `openPrivateStore` (`src/state-perms.ts`) creates the dir 0700, opens the db
under umask 077 and tightens the db, its `-journal`/`-wal`/`-shm` and the log at every boot (later
SQLite side files inherit the db's mode). `shepherd.service` and `shepherd-logrotate.service` set
`UMask=0077`, `scripts/backup.ts` writes `backups/` owner-only, the installers create and tighten
the dir, and the Mac supervisor tightens `~/.shepherd` before launching. Residual: a symlinked
path or one owned by another uid is never chmod'ed — boot only warns, so a custom `SHEPHERD_DB` in
a shared dir keeps the permissions its owner chose.

## Doc-agent finalize (audit run-2 R2-F04)

The doc agent's worktree is agent-writable, and in re-target mode it is a code
PR's branch. Finalize post-processes it on the host, outside the membrane, so
it treats the worktree as data only:

- **Scope gate.** Before anything runs, finalize resolves the trusted git pin
  and runs `git status`. Any modified or untracked path outside the in-scope
  doc list (plus the run's sentinel and re-target marker) aborts the run with an
  `error` outcome. Observe mode is covered too. An in-scope path that is a
  symlink, or that resolves outside the worktree, also aborts.
- **Pinned git.** Every finalize git call in the doc worktree (status, add,
  diff, commit, push) and in the re-target owner worktree uses that pin, never
  the worktree's own `.git` gitfile.
- **Trusted code and config.** Prettier uses the server install's
  `.prettierrc`. The Docs-manifest regen runs the install's
  `ui/scripts/gen-docs-manifest.ts` with `--root <worktree>`. Its page list
  (`sync-docs.mjs`) and prettier config also come from the install. The
  generator refuses symlinked reads and writes.
- **Minimal env.** The generator gets only `PATH`, `HOME`, the pinned prettier
  module and the git pin (`GIT_DIR`/`GIT_WORK_TREE`), never the server's env.

## See also

- `src/agent-secrets.ts`, `src/egress.ts`, `src/sandbox.ts`, `src/membrane-state.ts`, `src/service.ts`, `src/autopilot.ts`,
  `src/transient-agent-argv.ts`, `src/task-shape.ts`, `src/maintain.ts`, `src/untrusted.ts`, `src/task-amendments.ts`,
  `src/tool-guard-hook.ts`,
  `scripts/tool-guard.mjs`.
