---
title: Configuration
description: Every environment variable and the per-agent sandbox profiles.
---

Shepherd is configured entirely through environment variables (read in
`src/config.ts`). Per-deployment overrides go in `~/.shepherd/env` (`KEY=value`
lines), read by the systemd unit if present.

A numeric variable expects a bare number — `120000`, not `2m`. For most numeric knobs,
setting one to something non-numeric makes Shepherd log a warning naming the variable
and fall back to the documented default, rather than silently treating the limit as
absent; leaving such a variable empty is the same as leaving it unset. Ports are
stricter: a `SHEPHERD_PORT` that is not an integer in `[1, 65535]` aborts startup with a
message naming that variable. A few variables have their own clamping or fallback rules
— those are noted in the variable's own row below.

Every variable below is also declared in `.env.schema` at the repo root. A gate
(`bun run check:env-schema-docs`, run in CI and pre-push) fails when a `SHEPHERD_*`
variable is declared there and has no row here, so a new knob cannot ship
undocumented ([#2361](https://github.com/erwins-enkel/shepherd/issues/2361)). The
handful of genuinely contributor-only variables are marked `@docsExempt` in the
schema and deliberately absent from this page.

## Drain priority labels

Each repository can configure additional urgent labels in its repo settings (Start & flow ›
Auto-Drain › Priority labels, shown while Auto-Drain is on) or through the existing repo-config API:
`PUT /api/repo-config?repo=<URL-encoded absolute repo path>` with
`{ "priorityLabels": ["ci-gate-rot"] }`, for example for calendar. Read the setting with
`GET /api/repo-config?repo=<URL-encoded absolute repo path>`. Use your normal authenticated
API client and include the existing Origin/CSRF requirements when using browser credentials.

The default is `[]`. These labels share the same priority as `shepherd:priority`, which always
remains active. Within the priority group, issues sort by number ascending, then ordinary issues
follow in number order. Matching is exact and case-sensitive. An issue still needs the repository's
`autoLabel`, and an issue carrying `shepherd:active` stays excluded. This does not preempt running
sessions, add slots, or change epic dependency ordering.

PUT trims and deduplicates label names and rejects empty names and non-string entries. An empty
array clears the setting; omitting the field preserves it. The drain status's `runSummary.next`
remains the ordered issue-number list. Its additive `nextPriority` field explains priority, for
example `[{ "number": 181, "labels": ["ci-gate-rot"] }]`; it includes only prioritized issues in
`next` and is empty in epic mode. The Operator Assistant's drain summary includes these reasons too.

## Core

| Variable                             | Default                                                | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------ | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SHEPHERD_PORT`                      | `7330`                                                 | HTTP/WS listen port                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `SHEPHERD_HOST`                      | `127.0.0.1`                                            | Bind address; loopback-only by default (set `0.0.0.0` to expose all NICs). A `127.0.0.1`, `localhost` or `0.0.0.0` bind also holds `[::1]` on the same port when the host has IPv6 loopback; startup fails if `[::1]:<port>` is already taken                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `SHEPHERD_APP_UPDATE_DIR`            | unset                                                  | Native app-injected private fleet-update handoff directory; contains `update-request` and `shepherd-update.log`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `SHEPHERD_LOCAL_SUPERVISION`         | unset                                                  | Native supervisor opt-in (`1`) for local install metadata on `/api/health`; only honored on loopback.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `SHEPHERD_LOCAL_INSTANCE_ID`         | unset                                                  | Ephemeral per-launch marker supplied by the native supervisor; never persist it. Consistency evidence, not an authentication credential.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SHEPHERD_LOCAL_PASSWORD_FILE`       | _(unset)_                                              | Private one-shot generated-password channel injected by the Mac app. Suppresses the stdout credential banner; the app reads and deletes the file. Do not set manually.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `SHEPHERD_AGENT_INGRESS_PORT`        | `SHEPHERD_PORT + 1` (e.g. `7331`)                      | Pinned loopback port for the auth-exempt agent-ingress listener (agent hook callbacks plus the agent control plane: the build-queue/epic-draft routes and the per-session MCP endpoint). Stable so the URL baked into a live agent's `--settings`/`--mcp-config` survives restarts/deploys; validated at startup against collisions with the main port, served port, or preview range. Set `0` for an ephemeral port (the pre-pinning behavior)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SHEPHERD_DB`                        | `~/.shepherd/shepherd.db`                              | SQLite session store path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `SHEPHERD_BACKUP_DIR`                | `~/.shepherd/backups` (next to the DB)                 | Destination dir for the automated hourly SQLite backups (Linux backup timer); see [Operating Shepherd](/operating/)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `SHEPHERD_REPO_ROOT`                 | `~` (home)                                             | Repos must live under this root (spawn is confined to it)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `SHEPHERD_ALLOWED_HOSTS`             | `localhost,127.0.0.1,::1,[::1]`                        | Comma-separated origin hostnames allowed for writes + WS (CSRF/CSWSH guard). Two sets of hosts are **appended automatically** at boot, so this var is not fully authoritative over the effective allowlist: (1) the Shepherd Capture extension's two fixed IDs (the published Web Store item and the pinned unpacked dev build), so a stock install accepts captures with no pairing step; and (2) every **Tailscale-served host** that fronts this HUD's port — the node's own tailnet name (a direct `tailscale serve`) _and_ any Tailscale **Service** front (e.g. `svc:shepherd` → `shepherd.ts.net`), discovered from `tailscale serve status` at startup ([#1645](https://github.com/erwins-enkel/shepherd/issues/1645)). Only a host that does **not** appear in `tailscale serve status` — a non-Tailscale reverse proxy or custom-DNS front — still needs a manual entry here. Preview-port origins stay rejected regardless (the guard's preview-range check runs before the hostname check). Separately, each preview port answers only to a loopback Host/Origin, the node's tailnet name, or one of these hostnames; others get 403 |
| `SHEPHERD_PASSWORD`                  | _(auto-generated)_                                     | Single-operator login password. When set it's authoritative — argon2id-hashed and re-seeded into the persisted hash every boot; changing it rotates the persisted cookie secret, signing out every session (unless `SHEPHERD_COOKIE_SECRET` pins it: rotate that too). Unset → the persisted hash is reused, or (first boot) a strong password is generated, hashed, persisted, and printed to the log **once**. The browser exchanges it for an HMAC-signed session cookie that gates every HTTP route plus the `/events`, `/pty` and `/browser-view` WebSocket channels                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `SHEPHERD_COOKIE_SECRET`             | _(generated + persisted)_                              | HMAC secret that signs the session cookie. Set it to pin a stable secret across DB resets; rotating it invalidates every outstanding session (the all-sessions kill-switch)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `SHEPHERD_TOKEN`                     | _(none)_                                               | Optional operator bearer for CLI/curl/machine clients: when set, `Authorization: Bearer <token>` is accepted as an alternative to the session cookie. Browser operators use the password login instead; spawned agents don't use this (they reach the server over the loopback ingress). **This is the deployment-provisioned option** — for a client you _install_ rather than deploy (a launcher extension, the Capture extension, a cron job), prefer minting a named token in the HUD under **Settings → Access**, which needs no restart and can be revoked one client at a time ([#2082](https://github.com/erwins-enkel/shepherd/issues/2082)). A minted token also carries a **scope** — `read`, `answer`, `submit` or `full` — chosen when you create it and fixed afterwards, so a read-only client cannot spawn sessions or reach a terminal ([#2083](https://github.com/erwins-enkel/shepherd/issues/2083)). `SHEPHERD_TOKEN` itself is **unscoped**: it is the break-glass credential and always has full reach. Both are accepted at once                                                                                                    |
| `SHEPHERD_TRUSTED_PROXY_UID`         | `0` (root)                                             | Kernel UID whose loopback sockets count as the trusted proxy for `/api/login` + `/api/pair` throttling ([#3368](https://github.com/erwins-enkel/shepherd/issues/3368)). On Linux, proxy identity headers (`Tailscale-User-Login`, `X-Forwarded-For`, `Forwarded`) from a loopback client owned by any other UID are ignored, so a local agent or user can't forge its way into the operator's bucket. Set it when your proxy isn't root (userspace `tailscaled`, a caddy/nginx user); setting it to Shepherd's own UID re-trusts same-user agents. Non-Linux (macOS) has no lookup and keeps header-based keys. A non-integer or negative value aborts startup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `HERDR_BIN`                          | `herdr`                                                | Path to the herdr binary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SHEPHERD_CHROMIUM_BIN`              | _(first found on PATH)_                                | Chromium/Chrome binary for the Shared Browser; unset → the first of `chromium`, `google-chrome-stable`, `google-chrome`, `chromium-browser` found on PATH                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `SHEPHERD_NODE_BIN`                  | _(resolved)_                                           | Explicit `node` binary for the PTY attach helper; when non-empty it wins over resolution outright. Resolution exists because a mise/nvm-managed node is usually absent from the launcher's `PATH`, and without a usable node **every session pane stays black** — so this is the escape hatch when the diagnosed node is the wrong one rather than a missing one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `HERDR_SESSION`                      | `default`                                              | herdr session name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `HERDR_SOCKET_PATH`                  | _(derived from `HERDR_SESSION`)_                       | Unix-socket path for herdr's native JSON-RPC API. When unset it's derived: a non-`default` `HERDR_SESSION` uses its own per-session socket (`~/.config/herdr/sessions/<name>/herdr.sock`); the `default` session uses herdr's top-level socket (`~/.config/herdr/herdr.sock`). An explicit value normally wins — **except** when Shepherd runs inside a herdr pane (`HERDR_ENV=1`) and the value was inherited from that pane while a non-`default` `HERDR_SESSION` is set: the explicit `HERDR_SESSION` then wins (Shepherd prefers its per-session socket and warns), so a dev/test instance can't silently attach to the parent pane's herd ([#1596](https://github.com/erwins-enkel/shepherd/issues/1596)). Set `SHEPHERD_HERDR_IGNORE_SESSION=1` to keep the inherited socket. Consulted by the socket driver and, via `process.env`, by every spawned `herdr` CLI                                                                                                                                                                                                                                                                          |
| `SHEPHERD_HERDR_SOCKET`              | `1` (on)                                               | Talk to herdr over its native Unix-socket JSON-RPC API instead of shelling out to the `herdr` CLI for every call (issues #1529, #1553, #1567). Covers the async read surface plus the entire async write surface — the spawn/teardown/rename writes (`start`/`stop`/`relabel`/`closeTab`) and `send` (writing text to an agent's PTY). Only the synchronous `list`/`read`/`tabs`/`panes` still shell out, because a sync call can't await a socket round-trip without blocking the event loop. It does **not** by itself move the browser terminal onto the socket — that is a separate, still-default-off sub-flag (`SHEPHERD_HERDR_SOCKET_TERMINAL`, below). Default-on since [#2602](https://github.com/erwins-enkel/shepherd/issues/2602), after a production soak. At boot Shepherd pings the socket once and falls back to the CLI driver when it is unreachable or speaks a protocol outside the supported allowlist (logged as `[herdr] socket unavailable` / `not supported; using CLI driver`). Set `0` to always use the CLI driver                                                                                                   |
| `SHEPHERD_HERDR_SOCKET_TERMINAL`     | `0` (off)                                              | Interim sub-flag of `SHEPHERD_HERDR_SOCKET`: set `1` to stream the **browser terminal** of agent sessions over herdr's socket `terminal session control` instead of the node-pty helper (each `/pty` connection attaches directly to the resolved pane; a per-terminal failure falls back to node-pty for a short cooldown so a bad attach doesn't strand the session). Default-off because that stream is a screen-diff/redraw protocol: xterm builds no scrollback and never sees the app's mouse mode, so mobile swipe + desktop wheel scrolling stop working. A live probe on herdr 0.7.3 ([#1639](https://github.com/erwins-enkel/shepherd/issues/1639)) found Claude Code honours `PageUp` but **Codex honours no scroll lever at all**, so flipping this on would make a Codex session's off-screen transcript unreachable. With it off, agent terminals stay on node-pty (scrollable for both providers) even while the socket driver runs everything else. **Clean-terminal sessions are the exception**: an agentless pane can't be attached with `herdr agent attach`, so those always ride the socket bridge regardless of this flag |
| `SHEPHERD_HERDR_IGNORE_SESSION`      | `0` (off)                                              | Escape hatch for the in-pane session/socket conflict ([#1596](https://github.com/erwins-enkel/shepherd/issues/1596)): when Shepherd runs inside a herdr pane and a non-`default` `HERDR_SESSION` disagrees with the pane-inherited `HERDR_SOCKET_PATH`, it normally prefers the session's own socket. Set to `1` to suppress that override and keep the inherited socket (attach to the parent pane's herd), ignoring the `HERDR_SESSION` hint                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `SHEPHERD_FORGES`                    | `~/.shepherd/forges.json`                              | Path to the git-host config (GitHub, Gitea / Forgejo, and Entire as an experiment). See [Git host integration](https://github.com/erwins-enkel/shepherd/blob/main/docs/configuration.md#git-host-integration)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `SHEPHERD_PLUGINS_DIR`               | `~/.shepherd/plugins` (next to the DB)                 | Directory scanned at boot for server-side plugins (private/out-of-repo extensions). Lives alongside the state DB so plugins survive `bun run update` and never leak into the public repo; a missing/empty dir loads nothing. See [Server-side plugins](https://github.com/erwins-enkel/shepherd/blob/main/docs/plugins.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `SHEPHERD_PLUGIN_SECRETS`            | `~/.shepherd/plugin-secrets.json` (next to the DB)     | Per-plugin secret store behind `ctx.secrets` — one mode-0600 JSON file keyed by plugin id, never served by any route or UI payload. See [Server-side plugins](https://github.com/erwins-enkel/shepherd/blob/main/docs/plugins.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `SHEPHERD_AGENT_SECRETS`             | `~/.shepherd/agent-secrets.json` (next to the DB)      | Per-repo agent secret store (Repo settings → Agent environment → Secrets) — one mode-0600 JSON file keyed by repo; values are injected into that repo's task agents at spawn and never served by any route or UI payload. See [Server configuration](https://github.com/erwins-enkel/shepherd/blob/main/docs/configuration.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `SHEPHERD_SENTRY_TOKEN`              | _(none)_                                               | Fallback token for the bundled Sentry plugin when none is saved in its settings panel (Sentry internal integration; scopes `org:read project:read event:read event:write`). See [Sentry](/reference/sentry/)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SHEPHERD_HERDR_UPDATE_LOG`          | `~/.shepherd/herdr-update.log` (next to the DB)        | Audit log for `herdr update`. Written by the transient systemd update unit rather than the server, so the record survives the restart the update triggers — `cat` it when an update left herdr in an unexpected state                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `SHEPHERD_CODEX_UPDATE_LOG`          | `~/.shepherd/codex-update.log` (next to the DB)        | The same, for `codex update`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SHEPHERD_LOG`                       | `~/.shepherd/shepherd.log` (next to the DB)            | Shepherd's app log. The systemd unit appends to it, `shepherd-logrotate.timer` rotates it, and the Operator Assistant reads its tail. Set it only if your unit writes the log somewhere else                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SHEPHERD_ASSISTANT_DIR`             | `~/.shepherd/assistant` (next to the DB)               | Working directory of HUD assistant sessions (Claude or Codex), created with mode `0700` on first use. Provider/model/effort are configured independently under Settings → Assistant. Codex uses private per-session `.codex-runtime/` homes with read-only tools. Shepherd owns its `.claude/settings.local.json`: the rules of Settings → Assistant, rewritten on every change (no env var — set it in the UI)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SHEPHERD_SANDBOX_DEFAULT_PROFILE`   | `standard` (`trusted` where bwrap is not installed)    | Global default sandbox profile (`trusted` / `standard` / `autonomous`) for every repo whose Sandbox setting is **Default** — new repos included. Set `trusted` to restore the old unconfined default — see below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `SHEPHERD_SANDBOX_EXTRA_HOSTS`       | _(none)_                                               | Comma-separated extra entries always allowlisted by the **autonomous** profile's egress firewall, on top of the built-in Anthropic + forge hosts (e.g. `registry.corp.com,pypi.corp.io` for a private package registry). An entry allows exactly that host on TCP 443: `*.example.com` allows its subdomains (not `example.com` itself), `host:port` allows that port instead of 443. Operator escape hatch; no effect on `trusted`/`standard`, which are not network-confined. Per repo, add hosts in the repo settings under Agent environment › Sandbox › Extra allowed hosts (shown while the repo runs Autonomous)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `SHEPHERD_AGENT_GH_APP_ID`           | _(none)_                                               | GitHub App mode for task-agent gh credentials, with `SHEPHERD_AGENT_GH_APP_KEY_FILE`: each task spawn gets an installation token scoped to the session repo instead of the operator's `gh auth token`, refreshed while the session runs. Other repos are readable only when listed under Repo settings → Agent → Shared repositories or granted to the session; creating issues in another repo needs its own grant. Wins over `SHEPHERD_AGENT_GH_TOKEN_FILE`. Once set, any failure (bad key, App not installed on the repo, API error, non-GitHub repo) ⇒ no gh token, never a fallback. Issues and comments the App's bot user authors count as trusted for autonomous drain (matched by user id)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `SHEPHERD_AGENT_GH_APP_KEY_FILE`     | _(none)_                                               | The GitHub App's PEM private key (`chmod 600`); read host-side, never bound into the sandbox                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SHEPHERD_AGENT_GH_TOKEN_FILE`       | _(none)_                                               | `chmod 600` file with one github.com token (e.g. a fine-grained PAT) task agents get instead of the operator's. Set but unusable ⇒ no gh token. Ignored in GitHub App mode                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `SHEPHERD_TRUST_ISSUE_AUTHORS`       | `0` (off)                                              | Opt-in escape hatch for the fail-closed author-trust gate on autonomous (`auto=true`) drain. Set `1` to treat issue authors as trusted on forges that can't supply a GitHub-style `authorAssociation` (non-GitHub — Gitea/local), where autonomous drain would otherwise be silently disabled. Does **not** relax the gate on GitHub, where author trust is verifiable — a GitHub miss or untrusted author still refuses. See the [Security](/reference/security/) page                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `SHEPHERD_TRIM_AUTO_CONTEXT`         | `true`                                                 | Trim the per-turn context of auto-spawned (drain) agents (optional plugins, bundled skills and your personal `~/.claude/skills` disabled per-spawn; the repo's own skills stay available). Other Claude sessions don't get this trim and only drop superpowers by default ([details](#superpowers-in-attended-sessions)). Set `false`/`0`/`off` if drain quality regresses                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `SHEPHERD_TRIM_BUILTIN_TOOLS`        | `true`                                                 | Drop Claude Code built-in tools a Shepherd agent never calls from every spawn's per-turn context (task sessions: Artifact, Workflow, SendFeedback, ScheduleWakeup, ReportFindings, ListAgents; transient roles: only the tools they can run). A session whose task invokes `/design`, `/workflow-authoring` or `/loop` keeps the tool that command needs; any other session offers **Enable Artifact for this session** (Chat on `/design`, Auto tab), which resumes it with Artifact. Set `false`/`0`/`off` to restore the full tool set, e.g. to use Artifact from any session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `SHEPHERD_REVIEW_TIMEOUT_MS`         | `600000` (10 min)                                      | Hard deadline for a single critic run (session critic **and** standalone PR critic) before it is abandoned with an `error` verdict. Clamped to `60000`–`3600000`; an unparseable value falls back to the default. Env-only, deliberately not a UI knob: raise it for a repo whose PRs genuinely outgrow 10 minutes, because the critic restarts from scratch on every retry — so a PR that can't finish inside the deadline is permanently un-reviewable rather than slowly reviewed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `SHEPHERD_USAGE_HOLD_ENABLED`        | `true`                                                 | Queue newly submitted tasks instead of spawning them while account usage is high (auto-released as usage falls). Set `0`/`false` to always spawn immediately                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SHEPHERD_USAGE_HOLD_PCT`            | `80`                                                   | Hold threshold: when the higher of the 5-hour (if the plan has one) / weekly usage window reaches this percent, new tasks are held. Range `0`–`100`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `SHEPHERD_USAGE_HOLD_AUTO_RELEASE`   | `true`                                                 | When on, the ~30 s sweeper auto-starts held tasks once usage drops back below the threshold. Set `0`/`false` to keep held tasks queued until the operator starts (or discards) each one manually from the usage panel in the top bar. Turning the gate off entirely (`SHEPHERD_USAGE_HOLD_ENABLED=0`) still releases all usage holds regardless of this flag; tasks queued until there's room or waiting for another task's PR keep waiting                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `SHEPHERD_USAGE_DOWNGRADE_ENABLED`   | `false`                                                | Companion to the usage hold: when on, every newly spawned agent (main task agents **and** the role agents) runs on `SHEPHERD_USAGE_DOWNGRADE_MODEL` instead of its configured model once usage reaches the downgrade threshold — work keeps flowing, just cheaper. Opt-in (no behavior change when off); set `1`/`true` to enable                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `SHEPHERD_USAGE_DOWNGRADE_PCT`       | `70`                                                   | Downgrade threshold: when the higher of the 5-hour (if the plan has one) / weekly usage window reaches this percent, new spawns are downgraded. Range `0`–`100`; default `70` is deliberately **below** `SHEPHERD_USAGE_HOLD_PCT` (`80`) so usage downgrades first and only later holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `SHEPHERD_USAGE_DOWNGRADE_MODEL`     | `haiku`                                                | Model the downgrade routes spawns to while active — a default-model setting (`auto` / `default` / `<alias>`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SHEPHERD_STANDARD_COMMAND`          | _(bundled German prompt)_                              | Legacy seed for the backlog quick-launch **Standard** issue action. Quick-launch actions now live in the editable steers list, so this value only seeds (or migrates) that one default entry the first time the steers are read; a previously customized `standardCommand` setting takes precedence over it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `SHEPHERD_REMOTE_CONTROL_AT_STARTUP` | `0` (off)                                              | Set `1` to inject `remoteControlAtStartup` into every spawned agent's `--settings`, which **overrides** the operator's own `~/.claude/settings.json`. Default off suppresses Claude Code Remote Control's auto-start and its notification noise for agent sessions; `/remote-control` (`/rc`) still enables it per session from the terminal. UI-configurable + persisted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `SHEPHERD_PROFILE_LOOP`              | `0` (off)                                              | Set `1` to enable event-loop-lag sampling and per-call timing. Diagnostic only, and zero-cost when unset — the instrumentation short-circuits rather than being compiled out, so it can be turned on for one restart without a rebuild                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `SHEPHERD_STUCK_REPORT_DAYS` | `7` | Days per stuck report (Usage → **Needs you**): how often Shepherd writes one on its own and how many days each report reads (1–30) |

## Operator authentication

The login password, cookie secret and break-glass bearer are in **Core** above — they gate
the _operator's_ access to the HUD. The two variables here decide what credential the
_agents_ bill against. The mode is UI-configurable (**Settings → Coding CLI**), and both
values are persisted in the `settings` table: the env only seeds a fresh DB, and a stored
value wins on every later boot.

| Variable                       | Default                 | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------ | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHEPHERD_AUTH_MODE`           | `subscription`          | Auth footing for spawned agents: `subscription` runs them on Claude subscription OAuth; `api-key` bills them against an Anthropic API key instead. Unrecognised values fall back to `subscription` rather than failing the boot. Under `api-key` the raw key is **never** stored — Shepherd writes an `apiKeyHelper` script, hands the agent a credential-less config dir and lets the helper supply the key ([#660](https://github.com/erwins-enkel/shepherd/issues/660)) |
| `SHEPHERD_API_KEY_HELPER_PATH` | _(Shepherd writes one)_ | Point `api-key` mode at a pre-existing `apiKeyHelper` script instead of the one Shepherd manages — for an operator whose key already comes from a vault, keychain or `pass`. Unset, Shepherd owns the helper file. Only the path is ever persisted                                                                                                                                                                                                                         |

## Web push (VAPID)

A keypair is generated and persisted in the `settings` table on first use, so push works
with none of these set. Provide them to pin a stable pair across DB resets — a rotated
keypair invalidates every existing browser subscription, which then has to re-subscribe.

The Android app uses the same Web Push over the phone's Google services. It needs no Google or
Firebase key: Google forwards the messages but can't read them. Phones without Google services
get no push.

| Variable                 | Default                                    | Purpose                                                                                                                                                                                                                                                                        |
| ------------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SHEPHERD_VAPID_PUBLIC`  | _(generated + persisted)_                  | VAPID public key, handed to the browser when it subscribes                                                                                                                                                                                                                     |
| `SHEPHERD_VAPID_PRIVATE` | _(generated + persisted)_                  | VAPID private key. Set it together with `SHEPHERD_VAPID_PUBLIC` or not at all — a half-configured pair cannot sign for the key the browser holds                                                                                                                               |
| `SHEPHERD_VAPID_SUBJECT` | `https://github.com/erwins-enkel/shepherd` | JWT `sub` claim sent with every push. Must be a routable `https:` or `mailto:` URL: Apple's push service rejects a non-routable one (`mailto:shepherd@localhost` and the like) with HTTP 403 `BadJwtToken`, which is why the default is a real URL rather than a local address |

## Native iOS push (APNs, interim)

The native iOS app receives pushes straight from Apple's push service while the shared push
relay is being built ([#2665](https://github.com/erwins-enkel/shepherd/issues/2665)). This needs
the publisher's APNs auth key, so it is for the publisher's own servers only — a self-hoster
leaves it unset and keeps browser Web Push. Native pushes pass the same gates as Web Push
(presence, cooldown, reduced mode, per-device categories). Until the relay lands, the title and
body travel in plain text through Apple.

Set it up in **Settings → Notifications** (operator login only, not with an access token):
upload the `.p8` file or paste its text, enter the key and team IDs, and save. The server checks
the key (it must be Apple's EC P-256 key) and both IDs right away and takes the change without a
restart. The key is stored in `apns.json` beside the database at mode `0600`, and no route ever
returns it — the dialog only shows that a key is on file, since when, and the last APNs error.
The same section lists every registered device (iPhone, Android app and browser) with its categories, a test
send that bypasses presence and cooldown, and removal.

The variables below still work for deployments and override the stored value field by field; a
field set this way is shown read-only in the dialog.

| Variable                | Default                                   | Purpose                                                    |
| ----------------------- | ----------------------------------------- | ---------------------------------------------------------- |
| `SHEPHERD_APNS_KEY`     | _(unset: the stored key, if any)_         | APNs auth key, as a path to the `.p8` file or its PEM text |
| `SHEPHERD_APNS_KEY_ID`  | _(unset: the stored ID)_                  | The key's 10-character ID from Apple's developer portal    |
| `SHEPHERD_APNS_TEAM_ID` | _(unset: the stored ID)_                  | Apple Developer team that owns the key and the app         |
| `SHEPHERD_APNS_TOPIC`   | _(stored topic, else `run.shepherd.ios`)_ | The iOS app's bundle identifier, sent as `apns-topic`      |

## Model, effort and provider defaults

What a **new** session starts on. All five are persisted and UI-configurable; the env value
seeds a fresh DB and an absent or invalid value falls back to the default shown.

| Variable                          | Default       | Purpose                                                                                                                                                                                                                                                                                                                                        |
| --------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHEPHERD_DEFAULT_AGENT_PROVIDER` | `claude`      | Coding CLI newly spawned task sessions use — `claude` or `codex`. Note this also reaches the **role agents**: every role seeded `inherit` (below) follows it, so flipping it globally re-points the critic and planner too                                                                                                                     |
| `SHEPHERD_DEFAULT_MODEL`          | `auto`        | Default Claude model. `auto` means "no stored preference": the New Task picker falls back to its client-side promo suggestion and drain spawns emit no `--model` at all. Any explicit alias applies to both the picker and drain/autopilot auto-spawns                                                                                         |
| `SHEPHERD_DEFAULT_CODEX_MODEL`    | `gpt-5.6-sol` | Default model for Codex sessions, kept separate because the alias spaces do not overlap. `default` emits no `--model` flag and lets Codex choose                                                                                                                                                                                               |
| `SHEPHERD_DEFAULT_EFFORT`         | `default`     | Default reasoning effort. `default` emits no effort flag; the tiers are `low`, `medium`, `high`, `xhigh`, `max`, `ultra`. There is no `auto` tier — unlike the model setting, effort has no promo fallback to defer to                                                                                                                         |

Each engine also has its **own default effort**, set in **Settings → Coding CLI → Default per
engine** next to that engine's model. It has no environment variable: a fresh DB starts both
engines on **Follows global**, which uses `SHEPHERD_DEFAULT_EFFORT` above. Pick a tier there
(or **CLI default**, which emits no effort flag) and that engine starts with it instead —
for example Codex on `gpt-6.1-sol` at `xhigh` while Claude Code keeps following the global
effort. Both engine cards stay editable whichever CLI is the default.

### Where a new session's model and effort come from

The **coding CLI** comes first, in the same order: the task's own pick, a running epic's own CLI,
the repo's **Coding CLI** (automation settings; `agentProvider` on `PUT /api/repo-config`), then
`SHEPHERD_DEFAULT_AGENT_PROVIDER`. A repo on **Inherit** follows a later change of the global
default. New task preselects the repo's CLI and marks it **Repo default**. A repo default model or
effort the CLI cannot run is skipped, and switching the repo's CLI resets such a value to
**Inherit**. **Settings › Coding CLI** lists the repos with their own coding CLI, model, effort or
execution effort under the global defaults (`GET /api/repo-run-defaults`); **Open** goes to that
repo's Agent environment settings.

For model and effort, Shepherd walks this list top to bottom and takes the first level that has a
value:

1. **This task** — a model or effort picked by hand in **New task** (or passed with an Up Next
   start). It applies to that one task only and never changes a default.
2. **Epic, repo or agent environment** — an epic's own engine settings, a repo's
   default-model/effort override, or a role's own CLI/model/effort in the agent environments.
3. **The engine's default** — the model and effort of the engine that is about to start.
4. **The global reasoning effort** — effort only, for an engine on **Follows global**. There is
   no global model: each engine has its own model setting.
5. **The CLI's own default** — `default` emits no `--model` or effort flag.

The engine's default is what you get in these places:

- **New task** preselects the chosen engine's model and effort when it opens and again on every
  engine switch, even after you changed the effort by hand. A dialog reopened within two
  minutes restores what you had picked.
- **Drain and autopilot starts** use the values of the engine the repo starts on.
- **Automatic switch at the weekly limit.** When the default CLI drops below 30% weekly capacity
  and you accept the switch, the substitute becomes the default CLI until the original has room
  again. Everything started in that window runs on the substitute's **own** default — not on the
  effort you meant for the engine it stands in for. Settings names it in the note under
  **Default coding CLI**. A repo with its own **Coding CLI** stays on it: the usage panel names
  the repos set to the exhausted CLI that have sessions running, with their count, and each opens
  that repo's Agent environment settings.
- **Role agents** on CLI `inherit` with effort `default` follow the effort of the engine they
  run on.

### Execution effort for plan-gated sessions

A plan-gated session can plan at one effort and execute the approved plan at another. Its
**Effort** is the planning effort. **Execution effort** (shown in New task while Plan gate is
on) is the effort the agent switches to at **Go**. **Same as planning** means no switch, which
is the default. The New task preselect comes from the repo's override in the automation pane,
then **Settings → Coding CLI**. Drain and autopilot starts use the same two settings. There is
no environment variable.

At Go, Shepherd switches the running agent's effort for **this session only**. It never writes
your Claude Code or Codex settings. Claude Code gets its `/effort` picker; Codex gets
`/model --reasoning=<tier>`. Shepherd then waits for the CLI's confirmation before sending
the Go:

- **Agent busy:** Shepherd sends nothing and holds the Go back.
- **No confirmation:** Shepherd presses Esc to close what it opened and tries the switch once
  more, unless a picker is still open. If that fails too, it holds the Go back. Each miss logs
  an `[effort]` line.
- In both cases the plan panel offers **Retry Go** and **Go at planning effort**; the second
  drops the execution effort and starts as before. An auto-released session waits for you here.
- **The plan is re-gated:** Shepherd switches back to the planning effort, but only on an
  idle agent. If the agent is working, or the planning effort is the CLI default, which
  cannot be restored for one session, it keeps the execution effort. The panel says so; the
  next restart of the agent spawns at the planning effort.
- **Resume or restore** spawns at the effort of the session's current phase.
- **Replace** spawns at the effort you pick in its dialog, which becomes the current phase's
  effort. If the session is executing and you pick the CLI default, both phases fall back to
  the CLI default.

## Role agents

Shepherd's background roles are ordinary agent spawns, each with its own **CLI / model /
effort** triple. The vocabulary is the same for every role:

- **CLI** — `inherit` follows the global `SHEPHERD_DEFAULT_AGENT_PROVIDER`; `claude` or
  `codex` pins the role to one provider regardless of what sessions use.
- **Model** — `default` emits no `--model` flag (with `inherit`, that means the operator's
  global default model); any alias pins it. Tokens are validated against the union of both
  providers' aliases.
- **Effort** — `default` emits no effort flag; otherwise a tier as above.

All are persisted and UI-configurable; the env values seed a fresh DB. The doc agent's and
maintain loop's own triples live with their features, further down this page.

| Variable                      | Default   | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHEPHERD_CRITIC_CLI`         | `inherit` | **PR critic** — reviews a PR's newest push and posts a verdict (the session critic in parallel with CI; the standalone PR critic once CI is green), driving both                                                                                                                                                                                                                                                                               |
| `SHEPHERD_CRITIC_MODEL`       | `default` | Model the critic runs on                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `SHEPHERD_CRITIC_EFFORT`      | `high`    | The one role seeded **above** the global default. The critic is a rigor role: a value resolving below `high` measurably weakens PR review, so Shepherd warns at boot (and on the Settings/PATCH paths) instead of silently accepting it. It still accepts the value — this is a warning, not a floor                                                                                                                                           |
| `SHEPHERD_PLANNER_CLI`        | `inherit` | **Plan-gate reviewer** — adversarially critiques a plan before execution is allowed to start                                                                                                                                                                                                                                                                                                                                                   |
| `SHEPHERD_PLANNER_MODEL`      | `default` | Model the plan-gate reviewer runs on                                                                                                                                                                                                                                                                                                                                                                                                           |
| `SHEPHERD_PLANNER_EFFORT`     | `default` | Deliberately **not** seeded `high` like the critic. The planner has no independent spawn — it _is_ the plan-gate reviewer, which inherits the session's own effort ([#1417](https://github.com/erwins-enkel/shepherd/issues/1417)), so `default` preserves that inheritance and a `max` session reviews its plan at `max`. An explicit tier here overrides that for every session, downgrading high-effort ones and surprising low-effort ones |
| `SHEPHERD_RECAP_CLI`          | `claude`  | **Recap writer** — summarises a session at the archive chokepoint, so the summary outlives the session                                                                                                                                                                                                                                                                                                                                         |
| `SHEPHERD_RECAP_MODEL`        | `sonnet`  | Pinned rather than inherited, preserving the hardcoded default this role had before roles were configurable                                                                                                                                                                                                                                                                                                                                    |
| `SHEPHERD_RECAP_EFFORT`       | `low`     | Summarising a finished transcript is not a reasoning-heavy job                                                                                                                                                                                                                                                                                                                                                                                 |
| `SHEPHERD_NAMER_CLI`          | `claude`  | **Namer** — reads the task prompt and renames the session from its instant heuristic name to a two-to-four-word one, in the background                                                                                                                                                                                                                                                                                                         |
| `SHEPHERD_NAMER_MODEL`        | `haiku`   | Pinned cheap on purpose: this is a constant-cadence classifier that runs on _every_ session, so following a heavy global default would inflate naming cost for no benefit                                                                                                                                                                                                                                                                      |
| `SHEPHERD_NAMER_EFFORT`       | `low`     | As above — a slug is not a reasoning task                                                                                                                                                                                                                                                                                                                                                                                                      |
| `SHEPHERD_LLM_NAMING`         | `true`    | Kill switch for that rename. `0` keeps the instant heuristic name and never spawns the namer                                                                                                                                                                                                                                                                                                                                                   |
| `SHEPHERD_AUTOPILOT_CLI`      | `claude`  | **Autopilot** — the transient stop-classifier that decides an unattended session's next move                                                                                                                                                                                                                                                                                                                                                   |
| `SHEPHERD_AUTOPILOT_MODEL`    | `haiku`   | Pinned cheap for the same reason as the namer: it runs on a fixed cadence for the life of every autonomous session                                                                                                                                                                                                                                                                                                                             |
| `SHEPHERD_AUTOPILOT_EFFORT`   | `low`     | As above                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `SHEPHERD_AUTOPILOT_STEP_CAP` | `10`      | Runaway guard: auto-steers autopilot may spend on one session before it stops and waits for the operator. It bounds cost on a session that is looping rather than progressing. Separately, and not configurable, autopilot hands a Claude session back after two nudges in a row that the agent answered without using a tool                                                                                                                  |

## Review rounds, merge train and spend

`SHEPHERD_REVIEW_TIMEOUT_MS` (in **Core**) bounds a single critic _run_; the two cycle caps
here bound how many runs a piece of work gets before it stops being retried and waits for a
human. Both are clamped, UI-configurable and persisted, with the env seeding a fresh DB.

| Variable                               | Default          | Purpose                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHEPHERD_REVIEW_CYCLES_CAP`           | `3`              | Critic → fix rounds a PR gets before the session escalates to the operator instead of re-reviewing. Clamped `1`–`8`: an out-of-range number snaps to the nearest bound (`20` gives you `8`, not the default `3`), and only a non-numeric value falls back to the default                                                                                                                 |
| `SHEPHERD_PLAN_REVIEW_CYCLES_CAP`      | `5`              | The same for plan-gate adversarial-review rounds, before the plan is escalated to the operator. Clamped `1`–`12`, and independent of the PR cap above                                                                                                                                                                                                                                    |
| `SHEPHERD_AUTOMERGE_REBASE_CAP`        | `5`              | Consecutive auto-rebases the merge train spends on one PR whose base keeps moving under it, before it pauses that PR for the operator. It bounds a rebase loop against a busy `main`, not rebase failures                                                                                                                                                                                |
| `SHEPHERD_EXTRA_CREDITS_DRAIN_CEILING` | `0`              | Account-wide **extra-credit** (pay-as-you-go overage) ceiling, in account currency units, that autonomous drain and autopilot may run past; they pause once measured spend strictly exceeds it. The default `0` means pause on _any_ overage spend, which is the conservative reading — raise it deliberately. Negative and unparseable values clamp to `0`. Persisted + UI-configurable |
| `SHEPHERD_PUSH_COOLDOWN_MS`            | `120000` (2 min) | Collapses repeat web pushes from the same session inside this window, so one busy session cannot flood a phone. `0` disables the coalescing entirely                                                                                                                                                                                                                                     |
| `SHEPHERD_REDUCED_PUSH_MODE`           | `0` (off)        | Set `1` for quieter devices: the push layer then sends only `ready` notifications plus cost alerts, dropping the rest. Global (not per-device); UI-configurable + persisted                                                                                                                                                                                                              |

## Live preview

Detecting the dev servers agents start is platform-specific
([#1912](https://github.com/erwins-enkel/shepherd/issues/1912)). On **Linux**
Shepherd reads `/proc` live. On **macOS** it runs one `lsof` call per refresh and
serves every probe from that short-lived snapshot; previews there stay
**loopback-only**, and stopping one from the UI works but is bounded — the
snapshot must be within `SHEPHERD_PREVIEW_KILL_MAX_AGE_MS` and the candidate
process is re-checked live before any signal, otherwise the stop is refused and
reported as such (see the platform table in
[Getting started](/getting-started/)). On any other platform there is no
detection backend, so previews never bind. The **Preview detection** row in
Settings → Diagnose reports which case a host is in — see
[Operating Shepherd](/operating/).

| Variable                           | Default        | Purpose                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHEPHERD_PREVIEW_PORT_BASE`       | `8001`         | First port in the live-preview range (one port per agent preview)                                                                                                                                                                                                                                                                                                                                                |
| `SHEPHERD_PREVIEW_PORT_COUNT`      | `16`           | Size of the preview range and max concurrent previews                                                                                                                                                                                                                                                                                                                                                            |
| `SHEPHERD_PREVIEW_SWEEP_MS`        | `4000`         | Cadence (ms) of the dev-port detection sweep across active sessions. On macOS it also paces the `lsof` snapshot refresh (coalescing window: half the cadence) and sets how old that snapshot may get before it stops being allowed to prove a port is _gone_ — `2 × cadence + 4 s`; past that, sweeps skip rather than tear a bound preview down                                                                 |
| `SHEPHERD_PREVIEW_KILL_MAX_AGE_MS` | `10000`        | How old the macOS `lsof` snapshot may be and still authorize a preview-stop _signal_. Deliberately independent of the sweep cadence: reusing that bound would let a tuned-up cadence widen the window in which stale data may authorize a `SIGKILL`. Past it, a stop is refused (and reported as such) rather than sent. No effect on Linux, which reads live `/proc`                                            |
| `SHEPHERD_PREVIEW_AUTO_SERVE`      | `true`         | Dynamically register/unregister `tailscale serve` mappings as previews bind/tear down; set `0` to map the range manually                                                                                                                                                                                                                                                                                         |
| `SHEPHERD_PREVIEW_IDLE_STOP_MS`    | `0` (disabled) | When > 0, an idle previewed dev server with no proxy traffic for this many ms is stopped to reclaim RAM (no auto-wake; suggested `1800000` = 30 min). On macOS each signal is gated on `SHEPHERD_PREVIEW_KILL_MAX_AGE_MS` plus a live re-check of the candidate process; when either fails nothing is signalled — the escalation ladder stays put and logs once per session instead of burning SIGTERM → SIGKILL |

## Host tuning (tmpfs inodes)

| Variable                      | Default                 | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHEPHERD_NODE_COMPILE_CACHE` | _(disk dir)_            | Node compile-cache dir (kept off the `/tmp` tmpfs)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SHEPHERD_TMP_INODE_PCT`      | `80`                    | Inode-sweep threshold (% of `/tmp` inodes) — also the warning band of the **Temp filesystem inodes** Diagnose row (row bands stay ordered: >95 raises the error band too; outside `(0, 100]` the row falls back to 80, the sweep still honours it)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SHEPHERD_TMP_ENTRY_LIMIT`    | `1000`                  | Entry-count sweep threshold, used where the filesystem allocates inodes on demand (btrfs/XFS/ZFS) and a percentage is meaningless — also the warning band of the **Temp filesystem inodes** row for that signal (error band: 10x)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `SHEPHERD_TMP_STALE_HOURS`    | `24`                    | Scratch staleness cutoff — also how long an ended Claude session's `s/<12 digits>` scratch dir is kept, your own sessions included                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `SHEPHERD_TMP_ORPHAN_DAYS`    | `7`                     | Unknown leftovers directly in `SHEPHERD_AGENT_TMPDIR` (nothing inside touched for this many days, not a git worktree) are swept too ([#2582](https://github.com/erwins-enkel/shepherd/issues/2582))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `SHEPHERD_TMP_SWEEP_DIR`      | _(default tmp root)_    | Override the swept tmp root                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `SHEPHERD_AGENT_TMPDIR`       | `~/.cache/shepherd/tmp` | Disk-backed `TMPDIR` handed to spawned (trusted) agents, so **all** of their temp I/O — per-session scratch trees, git worktrees, dependency installs and bare-`$TMPDIR` tool caches — lands on a real filesystem instead of the `/tmp` tmpfs, whose _inode_ table it otherwise exhausts (ENOSPC with bytes to spare) ([#1875](https://github.com/erwins-enkel/shepherd/issues/1875)). Sandboxed agents keep their private `/tmp`; only each session's scratchpad is bound in from here, at the same path, so the paths agents report work on the host and the Files tab can show the files. Set it to the **empty string** to disable the redirect and inherit tmpfs again; that is the one-variable rollback, and it is why an unset value and an empty value mean different things here (it also turns off the sandboxed scratchpad bind) |

See [Operating Shepherd](/operating/) for the host-level `/etc/fstab` belt.

## Runaway-orphan reaper

A background sweep ([#1144](https://github.com/erwins-enkel/shepherd/issues/1144))
that `SIGKILL`s a process only when it both **(a)** carries the archived session's
`SHEPHERD_SESSION_ID` in its `/proc/<pid>/environ` (provenance — an agent, or a
descendant that inherited the marker, spawned it) **and (b)** belongs to a session
whose row is present and `archived` (the agent is definitively done). Attribution is
by env marker, not working directory, so it survives `cd`, backgrounding, and
worktree deletion — and an operator's own processes (which never carry the marker)
can never be candidates. The CPU/age pair below is a performance prefilter that keeps
the sweep's `/proc/<pid>/environ` reads near zero, **not** a safety floor.

Every signal Shepherd sends — the reaper's and the other kill paths' alike — is
additionally bracketed against **pid recycling**
([#1925](https://github.com/erwins-enkel/shepherd/issues/1925)): the process's
`/proc/<pid>/stat` start time is captured, the facts that qualified it (cwd,
comm) are re-read, and the start time is checked again, so a pid the kernel
handed to an unrelated process in the meantime is never hit. It fails closed —
a candidate that can't be bracketed is not signalled, and it also stops being
_offered_, so the operator is never shown a leftover the reap would refuse.
The one residual is inherent: start time has 10 ms granularity, so same-tick pid
reuse is indistinguishable.

| Variable                          | Default | Purpose                                                                                                                                                                                                                   |
| --------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHEPHERD_REAP_RUNAWAY`           | `armed` | Reaper mode. `armed` (the default — any unset/unrecognised value) `SIGKILL`s qualifying orphans; `observe` runs every gate but only logs (never signals); `0`/`off` disables the sweep entirely                           |
| `SHEPHERD_REAP_RUNAWAY_MIN_CPU`   | `0.8`   | CPU prefilter: fraction of one core, averaged over the process's whole lifetime, a candidate must have burned before it can be reaped. Clamped to `0.05`–`1` (a set-but-empty value clamps rather than dropping the gate) |
| `SHEPHERD_REAP_RUNAWAY_MIN_AGE_S` | `300`   | Minimum process age (seconds) before a candidate can be reaped — the floor that keeps a freshly restored session's briefly-archived row from being reaped. Clamped to a hard `60`s minimum (up to 24h)                    |

## Main agent terminal renderer (research preview)

Every spawned `claude` runs on Claude Code's **classic** renderer by default —
Shepherd's poller/blocked classifier scrape the rendered viewport and the web
terminal forwards xterm keystrokes, both of which assume the classic prompt.
The operator can opt the **main agent session** (satellites always stay classic)
into Claude Code's opt-in fullscreen renderer. The choice applies to newly
spawned/resumed sessions only and is also configurable from the Settings panel
(persisted in the SQLite `settings` table); the env vars below seed a fresh DB.

| Variable                     | Default   | Purpose                                                                                                                                                                    |
| ---------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHEPHERD_TUI_FULLSCREEN`    | `0` (off) | Set `1` to opt the main agent session into Claude Code's fullscreen renderer (research preview). Also disables mouse capture so escape sequences don't leak into the web terminal. |

## Superpowers in attended sessions

Default: off. If you have the superpowers plugin enabled, Shepherd starts Claude sessions without it,
unless drain started them (drain has its own trim, `SHEPHERD_TRIM_AUTO_CONTEXT`). That drops the
plugin's "you must invoke a skill" start prompt and its skills. Plan-gated, autopilot and scheduled
sessions are included. Codex sessions, the Operator Assistant and the reviewer agents are not.

- **Turn it back on** under **Settings → Session → Superpowers in attended sessions** (persisted in
  the SQLite `settings` table as `attendedSuperpowers`; no env var).
- **Keep it for one repo**: a repo that limits its plugins (see
  [Plugins and skills](#plugins-and-skills-per-repo)) follows its own list, whatever this setting
  says. Superpowers stays on there if it is ticked.
- **When it applies**: at a session's next start or resume.
- **What it touches**: only the settings Shepherd passes to the session it starts. Your
  `~/.claude/settings.json` and Claude Code outside Shepherd stay as they are.

If a `CLAUDE.md` tells agents to use a superpowers skill, they won't find it while this is off.

The default comes from an A/B test over about 800 sessions that found no benefit from the plugin; see
[the result](https://github.com/erwins-enkel/shepherd/blob/main/docs/research/superpowers-off-attended.md).
Two earlier prompt experiments are decided as well:
[`boosters`](https://github.com/erwins-enkel/shepherd/blob/main/docs/research/boosters-merged-dip.md) and
[`self-review`](https://github.com/erwins-enkel/shepherd/blob/main/docs/research/self-review-ablation.md).

## Up Next quick-start

Opt-in, default-off. Configurable from the Settings panel (persisted in the SQLite
`settings` table); the env var below seeds a fresh DB.

| Variable                          | Default   | Purpose                                                                                                                                                                                                               |
| --------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHEPHERD_UPNEXT_SKIP_CLI_PICKER` | `0` (off) | Set `1` to make Up Next quick-start launch with the operator's default coding CLI instead of opening the "Choose coding CLI" picker, even when more than one CLI is ready. Default off preserves the picker behavior. |

## Session lifecycle (auto-archive + herdr daemon-restart revival)

Two independent sweeps, with opposite defaults.

**Auto-archive** is the hourly janitor that tears down **settled** sessions — a session
whose work stopped and that has nothing left in flight still holds a DB row, a worktree and
a herdr tab. It is **on by default** and has no Settings-panel toggle: override it with
`SHEPHERD_SESSION_AUTO_ARCHIVE=0` or a `sessionAutoArchiveEnabled` row in the `settings`
table (the stored value wins). Unlike the DB-housekeeping sweep, which only prunes
already-archived history, this one tears a **live** row down — so every gate fails closed and
anything unreadable spares the session.

**Revival** covers the opposite case. When the **herdr daemon** restarts, it re-creates each
pane as a bare shell while the agent process behind it is gone — a "stranded" husk whose
conversation is no longer live. Shepherd detects these and surfaces them (a daemon-restart
toast plus a herd banner with a **revive all** action, which force-resumes every stranded
session). It can also revive them autonomously: that part is opt-in, default-off,
configurable from the Settings panel (persisted in the SQLite `settings` table), and the
`SHEPHERD_AUTO_REVIVE` env var below seeds a fresh DB. The two sweeps never contend over the
same session — a `stranded` session is the revival population and is never auto-archived.

| Variable                        | Default   | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHEPHERD_SESSION_AUTO_ARCHIVE` | `1` (on)  | Set `0` to disable the hourly auto-archive of **settled** sessions. When on, a session that stopped working 7 days ago is archived — but only with positive evidence that it is finished: no claude process left in its worktree, no open PR, no uncommitted or unpushed work, and nothing in flight (merge train, plan-gate round, reviewer spawn). Every gate fails closed, so anything unreadable spares the session. It archives at most 5 per sweep (each one generates a recap) and keeps the task's issue claim, so the drain never re-queues what it swept ([#1156](https://github.com/erwins-enkel/shepherd/issues/1156)) |
| `SHEPHERD_AUTO_REVIVE`          | `0` (off) | Set `1` to seed autonomous auto-revive on for a fresh DB. When on, only the **default-account** complement of stranded sessions is auto-revived (account panes keep recovering via `reDriveAccount`); each revive is bounded so a persistently-refused session gives up rather than re-firing every sweep. Operators can still trigger a manual **revive all** from the HUD regardless of this flag ([#1630](https://github.com/erwins-enkel/shepherd/issues/1630))                                                                                                                                                                |
| `SHEPHERD_SESSION_HOUSEKEEPING` | `1` (on)  | Kill switch for the daily **DB housekeeping** sweep, which deletes archived sessions past the retention window or beyond the newest-N cap and cascades their review rows (one that still owes post-merge steps is kept). It only ever touches already-archived history — it cannot tear down a live session the way auto-archive can. UI-configurable + persisted; `0` seeds it off on a fresh DB                                                                                                                                                                                                                                  |

The same daily sweep prunes three event tables on fixed windows, regardless of
`SHEPHERD_SESSION_HOUSEKEEPING`: `signals` after 60 days, `reviewer_spawns` and `delivery_facts`
after 90 days. Before pruning, it rolls them up into `daily_stats`, a small table of counts per day
that is **never pruned**: signals by kind, reviewer runs by kind and outcome, merges, session
created-to-merged durations as a histogram, first CI conclusions, one-word replies from a fixed word
list (`yes`, `go`, `done`, …), replies with a thank-you, and reviews per task for each year's ten
most-reviewed tasks. It holds counts, words from that list and task designations, never prompts,
reply text or session names. If the rollup fails, the sweep logs `[daily-stats] rollup failed`
and leaves those three tables unpruned until a later sweep succeeds.

A day in `daily_stats` is a calendar day in the server's timezone. If that timezone changes, events
near midnight that are still inside their window can be counted on two days. Merges 88 days or more
after the session was created are not counted. Neither is a thank-you in a reply longer than 500
characters. A task whose reviews span more than 90 days can be under-counted.

## Push-based hook ingestion

Shepherd injects Claude Code lifecycle **hooks** into each spawned agent that POST to a restricted
loopback ingress, giving the HUD push updates (tool activity, notifications, sub-agent roster,
turn-`Stop` timing, and the content of `AskUserQuestion` / `ExitPlanMode` dialogs via a `PreToolUse`
hook on those two tools) **on top of** the 1 s poller — never instead of it. The path is **fail-open**:
each hook is synchronous with a 5 s budget, so an unreachable or hung endpoint (e.g. an
autonomous/egress agent whose netns route is down) simply times out and the poller stays
authoritative.

Two independent stages, each an env override on a code default:

- **Ingest** (`SHEPHERD_HOOKS_INGEST`) — injection + ingest route + ring-buffer/logging + the
  sub-agent roster fan-out. Observe-only: it never mutates session status. **Default on** as of the
  post-soak flip; set `SHEPHERD_HOOKS_INGEST=0` to disable (the kill switch).
- **Signals** (`SHEPHERD_HOOKS_SIGNALS`) — feed matched hook events into the poller's signal
  pipeline. **Default on** as of the post-soak flip; meaningful only when ingest is also on (with
  ingest off, no events arrive to feed, and Shepherd warns and treats signals as off).

  The signals kill switch is deliberately **partial**: on herdr **0.7.5 and newer**, agents are
  spawned through external registration, so herdr never advances `agent_status` itself and the
  `Notification` hook is the _only_ source of awaiting-input edges. Signals are therefore forced on
  there regardless of the flag, and `SHEPHERD_HOOKS_SIGNALS=0` takes effect only on herdr **0.7.4
  and older** — where herdr's own detection plus the transcript probe still cover the gap.

| Variable                 | Default  | Purpose                                                                                                                                                                                                       |
| ------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHEPHERD_HOOKS_INGEST`  | `1` (on) | Inject observe-only lifecycle hooks into spawned agents (ingest route, ring buffer/logging, sub-agent roster fan-out). No status consumption; additive + fail-open. Set `0` to disable entirely (kill switch) |
| `SHEPHERD_HOOKS_SIGNALS` | `1` (on) | Forward matched hook events into the poller's signal pipeline. Meaningful only when `SHEPHERD_HOOKS_INGEST` is also on. Set `0` to disable — but see the caveat above: that only bites on herdr ≤ 0.7.4       |

## Tool guard (PreToolUse deny)

Separate from the ingest hooks above: a **local** `PreToolUse` hook on the `Bash` tool that
**denies** hazards at the call site instead of warning about them in every agent's standing
prompt — chiefly a bare `git stash` (the stash stack is shared across worktrees) and a worktree-add
or dependency install under a tmpfs root. It also denies `gh api rate_limit`, which misreports the
GitHub budget, and watching the session's own PR CI (`gh pr checks --watch`, `gh run watch`,
`gh event listen`), which Shepherd already tracks; merge train sessions may watch CI. The refusal
carries the explanation, so the agent learns why only when it matters. It runs as a local `command` hook (not the fail-open HTTP ingest transport)
so the deny still holds for unattended, sandboxed sessions, and it is bound into the bwrap membrane
so it exists inside the sandbox too. It also injects non-blocking reminders: the one-PR and
manual-steps rules plus the four PR-body sections (testing, decisions, risk, revert) on
`gh pr create`, and "rebase onto the PR's base before every push" on `git push`. Claude spawns only — Codex spawns have no such mechanism and
keep the equivalent prompt notices resident.

The guard also routes heavy checks through the host-wide check slot (`SHEPHERD_HEAVY_SLOT` below).
A `git push` whose pre-push hook runs a heavy check counts as one; see
[Heavy checks take turns](/operating/#heavy-checks-take-turns) for what is recognized.

| Variable               | Default             | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHEPHERD_TOOL_GUARD`  | `1` (on)            | Inject the `PreToolUse` Bash guard into Claude spawns. Besides the bare `git stash` and tmpfs worktree/install hazards, it also denies a `bash -c` script Claude Code falsely flags as running rm ([anthropics/claude-code#99630](https://github.com/anthropics/claude-code/issues/99630)), which would otherwise stall an unattended session. Set `0` to disable (kill switch) — turning it off puts both hazard notices back into the composed system prompt, so no guidance is lost                                                                                                                                                                                                                                                                                                                                 |
| `SHEPHERD_HEAVY_SLOT`  | `1` (on)            | Route agents' heavy checks (tests, type checks, builds) through the host-wide check slot ([#3181](https://github.com/erwins-enkel/shepherd/issues/3181)): the tool guard rewrites them onto `scripts/heavy-slot.mjs`, which asks Shepherd for the slot before the process starts, so they run one at a time and pause under memory pressure. New agent sessions also wait in a start queue while that pressure brake holds. Needs `SHEPHERD_TOOL_GUARD` on. Codex sessions have no tool guard: they get PATH shims for `bun`/`cargo`/`vitest`/… instead (same detection), and `shepherd slot run -- <command>` is the manual door. Set `0` to disable (kill switch): the runner then runs every command unmanaged. Takes effect after a restart; the master switch in **Settings → Resources** overrides it at runtime |
| `SHEPHERD_HEAVY_SLOTS` | `0` (from hardware) | Number of heavy checks that may run at once. `0` derives it from the host: one slot per 6 cores **and** 32 GiB of RAM, never fewer than one (a 12-core / 64 GiB host gets two, a 16-core / 30 GiB host one). Takes effect after a restart; **Settings → Resources** overrides it at runtime                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

## Documentation automation (PR-gated doc agent)

Opt-in, default-off. When enabled, a manual trigger (`POST /api/doc-agent?repo=<path>`)
spawns a tightly-scoped Claude Code agent that diffs recent source changes against the
hand-written docs and edits the enumerated prose pages in place. It is granted read-only
git (`git diff`/`log`/`show`/`status`) for grounding plus file edits, but has **no git
mutation, `gh`, or network access**, so it can neither commit nor push; the trusted server
stages the in-scope doc files, commits, and publishes them for human review (never an
auto-merge) — either by **folding the doc commit into an already-open code PR** or by
opening a standalone doc-update **pull request** (see _Automated cadence_ below).

**Phased soak (`observe → act`, mirroring `SHEPHERD_HOOKS_INGEST` → `SHEPHERD_HOOKS_SIGNALS`).**
Roll the feature out in two stages so you can watch what it _would_ do before it touches a
remote:

1. **Observe** — set `SHEPHERD_DOC_AGENT=1` alone. The agent runs and edits on every trigger,
   and the server computes the staged doc diff, but **finalize is log-only**: it opens **no
   PR** and runs no `push`. Each would-be publish is logged as a one-line
   `[doc-agent] OBSERVE: <repo> would …  (<n> files): …` — either _would open a doc-update PR_
   (fresh path) or _would push docs onto PR #<n> …_ (pre-merge re-target). Soak here until the
   logged diffs look correct.
2. **Act** — additionally set `SHEPHERD_DOC_AGENT_ACT=1` to escalate to actually opening PRs.
   This flag is meaningful **only** when Phase-0 (`SHEPHERD_DOC_AGENT`) is also on. A fresh
   enable therefore opens no PR until you explicitly opt into act.

Each spawn is recorded as a durable `reviewer_spawns` row (`kind: "doc_agent"`) for cost
attribution, and the boot reconcile **re-adopts** a run interrupted by a restart (a surviving
worktree whose summary is already written is finalized rather than discarded) and reaps any
orphaned remote `shepherd/docs-update-*` branch left by a crash between `push` and PR-open.

**Automated cadence.** With the same flag on, three triggers run in addition to the manual
one (a per-repo in-flight guard means at most one run per repo at a time):

- **Pre-merge re-target** (the default — _one PR carries both code and docs_). A settled-idle
  sweep watches every Shepherd-managed session whose code PR is **open, CI-green, and has a
  doc-relevant (`feat`/`config`) title**. Once such a PR has stayed idle long enough (a
  ~120 s debounce, so a still-churning PR is never touched), the doc agent checks a worktree
  out at the PR's head, edits the in-scope docs, and — in act mode — pushes the doc commit
  straight onto **that PR's own head branch** (never a force-push) instead of opening a second
  `shepherd/docs-update-*` PR. If the code PR merges/closes mid-run or the push can't
  fast-forward, it falls back to a single standalone PR, so the docs land exactly once.
- **Nightly** — once per local day per repo that has the docs tree, at/after
  `SHEPHERD_DOC_AGENT_NIGHTLY_HOUR` (default `3`). It first freshens the repo's default
  branch from `origin`, then spawns a run **only if the branch advanced** since the last
  doc-agent run — quiet days cost a cheap fetch but no agent spawn. This is the reliable
  catch-all: it picks up **any** landed change, including `fix:` commits, config-only
  changes, and human/non-session or non-conventional merges (e.g. epic-landing PRs).
- **Merge-triggered** — a fallback fast-path for when no pre-merge re-target ran: when a
  Shepherd-managed session's PR merges to the default branch **and its title is a
  `feat`/`config` conventional-commit subject**, a standalone doc-update run is considered
  immediately. If a pre-merge re-target already claimed (and pushed docs onto) that PR, this
  trigger **defers** so no duplicate PR is opened. A doc-relevant `fix:` is intentionally
  **not** caught here — it's covered by the nightly sweep instead. `config` (type or scope)
  is a forward-looking allowance and may not yet appear in a given repo's history.
  Non-conventional or untitled merges simply fall through to nightly.

| Variable                          | Default   | Purpose                                                                                                                                                                                                                             |
| --------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHEPHERD_DOC_AGENT`              | `0` (off) | Set `1` to enable the doc agent (**Phase-0 observe**): manual trigger, nightly + merge-triggered cadence, and the boot reconcile. Finalize is **log-only** (no PR) until `SHEPHERD_DOC_AGENT_ACT` is also set                       |
| `SHEPHERD_DOC_AGENT_ACT`          | `0` (off) | **Phase-1 act.** Set `1` to escalate finalize to actually commit, push, and open the **pull request**. Meaningful only when `SHEPHERD_DOC_AGENT` is also on                                                                         |
| `SHEPHERD_DOC_AGENT_CLI`          | `inherit` | Agent CLI for the doc-agent spawn: `inherit` follows the global default provider, or pin `claude` / `codex`. Seeds a fresh DB; persisted + UI-configurable                                                                          |
| `SHEPHERD_DOC_AGENT_MODEL`        | `default` | Model for the doc-agent spawn: `default` follows the global default model, or pin a `<model alias>`. Seeds a fresh DB; persisted + UI-configurable                                                                                  |
| `SHEPHERD_DOC_AGENT_EFFORT`       | `low`     | Reasoning-effort tier for the doc-agent spawn: `default` follows the CLI's own effort, or pin a tier (`low` / `medium` / `high` / `xhigh` / `max` / `ultra` — `ultra` is Codex-only). Seeds a fresh DB; persisted + UI-configurable |
| `SHEPHERD_DOC_AGENT_NIGHTLY_HOUR` | `3`       | Local hour (0–23) at/after which the nightly sweep evaluates each repo; invalid values fall back to `3`                                                                                                                             |

## Fast stop classifier (the judge)

Every time an agent's turn ends, autopilot has to decide **why** it stopped — a procedural gate it
can wave through, a real question for you, finished work to drive to a PR, a completed non-PR task,
or something it cannot tell. By default that decision costs a whole transient `claude` agent: a
spawn, a terminal pane and a polled result file under a two-minute budget.

The **judge** answers the same five-way question with a single request to a "System One" decision
model instead. It is typically an order of magnitude faster, costs a small fraction of a cent, and
spends no subscription quota — which is quota your real agents get to keep.

**Arming it needs two things: the stop classifier switched on and a JEV key.** Both, deliberately.
That key is also the eval harness's credential, so having it in the server's environment must not
silently arm a billed production path, and you have to be able to turn the judge off without
deleting the key the eval leg needs.

**Set it up in Settings → Decision model**, no shell and no restart: paste the key and press
_Save & verify_. Shepherd checks it against `GET /v1/models` — the backend has to authenticate the
key to answer, but the call reads no billed input — and stores nothing it did not accept. The key
lands in `judge.json` (mode 0600) beside the database, never in the `settings` table; no route ever
returns it, and Settings shows only its last four characters. The same section edits the model,
the API address and the time budget, and switches the features below on and off. Every variable in
the table still works and **wins over Settings**, field by field: the section then shows that field
locked, and changing it means editing `~/.shepherd/env` and restarting.

A stored key is **bound to the address it was verified against** and is never sent anywhere else:
moving the API address in Settings asks for the key again, and a key from `JEV_API_KEY` locks the
address to the environment as well.

**There is no capability to lose by trying it.** On any failure — transport error, rate limit, the
wall-clock deadline, a spend ceiling breach — the classifier falls back to the `claude` spawn it
uses today. The one visible difference is the one-line gloss on a paused session: the judge cannot
write prose, so the gloss becomes an excerpt of the agent's own last terminal lines rather than a
model's paraphrase of them.

Spend is metered per local day and shown in **Usage → Spend**, kept separate from the weighted-unit
figures above it — those price subscription work at Anthropic list rates, this is money actually
billed by another vendor. Past the daily ceiling the classifier falls back to the spawn and you get
one notification.

| Variable                              | Default                   | Purpose                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHEPHERD_JUDGE`                      | `0` (off)                 | Set `1` to route the autopilot stop classifier through the decision model. Inert without a JEV key. Seeds a fresh DB; persisted + UI-configurable (Settings → Decision model)                                                                                                                                                                             |
| `JEV_API_KEY`                         | _(unset)_                 | TypeSafe AI (JEV) credential, also read by the eval harness's `--backend jev` leg. Unset ⇒ the key pasted in Settings → Decision model is used, if any; set ⇒ it wins and Settings shows it locked. No key at all ⇒ the judge stays unarmed whatever the flag says                                                                                        |
| `SHEPHERD_JUDGE_MODEL`                | `jev-1.13.0`              | Decision model, pinned to a **snapshot**. The vendor SDK's own default is a floating alias, under which a re-point would arrive as a silent accuracy change rather than a version bump. Persisted + UI-configurable (Settings → Decision model → Advanced); set here, it wins                                                                             |
| `SHEPHERD_JUDGE_BASE_URL`             | `https://api.typesafe.ai` | API root. Configurable so a self-hosted implementation of the same wire format can be pointed at without a code change. Persisted + UI-configurable (Settings → Decision model → Advanced); set here — or with the key in `JEV_API_KEY` — it is env-only                                                                                                  |
| `SHEPHERD_JUDGE_DAILY_USD`            | `1`                       | Daily USD ceiling. A runaway guard, not a budget — past it the classifier falls back to the spawn for the rest of the day and you get one notification. Persisted + UI-configurable (Settings → Decision model)                                                                                                                                           |
| `SHEPHERD_JUDGE_TIMEOUT_MS`           | `8000`                    | **Total** wall-clock budget for one judge call, retries included (1000–60000). The vendor SDK times out per _attempt_ with no total budget, so without this a rate-limited call honouring `Retry-After` could outlast the spawn the judge exists to be faster than. Persisted + UI-configurable (Settings → Decision model → Advanced); set here, it wins |
| `SHEPHERD_JUDGE_SPEND_RETENTION_DAYS` | `90`                      | How many days of judge spend rows the daily sweep keeps (1–3650)                                                                                                                                                                                                                                                                                          |

### Blocked-pane backstop

The same decision model can also sit **behind** the pattern matcher that decides a pane is showing a
dialog waiting for you. The patterns stay the trigger and stay the fallback: a call is made only on
a pane they have already flagged as a `menu` or a `yes-no` prompt, and it asks one question — is
this really a rendered dialog, or prose the agent printed that happens to look like one?

The answer **buys patience, never a decision**. It can never promote a pane, pick an option or type
anything; a confident "this is prose" simply holds the card back for a few seconds, during which the
pane usually corrects itself — a printing agent scrolls its numbered list out of view, a
half-painted dialog finishes painting. Every failure path — HTTP error, deadline, malformed answer,
ceiling breach — announces the card immediately.

Three modes. **`off`** is the default and the feature does not exist. **`shadow`** pays for answers
and records them, but nothing is ever delayed — this is the measurement that has to justify arming
it, and it means an outage can never look like a signal. **`armed`** lets the probability hold a
card for up to 15 seconds. Armed mode also costs the honest path up to one classify cadence (~3s)
while the request is in flight.

It is armed **independently of `SHEPHERD_JUDGE`** — the two are separate features — but it shares
the same JEV key, the same model and the same daily ceiling, so its calls count toward
`SHEPHERD_JUDGE_DAILY_USD` and show in the same **Usage → Spend** block.

| Variable                                  | Default | Purpose                                                                                                                                                                |
| ----------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHEPHERD_BLOCK_JUDGE`                    | `off`   | `off` \| `shadow` \| `armed`. Inert without a JEV key. Anything unrecognised reads as `off`. Seeds a fresh DB; persisted + UI-configurable (Settings → Decision model) |
| `SHEPHERD_BLOCK_JUDGE_LOG_RETENTION_DAYS` | `14`    | How many days of backstop decision rows the daily sweep keeps (1–365). Shorter than the spend table's window because these rows carry terminal tails                   |

### Up Next readiness

Up Next's **Recommended** sort can put the issues an agent is most likely to finish on its own
first. With this on, Shepherd asks the decision model one yes/no question per open issue — could an
agent start it unattended and finish it in one PR? — and sorts the answer into three bands: ready,
maybe, not ready. Issues move only **within** their existing group; the priority group and the repo
groups never change, and there is no badge — only the order.

Spend counts against `SHEPHERD_JUDGE_DAILY_USD`. Answers are cached per issue content, so only new
or edited issues cost anything. On any failure — unarmed, over the daily ceiling, an error — Up Next
keeps its usual order.

| Variable                                    | Default   | Purpose                                                                                                                                                                                |
| ------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHEPHERD_UP_NEXT_READINESS`                | `0` (off) | Set `1` to rerank Up Next within each group by agent readiness. Needs the judge armed. Seeds a fresh DB; persisted + UI-configurable (Settings → Decision model)                       |
| `SHEPHERD_UP_NEXT_READINESS_RETENTION_DAYS` | `90`      | How many days of cached readiness answers the daily sweep keeps (1–3650). Rows are keyed by issue content, so this only bounds dead keys; a live issue re-scores after its row expires |

## Maintain loop (self-health bands)

Opt-in, default-off, and fully inert when off. Once per local day Shepherd scores four
**bands** over its **own** health data and escalates by tier: **tier 1** logs the reading,
**tier 2** spawns a read-only diagnosis agent that drafts a backlog issue which the trusted
server files **against Shepherd's own repo** — never a managed repo, so nothing lands in
someone else's backlog. The agent itself never touches a forge: it writes a JSON draft in a
disposable worktree and nothing else. **Tier 3** skips the issue and opens a **pull request**
— see below.

| Band                  | Measures                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Window                | Tier 1                                | Tier 2                                |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ------------------------------------- | ------------------------------------- |
| `critic_error_rate`   | Share of outcome-bearing review spawns that errored (produced no verdict)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 7 days, min sample 10 | ≥ `0.15`                              | ≥ `0.30`                              |
| `incident_spike`      | `signals` per kind — needs **both** an occurrence count and a distinct-session count, so one thrashing task can't trip it. The `reply`, `block`, `critic` and `egress_drop` kinds are excluded — operator corrections, an agent asking the operator a question, a blocking review verdict the auto-address loop then iterates on, and the egress firewall blocking a lookup (healthy sessions cause these too) are all high-volume by design, not fault classes. `update_call` is excluded too: it is an audit trail of self-updates, not a fault. Rework has a denominated band of its own in `first_pass_collapse` | 7 days                | ≥ 10 occurrences **and** ≥ 3 sessions | ≥ 25 occurrences **and** ≥ 5 sessions |
| `first_pass_collapse` | Per-repo first-pass review rate — direction is **inverted**, a lower rate is worse                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 30 days, min sample 8 | ≤ `0.60`                              | ≤ `0.40`                              |
| `dead_code_drift`     | Auto-fixable dead-code findings in Shepherd's own checkout (`fallow dead-code`). Point-in-time, no window and no minimum sample. Declares a tier-3 fix class, so its tier-2 breach is **promoted to tier 3**                                                                                                                                                                                                                                                                                                                                                                                                         | now                   | ≥ 1 finding                           | ≥ 3 findings                          |

A band below its minimum sample reports "below min sample" rather than a misleading number.
Every band's live value is persisted and surfaced on the **Delivery lens** whether or not it
breached — the starting thresholds are calibrated guesses, and observed values are what let
you retune them.

**Spend bounds.** At most **one** band action per sweep — a tier-2 diagnosis spawn _or_ a
tier-3 fix, whichever band is more severe; the rest wait for the next day. After a run
**completes** — published, skipped or errored — its band is suppressed for **14 days**. The
cooldown anchors on the run, not on a published issue or PR, precisely so observe mode (which
publishes nothing) still suppresses. A still-open issue or PR from the band's last run extends
the suppression past the cooldown.

### Tier 3 — the pre-approved fix class

A band may declare a **pre-approved fix class**: a remediation mechanical enough that no
judgement is needed, so the loop produces the diff itself and opens a PR instead of asking you
to read a drafted issue first. Exactly one class exists — `dead_code`, on `dead_code_drift`.

**No agent is involved.** The fix is `fallow fix`'s verbatim output, so a tier-3 run costs no
tokens and has no prompt to be injected into. The run:

1. creates a branch worktree `shepherd/maintain-fix-<8hex>` off `origin/<default branch>`;
2. runs `bun install --frozen-lockfile` in the root, `ui/` and `extension/` — **load-bearing**:
   without installed dependencies fallow cannot resolve imports and reports live code as dead;
3. re-measures in that pristine checkout and stands down if there is nothing to fix (the
   sweep's reading came from the live checkout, which can carry uncommitted edits);
4. runs `bunx fallow@<pinned> fix --yes --no-create-config`;
5. **verifies fail-closed** — the type-check of **every package the diff touches** must pass, and
   a re-run of `fallow dead-code` must report no auto-fixable findings left. Per package, not just
   the root: `bun run typecheck` is `tsc` against a tsconfig that excludes `ui`, `extension`,
   `site` and `docs-site`, while fallow analyses all of them, so a root-only gate would pass
   vacuously for a fix under `ui/src`. The root uses `bun run typecheck`; `ui` and `extension` use
   their own `bun run check`. The run also **refuses** to commit when the fix touched any
   `package.json` or lockfile (`fallow fix` removes unused _dependencies_ too, and that needs a
   lockfile regen a background loop must not do), or anything under `site/` or `docs-site/`, whose
   dependencies are not installed in the fix worktree and which therefore cannot be verified at
   all;
6. commits `--no-verify`, pushes, and opens the PR.

Any failed gate opens nothing, records an `error` outcome and throws the branch away. **Nothing
is ever auto-merged.** If `openPr` fails after the push, the branch is deleted from the remote
rather than left orphaned.

**Phased soak (`observe → act → pr`)**, mirroring the doc agent:

1. **Observe** — `SHEPHERD_MAINTAIN_LOOP=1` alone. Bands are evaluated, readings persisted,
   breaches logged and the tier-2 diagnosis spawns, but finalize is **log-only**: it logs
   `[maintain] <band>: would file issue "<title>" (act is off)` and calls the forge never.
2. **Act** — additionally set `SHEPHERD_MAINTAIN_ACT=1` to escalate finalize to actually
   opening the labelled issue. Meaningful only when `SHEPHERD_MAINTAIN_LOOP` is also on.
3. **PR** — additionally set `SHEPHERD_MAINTAIN_PR=1` to let a tier-3 run open its pull
   request. **Independent of `SHEPHERD_MAINTAIN_ACT`**: arming issue-filing never implicitly
   arms PR-opening. Without it a tier-3 run still installs, fixes and verifies, then logs
   `would open a PR removing …` and discards the branch — so the log names the real diff.

`POST /api/maintain/sweep` runs an evaluation on demand (it `404`s when the flag is off, the
same unadvertised contract as the doc-agent route). It skips the hour/presence/once-a-day
cadence gates but **not** suppression. A diagnosis run interrupted by a restart is settled and
its worktree reclaimed by the boot reconcile; the breach is re-diagnosed on the next cadence.

| Variable                       | Default   | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------ | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHEPHERD_MAINTAIN_LOOP`       | `0` (off) | Set `1` to arm the loop (**observe**): band evaluation, tier-1 logging, and the tier-2 read-only diagnosis spawn. The drafted issue is only **logged** until `SHEPHERD_MAINTAIN_ACT` is also set                                                                                                                                                                                                                                        |
| `SHEPHERD_MAINTAIN_ACT`        | `0` (off) | **Act.** Set `1` to escalate finalize to actually filing the labelled issue against Shepherd's own repo. Meaningful only when `SHEPHERD_MAINTAIN_LOOP` is also on                                                                                                                                                                                                                                                                       |
| `SHEPHERD_MAINTAIN_PR`         | `0` (off) | **Tier 3.** Set `1` to let a tier-3 fix open a pull request against Shepherd's own repo. Never auto-merges. Meaningful only when `SHEPHERD_MAINTAIN_LOOP` is also on, and **independent of** `SHEPHERD_MAINTAIN_ACT`                                                                                                                                                                                                                    |
| `SHEPHERD_MAINTAIN_HOUR`       | `4`       | Local hour (0–23) at/after which the once-a-day band sweep may run — an hour after the doc agent's nightly so the two spawns don't land together. Invalid values fall back to `4`                                                                                                                                                                                                                                                       |
| `SHEPHERD_MAINTAIN_CLI`        | `inherit` | Agent CLI for the diagnosis spawn: `inherit` follows the global default provider, or pin `claude` / `codex`. Env-only (not persisted or UI-configurable)                                                                                                                                                                                                                                                                                |
| `SHEPHERD_MAINTAIN_MODEL`      | `default` | Model for the diagnosis spawn: `default` follows the global default model, or pin a `<model alias>`. Env-only                                                                                                                                                                                                                                                                                                                           |
| `SHEPHERD_MAINTAIN_EFFORT`     | `default` | Reasoning-effort tier for the diagnosis spawn: `default` follows the CLI's own effort, or pin a tier (`low` / `medium` / `high` / `xhigh` / `max` / `ultra` — `ultra` is Codex-only). Env-only                                                                                                                                                                                                                                          |
| `SHEPHERD_MAINTAIN_THRESHOLDS` | _(unset)_ | JSON object deep-merged over the threshold table above, so a recalibration ships without a deploy. Parsed field-by-field and **fail-soft**: an unparseable value or a typo in one number falls back to that default rather than disarming a band. E.g. `{"critic_error_rate":{"tier1":0.2}}`. Retunes numbers only — a band's tier-3 fix class is not overridable, because `SHEPHERD_MAINTAIN_PR` is the one switch that disarms tier 3 |

## Operator language

| Variable                     | Default | Purpose                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHEPHERD_OPERATOR_LANGUAGE` | `en`    | Seeds the operator language for a fresh DB: `en` (agents write to the operator in English — no change) or `de` (agents address the operator in German while keeping code, commands, identifiers, logs, commit messages, and GitHub issue/PR text in their original language). A UI-set value in the DB overrides this env seed at boot; unrecognised values are ignored |

## Per-agent sandbox / permission profiles

Shepherd can wrap each spawned `claude` process in an OS-level filesystem/process
sandbox via **bubblewrap (`bwrap`)**. Three profiles are selectable per-repo in the
repo's Settings panel or globally via `SHEPHERD_SANDBOX_DEFAULT_PROFILE`. A repo's
Sandbox setting starts at **Default**, which follows that global default: `standard`
wherever bwrap is installed (if its self-test fails, those sessions run degraded rather
than unconfined by default), otherwise `trusted`. Repos that already had sessions before
this default changed keep `trusted`:

| Profile      | Sandbox                               | Notes                                                                                                                                                                                                                                                                                     |
| ------------ | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trusted`    | None                                  | Unconfined. Fallback default on hosts without bwrap; escape hatch when the membrane causes problems (e.g. an SSH remote that must push).                                                                                                                                |
| `standard`   | bwrap membrane                        | Default where bwrap works. Agent confined to its worktree + git object store + read-only allowlisted `~/.claude` entries; blocks `~/.ssh`, `~/.aws`, sibling repos, other `$HOME` dotfiles; clears inherited env secrets. Does **not** restrict network egress. Interactive sessions only — auto-drain holds. |
| `autonomous` | bwrap membrane **+ egress allowlist** | Same membrane as `standard`, **plus** network-egress confinement (outbound restricted to an allowlist: Anthropic + the forge host + operator extras + the standard allowed hosts when the repo includes them). The confined choice for `auto=true` drain/autopilot sessions.              |

Egress confinement is tied to the **profile**, not to `auto=true`. `auto=true` spawns
need `autonomous` or `trusted`: in a repo resolving to `standard` the drain holds and the
Automation panel says why under Auto-drain. SSH-remote repos can't `git push` from inside
the membrane — use an HTTPS remote or set the repo to `trusted`. When bwrap is not
installed, repos on **Default** run `trusted` (Settings → Diagnose notes it once); when it is
installed but its self-test fails, they stay `standard` and run degraded, and Diagnose reports
an error. A repo
explicitly set to `standard`/`autonomous` degrades to unconfined **with an operator-visible
banner**, and its `auto=true` spawns are refused. Codex task sessions always
run unconfined, so an `auto=true` Codex spawn is refused unless the repo's profile is
`trusted`; the drain holds those issues instead of claiming them. A relaunch keeps the profile the
original was submitted with; the card menu's **Relaunch as trusted** starts the replacement
unconfined instead (a `full`-scope action). The full residual
posture — the accepted in-membrane token-readability gap and the prompt-injection
posture — is documented on the [Security](/reference/security/) page.

GitHub Actions log and artifact storage (`productionresultssa<N>.blob.core.windows.net`,
`results-receiver.actions.githubusercontent.com`) doesn't need allowing: Autonomous Claude sessions
fetch CI logs and artifacts with Shepherd's `ci_download` tool, which downloads outside the sandbox
into the session's worktree (`.shepherd-ci/`). Entries for those hosts you added before can be
removed.

Sessions on an agent GitHub token (App or token-file mode) can't re-run Actions themselves.
Standard and Autonomous Claude sessions get Shepherd's `ci_rerun` tool instead: it re-runs the
failed jobs on the session's own PR head, at most twice per run.

Claude artifact hosts are built in: Claude Code's `Artifact` tool reaches a fresh
`<uuid>.frame.claudeusercontent.com` for every artifact (plus `bridge.claudeusercontent.com`), so
every Autonomous session allows `*.claudeusercontent.com`. Per-artifact entries you added to a
repo's Extra allowed hosts before can be removed.

**Blocked hosts.** Each host the `autonomous` egress firewall blocks shows once as a toast
(**Review** opens the list) and lands in the repo settings under Agent environment › **Blocked
hosts**: host, how often, how many sessions hit it and when, for the last 60 days. **Allow for this
repo** adds the host to the repo's Extra allowed hosts (`egressExtraHosts`). Any change to that list
reaches the repo's running Autonomous sessions within seconds, no restart: their egress runner reloads
its firewall and DNS allowlist in place, so they can then reach exactly that host on port 443. A
session that was blocked on a newly allowed host is told to retry. How much Allow asks depends on the host:

- **Trusted** package registries (npm and the Yarn registry, PyPI, crates.io, the Go proxy, NuGet,
  nodejs.org, rust-lang static, ghcr.io, Docker Hub) allow in one click.
- **Risky** hosts always ask for an explicit confirm that names the reason: IP addresses, `xn--`
  names, paste and file-drop sites, tunnels, webhook/OAST catchers, free hosting, chat bot APIs, and
  domains where anyone can get a subdomain (`github.io`, `amazonaws.com`, `googleapis.com`). The
  Extra allowed hosts editor flags them, and every `*.` wildcard entry, and needs **Add anyway**.
- Everything else asks once.

To find what a repo's build needs, run a task under `autonomous` and review its blocks there; the
firewall stays closed the whole time.

**Standard allowed hosts.** Settings › Session › **Standard allowed hosts** holds one list of
entries (same grammar as Extra allowed hosts) that repos can include instead of adding the same
hosts in every repo. Each repo picks under Agent environment › **Include standard hosts**: _Inherit_
(the default) follows Settings › Session › **Include standard hosts by default** (off until you turn
it on), _On_ or _Off_ pins it. Editing the list, the default or a repo's pick reaches running
Autonomous sessions live, like an Extra allowed hosts change. The list ships empty.

**Muted hosts.** Settings › Session › **Muted hosts** lists hosts the firewall keeps blocking but
never reports: no toast, no note telling the agent to ask for the host, no `egress_drop` signal, and
no row in any repo's Blocked hosts (earlier blocks included). Entries are `host` or `*.host`, no
port. **Mute everywhere** on a Blocked hosts row adds it. Until you edit the list it holds known
telemetry hosts: Datadog intake (`*.datadoghq.com`, `*.datadoghq.eu`, the `browser-intake-*`
domains), `ph.varlock.dev` and `telemetry.vercel.com`. A muted host that is also allowed is simply
allowed.

**Suggested hosts.** For a repo whose profile is `autonomous`, Agent environment › **Suggested
hosts** lists the registry hosts its git-tracked lockfiles install from, before any run is blocked:
`bun.lock`, `package-lock.json`, `pnpm-lock.yaml` and `yarn.lock` (npm or the registry the lockfile
names), `Cargo.lock` (crates.io), `uv.lock` and `poetry.lock` (PyPI plus any named index) and
`go.sum` (the Go proxy and checksum database). A registry on another port than 443 is suggested
as `host:port` (plain `http://` as `:80`). Each host shows the lockfiles that name it and
uses the same Allow tiers. Hosts already allowed, or already under Blocked hosts, are left out.
A lockfile is repo content, so a host it names still goes through the normal or risky confirm
unless it is a trusted registry.

**HTTPS only on port 443.** Under `autonomous`, a per-session proxy checks the TLS server name of
every port-443 connection against the allowlist, without decrypting it. Non-TLS traffic on 443 (SSH
over 443, for example) and Encrypted Client Hello are refused even for an allowed host. Chromium
always sends that extension, so Playwright's default headless shell can't open external HTTPS sites
there; localhost works. Full Chromium can, with `channel: "chromium"` and
`args: ["--ssl-version-max=tls1.2"]`. Entries with another port (`host:22`) don't go through the
proxy.

**Backend requirements:** `bwrap` installed + unprivileged user namespaces enabled.
Shepherd self-tests at startup by running `node` and `git` through the real membrane.
The `autonomous` egress firewall also needs `slirp4netns`, `nft`, `dnsmasq` and Bun 1.4.0 or newer;
on an older Bun its self-test fails and unattended Autonomous sessions are refused.

A **second, separate** check asks whether the agent binary itself starts inside that
membrane — a launcher that dies there (a version manager rewriting its shims against
a read-only bind, say) leaves the self-test green while every confined helper dies at
launch. It surfaces as the **Agent launch in sandbox** row in Settings → Diagnose and
refuses the affected wrapped spawns up front instead of letting them hang; it never
changes whether the membrane is applied. See [Operating Shepherd](/operating/).

### Per-repo agent secrets

Some repos need a credential the agent's `gh` token can't stand in for — e.g. a private npm
package from GitHub Packages in another org, or a provider API key scoped to that repo's project.
Give it to that repo's agents under **Repo settings → Agent environment → Secrets**:

- **Name + value.** The name is the env var the agent sees (`[A-Za-z_][A-Za-z0-9_]*`, max 64
  chars, max 32 per repo). Names that would break the session are refused: `HOME`, `PATH`,
  `GH_TOKEN`, `GITHUB_TOKEN`, `NODE_OPTIONS`, … and the prefixes `CLAUDE_`, `SHEPHERD_`,
  `ANTHROPIC_`, `CODEX_`, `GIT_`, `LD_`, `DYLD_`, `MISE_`, `BWRAP_`. Values are write-only: after
  saving, the UI and API show only the name, when it was updated and when it was last injected.
- **Storage.** Host-side in `~/.shepherd/agent-secrets.json` (mode 0600; override the path with
  `SHEPHERD_AGENT_SECRETS`). Never in the repo, the repo-config file or the database. Each
  Shepherd host keeps its own.
- **Who gets them.** Task agents of that repo only, under every profile. The plan-gate reviewer,
  critic, doc agent, plugin agents and the Operator Assistant never do.
- **When changes apply.** On the next spawn or resume of a session; running sessions keep the
  values they started with.
- **Egress.** A secret doesn't open the network. Under `autonomous`, add the host it's used
  against (e.g. `npm.pkg.github.com`) to **Extra allowed hosts**.

Provision a narrow, revocable credential per consumer — e.g. a dedicated classic PAT with only
`read:packages`. Every command the agent runs can read it; see the
[Security](/reference/security/) page for the posture.

A few runtime toggles live in the SQLite `settings` table
(`~/.shepherd/shepherd.db`) rather than env — e.g. `branchPruneEnabled` (hourly
cleanup of merged local `shepherd/*` branches, on by default) and
`sessionAutoArchiveEnabled` (the persisted override for
`SHEPHERD_SESSION_AUTO_ARCHIVE` above; a stored `"0"`/`"1"` wins over the env seed).

## Android SDK in the sandbox (per repo)

**Android SDK in the sandbox** (repo settings → Agent, `androidSdkEnabled`, off by default) lets a
repo's `standard` and `autonomous` task sessions build Android apps and run an emulator. A session
gets the host's SDK read-only, a JDK, `/dev/kvm`, and its own adb server, emulator storage and
Gradle home. The host needs:

- a complete SDK (`platforms`, `build-tools`, `platform-tools`, `emulator`, `cmdline-tools/latest`
  and a system image for the host's CPU) at `ANDROID_HOME`, `ANDROID_SDK_ROOT` or `~/Android/Sdk`;
- JDK 17 or newer at `JAVA_HOME`, under `/usr/lib/jvm` or from mise;
- read/write access to `/dev/kvm` for the user Shepherd runs as.

If one is missing, sandboxed sessions of that repo are refused, and Settings → Diagnose names it.
The switch applies from a session's next start or resume.

Under `autonomous` it also allows the Gradle and Android Maven hosts and
`release-assets.githubusercontent.com`, where Gradle distributions are downloaded from. Blocked
lookups of the Google service hosts the emulated Android system contacts by itself are not reported,
even when your app makes them.

Each session downloads its dependencies into its own Gradle home. To save that, run
`scripts/seed-gradle-ro-cache.sh` in the Shepherd folder: it fills a shared read-only cache from
`~/.gradle`. Run it again when dependencies changed much.

## claude.ai connectors (per repo)

Shepherd starts every Claude session with `ENABLE_CLAUDEAI_MCP_SERVERS=false`, so the connectors of
your claude.ai account (Claude Docs, Gmail, Google Drive, Notion, Calendar …) are off by default: a
coding agent has no business reaching your mail unless you say so.

The **claude.ai connectors** switch in a repo's automation settings says so for that repo
(`claudeAiConnectorsEnabled` in the repo config). With it on:

- The repo's Claude task sessions start and resume with `ENABLE_CLAUDEAI_MCP_SERVERS=true` and see
  every connector of the account they run under. To turn single ones off in a session, run `/mcp`
  there.
- Under the `autonomous` sandbox profile the session's egress allowlist also gets
  `mcp-proxy.anthropic.com`, the host the connectors are reached through.
- Codex sessions, the Operator Assistant and the reviewer/critic agents are unaffected and stay
  without connectors.

Claude Code only loads the connectors with a claude.ai subscription login. In API-key mode the
switch has no effect. Shepherd leaves a `disableClaudeAiConnectors: true` in your own or a managed
Claude settings file alone, and that setting can still keep the connectors off.

**Flipping the switch restarts the repo's live Claude sessions** with the new setting, so it takes
effect without waiting for a new task. The conversation is restored; the pane's terminal scrollback
is not. Sessions that have been idle for 15 seconds restart right away, sessions mid-turn or
waiting on a question once they settle, so no turn is cut off. Each session records the setting it
was started with, so a restart that was still pending when Shepherd restarted happens after boot.

## Plugins and skills (per repo)

Every plugin and personal skill you install rides along on each turn of every Claude or Codex
session, so a repo that never deploys to Vercel still pays for the Vercel plugin. **Plugins and
skills** in a repo's automation settings limits that repo to the ones its agents use
(`pluginAllowlist` and `skillAllowlist` in the repo config). One selection serves both CLIs: each
entry in the picker shows which CLI has it installed, and a skill both CLIs have is a single entry.

- **Plugins**: tick the plugins this repo keeps. The picker lists the Claude plugins switched on in
  `enabledPlugins` of `~/.claude/settings.json` and the Codex plugins installed under
  `$CODEX_HOME/plugins/cache` that `config.toml` does not switch off. Every other one is switched
  off for the repo's sessions, together with its skills, MCP tools and hooks.
- **Personal skills**: tick the skills this repo keeps, from `~/.claude/skills` (Claude) and
  `~/.agents/skills` (Codex). Every other personal skill is switched off.
- **All** and **None** tick or clear a whole group at once. They show while the group's limit is on.
- The two lists are independent. Leaving a list's limit off (`null`, the default) switches nothing
  off, except superpowers in Claude sessions
  ([on or off in Settings](#superpowers-in-attended-sessions)).
  An empty list (`[]`) switches every plugin or personal skill off. Plugins or skills you install
  later stay off in a limited repo until you tick them.
- The skills bundled with Claude Code and Codex always stay, and so do the repo's own
  `.claude/skills` and `.agents/skills`, even when a personal skill of the same name is switched off.
- It applies to the repo's Claude and Codex task sessions at their next start or resume. Running
  sessions keep what they started with. Claude drain sessions keep their own stricter trim
  (`SHEPHERD_TRIM_AUTO_CONTEXT`), which switches every plugin and personal skill off anyway. Codex
  has no such trim, so Codex drain sessions use the lists too. The Operator Assistant and the
  reviewer/critic agents are unaffected.
- Codex switches off only plugins from a local marketplace. Plugins from its remote catalog (ids
  ending in `@openai-curated-remote`) keep the on/off state Codex manages for them and stay on in
  Codex sessions; the picker says so when it lists a Codex plugin.

If a repo's `CLAUDE.md` or `AGENTS.md` tells agents to use a skill you switched off, they look for it
and don't find it. Measure the effect on Claude sessions with
`bun run scripts/opener-composition.ts --repo <path> --since <date>`.
