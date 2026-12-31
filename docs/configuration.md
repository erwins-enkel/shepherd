# Server configuration and integrations

[← Shepherd](../README.md) · [Install](getting-started.md) · [Configuration](configuration.md) · [Operations](operations.md) · [Development](development.md)

Commands use the repository root as the working directory unless noted otherwise.

[Configuration](#configuration)

## Configuration

All via environment variables (`src/config.ts`):

| Variable                           | Default                                                | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHEPHERD_PORT`                    | `7330`                                                 | HTTP/WS listen port                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `SHEPHERD_HOST`                    | `127.0.0.1`                                            | Bind address; loopback-only by default (set `0.0.0.0` to expose all NICs). A `127.0.0.1`, `localhost` or `0.0.0.0` bind also holds `[::1]` on the same port when the host has IPv6 loopback; startup fails if `[::1]:<port>` is already taken                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `SHEPHERD_AGENT_INGRESS_PORT`      | `SHEPHERD_PORT + 1` (e.g. 7331)                        | Pinned loopback port for the auth-exempt agent-ingress listener (hook + agent control-plane callbacks: the build-queue/epic-draft routes and the per-session MCP endpoint). Stable so the URL baked into a live agent survives restarts/deploys; must not collide with the main port, served port, or preview range (validated at startup). Set `0` for an ephemeral port (pre-#1083 behavior).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `SHEPHERD_DB`                      | `~/.shepherd/shepherd.db`                              | SQLite session store path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `SHEPHERD_REPO_ROOT`               | `~` (home)                                             | Repos must live under this root (spawn is confined to it)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `SHEPHERD_ALLOWED_HOSTS`           | `localhost,127.0.0.1,::1,[::1]`                        | Comma-separated origin hostnames allowed for writes + WS (CSRF/CSWSH guard). The node's tailnet name and every `tailscale serve` front for this port are added automatically; if tailscaled isn't up at boot, discovery retries in the background until it answers. Separately, each preview port answers only to a loopback Host/Origin, the node's tailnet name, or one of these hostnames; anything else gets 403.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SHEPHERD_PASSWORD`                | _(auto-generated)_                                     | Single-operator login password. When set, it is authoritative and re-seeded into the persisted password hash every boot; changing it rotates the persisted cookie secret, signing out every browser session (unless `SHEPHERD_COOKIE_SECRET` pins it: rotate that too). Unset → Shepherd reuses the persisted hash, or on first boot generates a strong password, stores its hash, and prints the password to the server log **once**. Browser operators exchange it for a signed session cookie.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `SHEPHERD_COOKIE_SECRET`           | _(generated + persisted)_                              | HMAC secret that signs the browser session cookie. Set it to keep sessions stable across DB resets; rotating it invalidates every outstanding browser session.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SHEPHERD_TOKEN`                   | _(none)_                                               | Optional bearer for CLI/curl/machine clients. When set, `Authorization: Bearer <token>` is accepted as an alternative to the browser session cookie; spawned agents use the loopback ingress instead. Sessions and terminal tabs never inherit it, so the `shepherd` CLI inside them uses the operator's profile.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `SHEPHERD_TRUSTED_PROXY_UID`       | `0` (root)                                             | Kernel UID whose loopback sockets count as the trusted proxy for login/pair throttling (#3368). On Linux, proxy identity headers from a loopback client owned by any other UID are ignored. Set it when your proxy isn't root; Shepherd's own UID re-trusts same-user agents. macOS keeps header-based keys. Invalid value aborts startup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `HERDR_BIN`                        | `herdr`                                                | Path to the herdr binary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `SHEPHERD_CHROMIUM_BIN`            | _(first found on PATH)_                                | Chromium/Chrome binary for the Shared Browser; unset → the first of `chromium`, `google-chrome-stable`, `google-chrome`, `chromium-browser` found on PATH                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `HERDR_SESSION`                    | `default`                                              | herdr session name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SHEPHERD_FORGES`                  | `~/.shepherd/forges.json`                              | Path to the git-host config (see [Git host integration](#git-host-integration))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `SHEPHERD_PREVIEW_PORT_BASE`       | `8001`                                                 | First port in the live-preview range (each agent's preview gets one port)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `SHEPHERD_PREVIEW_PORT_COUNT`      | `16`                                                   | Size of the preview range and maximum concurrent previews                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `SHEPHERD_PREVIEW_SWEEP_MS`        | `4000`                                                 | Cadence (ms) of the dev-port detection sweep across active sessions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `SHEPHERD_PREVIEW_AUTO_SERVE`      | `true`                                                 | Dynamically register/unregister `tailscale serve` mappings as previews bind/tear down; set `0` to map the range manually                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `SHEPHERD_PREVIEW_IDLE_STOP_MS`    | `0` (disabled)                                         | When > 0, a previewed dev server with no proxy traffic for this many ms whose agent is also idle is stopped (SIGTERM→SIGKILL) to reclaim RAM; no auto-wake (restart manually); suggested value `1800000` (30 min). "No traffic" counts only requests through the preview proxy — an idle agent hitting its own `localhost:<port>` directly is not seen, but the idle/done gate keeps it from firing on a server the agent is actively using. Only the process listening on the dev port is killed (the RAM-heavy bundler/server, so most memory is freed); a lightweight parent wrapper like `npm run dev` may linger until the agent's shell reaps it                                                                                                                                                                                                                                                                                                                 |
| `SHEPHERD_TRIM_AUTO_CONTEXT`       | `true`                                                 | Trim the per-turn context of auto-spawned (drain) agents: every optional plugin, Claude Code's bundled skills, and your personal `~/.claude/skills` are disabled per-spawn — catalogs an unattended agent never invokes. The Skill tool and the session repo's own `.claude/skills/` stay available. Interactive sessions are untouched. Set `false`/`0`/`off` as the escape hatch if drain quality regresses                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `SHEPHERD_TRIM_BUILTIN_TOOLS`      | `true`                                                 | Drop Claude Code built-in tools a Shepherd agent never calls from every spawn's per-turn context: task sessions deny Artifact, Workflow, SendFeedback, ScheduleWakeup, ReportFindings and ListAgents (≈ 20k tokens/turn); critic, plan reviewer, recap and the other transient roles are offered only the tools their allowlist can run (`--tools`). A session whose task invokes `/design`, `/workflow-authoring` or `/loop` keeps the tool that command needs; any other session offers **Enable Artifact for this session** (Chat on `/design`, Auto tab), which resumes it with Artifact. Set `false`/`0`/`off` to restore the full tool set (e.g. to use Artifact from any session); takes effect on the next spawn or resume                                                                                                                                                                                                                                     |
| `SHEPHERD_SANDBOX_DEFAULT_PROFILE` | `standard` (`trusted` on hosts where bwrap is missing) | Global default sandbox profile. Applies to every repo whose Sandbox setting is **Default** (`inherit`) — new repos, and any repo with no saved settings. Unset, it is `standard` wherever `bwrap` is installed (a failing self-test, e.g. user namespaces off, runs it degraded) and `trusted` only where it isn't (macOS, no package). Set `trusted` to restore the pre-#2100 unconfined default, or `autonomous` for egress confinement everywhere. Repos upgraded from before #2100 keep `trusted`                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SHEPHERD_AGENT_GH_TOKEN_FILE`     | unset                                                  | Path to a `chmod 600` file holding the github.com token task agents get instead of the operator's own (`gh auth token`) — e.g. a fine-grained PAT scoped to the repos Shepherd works on. Overrides a file-stored operator token too. Set but unusable (missing, group/other-readable, not a single token) ⇒ agents get **no** gh token, never the operator's. Ignored once GitHub App mode is configured. Once either mode is set, the host `hosts.yml` never reaches a membrane. Unset ⇒ agents get the operator token. See [sandbox security](sandbox-security.md)                                                                                                                                                                                                                                                                                                                                                                                                   |
| `SHEPHERD_AGENT_GH_APP_ID`         | unset                                                  | GitHub App mode for task-agent gh credentials: the App's numeric ID, set with `SHEPHERD_AGENT_GH_APP_KEY_FILE`. Each task spawn gets an installation token for the session repo's github.com `origin` only, refreshed in place while the session lives (tokens last 1 h): contents, pull requests, issues write; metadata, checks, statuses, actions read (sandboxed sessions re-run failed CI via the `ci_rerun` tool). Other repos are readable only when listed under Repo settings → Agent → Shared repositories or granted to the session; creating issues in another repo needs its own grant. Wins over `SHEPHERD_AGENT_GH_TOKEN_FILE` and the operator token. Once either var is set, a failure (bad config or key, App not installed, API error, non-GitHub repo) ⇒ **no** gh token, never a fallback. Issues and comments the App's bot user authors count as trusted for autonomous drain (matched by user id). See [sandbox security](sandbox-security.md) |
| `SHEPHERD_AGENT_GH_APP_KEY_FILE`   | unset                                                  | Path to the GitHub App's private key (PEM, `chmod 600` — else App mode fails closed). Read host-side to sign the App JWT; never bound into the sandbox. See `SHEPHERD_AGENT_GH_APP_ID`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

### Per-agent sandbox / permission profiles

Shepherd can wrap each spawned `claude` process in an OS-level filesystem/process sandbox via **bubblewrap (`bwrap`)**. Three profiles are available and selectable per-repo in the repo's Settings panel or globally via `SHEPHERD_SANDBOX_DEFAULT_PROFILE`. A repo's Sandbox setting defaults to **Default** (`inherit`), which follows the global default: `standard` wherever bwrap is installed (degraded if its self-test fails), otherwise `trusted` (#2100). Repos that already had sessions before the upgrade were pinned to `trusted` once, so their behavior did not change:

| Profile      | Sandbox                               | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------ | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trusted`    | None                                  | Unconfined. The fallback default on hosts without bwrap; pick it per-repo as an escape hatch when the membrane causes problems (e.g. an SSH remote that must push).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `standard`   | bwrap membrane                        | Agent confined to its worktree + git object store + read-only allowlisted `~/.claude` entries; blocks `~/.ssh`, `~/.aws`, sibling repos, and other `$HOME` dotfiles, and clears inherited env secrets; no privilege escalation. (The `gh` and `claude` auth tokens it needs stay readable, and `standard` does **not** restrict network egress — see the egress note below.) Opt-in for interactive sessions.                                                                                                                                                                                                                                             |
| `autonomous` | bwrap membrane **+ egress allowlist** | Same filesystem/process membrane as `standard`, **plus** network-egress confinement — outbound is restricted to an allowlist (Anthropic + the forge host + operator extras), all other outbound blocked; this is the defining difference from `standard`. Egress is tied to the **profile**, not to `auto=true`: interactive `autonomous` sessions are confined too, degrading to unrestricted egress with an operator-visible banner if the netns backend is missing, while `auto=true` (drain/autopilot) spawns are refused outright without it. **Required for `auto=true` sessions** — Shepherd refuses to auto-spawn an agent with a weaker profile. |

**Network egress is allowlist-confined for the `autonomous` profile** — shipped in [PR #601](https://github.com/erwins-enkel/shepherd/pull/601), which closed [#551](https://github.com/erwins-enkel/shepherd/issues/551). An `autonomous` agent runs inside a rootless network namespace where dnsmasq resolves **only** allowlisted domains (pinning the resolved IPs into an nftables set) and nft rejects all other outbound. The allowlist is `api.anthropic.com` + `statsig.anthropic.com`, `*.claudeusercontent.com` (the per-artifact hosts Claude Code's `Artifact` tool reaches), the GitHub well-known hosts (`github.com`, `api.github.com`, `codeload.github.com`, `objects.githubusercontent.com`, `uploads.github.com`) when a GitHub forge is configured or none is configured at all (Shepherd's default), each configured forge's own host (a Gitea/Forgejo-only config gets its host, not GitHub's), and operator extras. This is profile-tied, not `auto=true`-tied: interactive `autonomous` sessions are confined too, degrading to unrestricted egress **with an operator-visible banner** when the netns backend is missing, while `auto=true` (drain/autopilot) spawns are _refused_ outright without it. `standard` is **not** egress-confined — it stays filesystem-confined only, outbound open. The membrane still keeps the `~/.config/gh` token and `~/.claude` OAuth credentials readable (the agent needs them to push and to talk to Anthropic), but under `autonomous` that readability is now **defence-in-depth**, not an open exfil channel: outbound can no longer reach an arbitrary host. One honest residual remains — wherever a forge host is allowlisted (GitHub by default), a hijacked `autonomous` agent could still push to an attacker-controlled repo on that host; and `standard` keeps the original unrestricted-egress exposure. See [`docs/sandbox-security.md`](sandbox-security.md) for the full residual posture — the accepted in-membrane token-readability gap (R3) and the prompt-injection posture incl. the deliberately egress-unconfined research surface (R4).

**Backend requirements:** `bwrap` must be installed and unprivileged user namespaces must be enabled on the host. Shepherd runs a self-test at startup; when no sandbox backend is available, repos on **Default** run `trusted` (no banner; Settings → Diagnose shows the sandbox as unavailable once), while a repo explicitly set to `standard`/`autonomous` degrades to unconfined **with an operator-visible banner**, and its `auto=true` spawns are refused until a capable host is used.

**Auto-drain needs `autonomous` or `trusted`:** `standard` is interactive-only, so drain/epic spawns in a repo that resolves to it are held. The Automation panel says so under Auto-drain; switch the repo's Sandbox to `autonomous` (confined) or `trusted` (unconfined).

**Android SDK in the sandbox** (repo settings → Agent, `androidSdkEnabled`, off by default) lets `standard` and `autonomous` task sessions build Android apps and run an emulator. The host needs a complete SDK (`platforms`, `build-tools`, `platform-tools`, `emulator`, `cmdline-tools/latest` and a system image for the host's CPU) at `ANDROID_HOME`, `ANDROID_SDK_ROOT` or `~/Android/Sdk`; JDK 17 or newer at `JAVA_HOME`, under `/usr/lib/jvm` or from mise; and read/write access to `/dev/kvm` for the user Shepherd runs as. If one is missing, sandboxed sessions of that repo are refused, and Settings → Diagnose names it. The switch applies from the next start or resume of a session. Under `autonomous` it also allows the Gradle and Android Maven hosts (`services.gradle.org`, `plugins.gradle.org`, `plugins-artifacts.gradle.org`, `dl.google.com`, `maven.google.com`, `repo.maven.apache.org`, `repo1.maven.org`) and `release-assets.githubusercontent.com`, where Gradle distributions are downloaded from. Blocked lookups the emulated Android system makes by itself (Google service hosts, `ANDROID_GUEST_HOSTS` in `src/egress-settings.ts`) are not reported; a request of your app to one of those hosts isn't either.

Each session has its own Gradle home and downloads its dependencies into it. To save that, fill the shared read-only cache once, and again whenever dependencies changed much:

```sh
scripts/seed-gradle-ro-cache.sh   # copies the dependency cache of ~/.gradle, or of the Gradle home you pass
```

Gradle distributions are not part of it. Running sessions keep the copy they started with.

**Known constraints:**

- SSH-remote repos cannot `git push` from inside the membrane (the `~/.ssh` key dir is excluded). Use an HTTPS remote with the `gh` token instead.
- MCP servers whose dependencies live outside the bound `$HOME` paths (e.g. a server installed in an arbitrary prefix) may fail to load inside the membrane.
- The membrane relies on **OAuth/subscription auth** (`~/.claude/.credentials.json`, which it binds through a Shepherd-synced mirror so host token refreshes reach running sandboxes) in the default **subscription mode**. `--clearenv` deliberately strips `ANTHROPIC_API_KEY` (and all other env), so a `claude` install that authenticates purely via that env var rather than OAuth will fail to authenticate inside `standard`/`autonomous`. In **api-key mode** (Settings → Session) this is reversed: the membrane instead masks the subscription credential with an empty overlay and injects the key via an `apiKeyHelper` script bound into the sandbox — the key is never passed as a raw env var.

The membrane bind set is **host-derived** — Shepherd probes the node/claude install locations and `gh`/gitconfig paths at startup and uses `--bind-try` for optional paths, so no hardcoded path list needs maintenance.

#### Per-repo agent secrets

Some repos need a credential the agent's `gh` token can't stand in for — e.g. a private npm package from GitHub Packages in another org (`//npm.pkg.github.com/:_authToken=${GITHUB_PACKAGES_TOKEN}`), or a provider API key scoped to that repo's project. Give it to that repo's agents under **Repo settings → Agent environment → Secrets** (#4122):

- **Name + value.** The name is the env var the agent sees (`[A-Za-z_][A-Za-z0-9_]*`, max 64 chars, max 32 per repo). Names that would break the session are refused: `HOME`, `PATH`, `GH_TOKEN`, `GITHUB_TOKEN`, `NODE_OPTIONS`, … and the prefixes `CLAUDE_`, `SHEPHERD_`, `ANTHROPIC_`, `CODEX_`, `GIT_`, `LD_`, `DYLD_`, `MISE_`, `BWRAP_`. Values are write-only: after saving, the UI and API show only the name, when it was updated and when it was last injected.
- **Storage.** Host-side in `~/.shepherd/agent-secrets.json` (mode 0600; override the path with `SHEPHERD_AGENT_SECRETS`). Never in the repo, the repo-config file or the database. Machine-local: each Shepherd host keeps its own.
- **Who gets them.** Task agents of that repo only, under every profile (`trusted`, `standard`, `autonomous`). The plan-gate reviewer, critic, doc agent, plugin agents and the Operator Assistant never do.
- **When changes apply.** On the next spawn or resume of a session; running sessions keep the values they started with.
- **Egress.** A secret doesn't open the network. Under `autonomous`, add the host it's used against (e.g. `npm.pkg.github.com`) to **Extra allowed hosts**.
- **Repo instructions.** Drop instructions that override the variable inline (e.g. `GITHUB_PACKAGES_TOKEN=$(gh auth token) bun install`); they would replace the injected value.

Provision a narrow, revocable credential per consumer — e.g. a dedicated classic PAT with only `read:packages`. Every command the agent runs can read it; see [Repo agent secrets](sandbox-security.md#repo-agent-secrets-4122) for the security posture.

A few runtime toggles live in the SQLite `settings` table (`~/.shepherd/shepherd.db`) rather than env:

- **`branchPruneEnabled`** — hourly cleanup of local `shepherd/*` branches whose PR has merged (squash-merges defeat the at-archive ancestry prune, so they otherwise accumulate). **On by default**; disable with
  ```sh
  sqlite3 ~/.shepherd/shepherd.db "INSERT OR REPLACE INTO settings (key, value) VALUES ('branchPruneEnabled', '0')"
  ```

### Git host integration

The Viewport header shows a contextual git rail — **Merge → Redeploy** —
that works against GitHub, Gitea, and Forgejo. Actions use your **git-host**
credentials, never your Claude subscription, so they don't touch the ToS model.

- **GitHub** works out of the box via the `gh` CLI (must be installed and
  authenticated: `gh auth login`). No config entry is required for PR/merge — add
  one only to enable Redeploy or override the merge method.
- **Gitea / Forgejo** (and GitHub Enterprise) need an entry in `~/.shepherd/forges.json`,
  keyed by the remote host. The host is auto-detected from the repo's `origin` remote.

```jsonc
{
  // self-hosted Gitea/Forgejo — issues, PR, merge, redeploy
  "git.example.com": {
    "type": "gitea", // "gitea" (covers Forgejo) or "github"
    "baseUrl": "https://git.example.com", // API base (include :port if non-standard)
    "token": "<personal-access-token>", // repo + actions scopes
    "deployWorkflow": "deploy.yaml", // workflow_dispatch file for Redeploy (optional)
    "mergeMethod": "squash", // squash | merge | rebase (default: squash)
  },
  // github.com entry is OPTIONAL — only needed to enable Redeploy
  "github.com": { "deployWorkflow": "deploy.yml" },
}
```

Notes:

- The file holds a token in plaintext — `chmod 600 ~/.shepherd/forges.json`.
- A missing or malformed file is non-fatal: GitHub PR/merge still work via `gh`;
  self-hosted hosts simply show no rail.
- Merge deletes the head branch by default. Redeploy targets the session's base
  branch and requires `deployWorkflow` (the host's CI must support
  `workflow_dispatch`).

#### Entire (experimental)

[Entire](https://entire.com) support covers **pull requests only** (Entire calls them changes), and
only for repos hosted there (`/et/<project>/<repo>`), not for GitHub mirrors (`/gh/…`). It is off
until you connect a host. There is no issue list, drain, epic or CI log view for these repos: start
tasks with a prompt.

1. Open **Settings → Workspace → Entire (experimental)** in Shepherd. Under **Set up the service
   account on Entire** it shows the [Entire CLI](https://docs.entire.com) commands that create a
   service account, give it `writer` on a repo and create its secret. Run them yourself: Shepherd
   never runs the Entire CLI, which would act with your full account. Grant only the repos Shepherd
   should work in. A secret lasts 90 days unless you pass `--expires-in-days` (365 at most).
2. Enter the git host (the one in the clone URL, `<region>.entire.io`), the secret and the lifetime
   you gave it, then select **Test**. Shepherd logs in and lists the repos the account reaches.
   **Save** tests again and stores the secret; restart Shepherd to apply it. A new service account
   or grant takes a few seconds before it works.
3. Let git sign in with Shepherd's short-lived token: **Add the line** in the same place adds the
   config Shepherd writes beside its database to your global git config. By hand:

   ```sh
   git config --global --add include.path ~/.shepherd/entire-git/gitconfig
   ```

   This also applies to your own clones: git signs in to that host as the service account, and
   `entire://` remotes on it go over HTTPS. The Entire CLI is not needed for that.

4. In the repo's settings on Entire, switch on the **findings gate** with minimum severity `high`.
   The critic posts a blocking verdict as a `high` finding and resolves it after a clean re-review.
   Without the gate the finding is only a note, and Entire won't hold a merge for it. For Shepherd's
   draft mode, also switch on the **approvals gate**: Entire keeps no draft state without it, and
   Shepherd then refuses to open a draft.
5. Leave Entire's own auto-merge off, so Shepherd's merge rules decide.
6. If you use Shepherd's auto-merge, turn on **Merge without CI** in the repo's automation settings
   for repos where Entire reports no checks. It is off by default, and auto-merge then holds every
   such change because nothing checked it.

**Renew:** Diagnose and the Entire settings warn 14 days before the secret expires, counted from the
lifetime you entered, since a service account can't read it from Entire. Create a second secret (an
account can have two), select **Replace secret**, restart, then delete the old one on Entire.

**Disconnect** removes the host from Shepherd and deletes its short-lived token; with the last host it
also removes the line from your global git config. The secret stays valid until you delete it on
Entire.

**By hand:** the settings write `~/.shepherd/forges.json` (or the file in `SHEPHERD_FORGES`), mode
`0600`, and leave other hosts in it alone. You can edit it yourself and restart. `tokenExpiresAt` (an
ISO date) is optional; without it Shepherd can't warn you:

```jsonc
{
  "<region>.entire.io": {
    "type": "entire",
    "token": "ent_svc_…",
    "tokenExpiresAt": "2027-03-30T00:00:00.000Z",
  },
}
```

Good to know:

- Agents open the change with Shepherd's `open_pr` tool, since `gh` can't reach Entire, and change its
  title or description with `edit_pr`. The description is the **Intent** of the change's trail; a
  trail that Shepherd's service account didn't create is never edited. Codex sessions don't have
  these tools: they push the branch and ask you to open the change on Entire. Shepherd then finds it
  by branch.
- **Don't merge on entire.com while a re-review is running.** As of API 0.1.0, any push makes Entire's
  findings gate pass, even if it fixed nothing: the critic's finding is still open, but entire.com
  shows "No open findings" and lets you merge. Shepherd refuses the merge, by hand or automatic,
  until the critic has reviewed the new commit and resolved its finding. With the findings gate off,
  you can still merge by hand in Shepherd.
- The secret stays in `forges.json`. Agents can read the short-lived token (at most 10 minutes),
  which carries all the service account's rights, including resolving findings and merging. Entire has
  no git-only token for service accounts, so keep its access narrow. All repos on one host share
  it, so a session in one repo can reach every other repo you granted that account.
- When Entire reports no checks for a change, the critic starts without waiting for any, and you can
  merge by hand. Auto-merge holds the change unless **Merge without CI** is on (step 6).
- Read clean verdicts in Shepherd. Entire stores the critic's summary, but as of API 0.1.0 shows it
  neither on entire.com nor in the change's timeline. Only reviews with findings appear there.
- As of API 0.1.0, Entire answers a service account's comments with a server error. So plain comments
  don't reach the change, such as findings from a review that ended after the merge: read those in
  Shepherd.

### Forking a repo to contribute upstream

To contribute to a GitHub project you don't have write access to, use **Fork a
GitHub repo** in the repo picker (next to _Clone_). Paste `owner/repo` (or a URL);
Shepherd runs `gh repo fork --clone`, which forks it under your account and sets
up the standard topology: **`origin` = your fork**, **`upstream` = the original**.

In this fork mode Shepherd is **upstream-aware**: issues, the PR list, checks, and
the backlog all read from the **upstream** repo (the issues you'd work on, your
upstream PRs), branches push to your **fork**, and a **PR you open targets the
upstream** with its head on your fork (`<you>:<branch>`).

Requires `gh auth login`. The fork is a real, persistent repo on your GitHub
account — Shepherd does not remove it.

**Keep the fork current:** fork rows in the repo picker carry a **⟲ Sync** button.
It runs `gh repo sync` to fast-forward your fork's default branch from upstream and
updates the local clone, so a fresh PR branch starts from current upstream rather
than a stale base. If your fork's default branch has diverged (commits not on
upstream), the sync is declined rather than discarding them — reconcile it on
GitHub.

v1 limitations on a fork (surfaced, not silent — they return GitHub's permission
error if attempted): maintainer-side actions you don't have rights for —
**merging** the upstream PR (the maintainer does that), re-running upstream CI,
renaming upstream branches, requesting reviewers — and **epic / multi-branch**
orchestration.

### Submitting tasks from external agents

The HTTP API the UI uses is open to any client that can reach the core — no
separate endpoint or CORS exception is required. Agents like Hermes can queue
work via `POST /api/sessions`. See [docs/external-task-api.md](external-task-api.md).

### Server-side plugins

Private, out-of-repo extensions can run **in-process** inside the server — loaded at boot
from `~/.shepherd/plugins/` (override `SHEPHERD_PLUGINS_DIR`), so they survive redeploys and
never enter the public repo. A plugin reaches core only through a versioned `ctx` seam
(`onSpawn`, read-only events, scoped state, HTTP routes, status panel), and a missing dir is
a clean no-op. See [docs/plugins.md](plugins.md) for the manifest schema, the `ctx` API,
and the `onSpawn` contract. Plugin secrets (`ctx.secrets`) live in `~/.shepherd/plugin-secrets.json` (mode 0600;
override `SHEPHERD_PLUGIN_SECRETS`). Shepherd also ships **bundled** plugins; the Sentry
plugin (off by default) accepts `SHEPHERD_SENTRY_TOKEN` as a fallback token — see
[docs/sentry.md](sentry.md).
