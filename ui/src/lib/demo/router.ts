// State-backed demo API router. Maps every intercepted `/api/**` request to a
// Response drawn from the in-memory `demoState`. The POLISHED set — every bootstrap
// GET, every showcased-lens GET, and the demo-flow mutations — has an exact handler
// returning the precise shape its `api.ts` caller consumes. Everything off-screen
// falls through to a permissive, never-throwing stub. `handleApi` never throws.
//
// GET routes are exact-path lookups grouped into small tables by resource family
// (bootstrap / lenses / epics), plus one regex-matched group for session-detail
// tabs. Mutations are grouped the same way (sessions / held / manual-steps).
// This keeps each dispatcher a flat lookup or a handful of same-shape checks
// instead of one long branchy switch.

import { buildWrappedDemo } from "./seed-wrapped";
import { DISABLED_HEAVY_SLOT as DEMO_HEAVY_SLOT_OFF } from "../../../../src/heavy-slot-default";
import { demoState } from "./state";
import type {
  AgentProvider,
  CreateInput,
  GuardrailId,
  IssueRef,
  SandboxProfile,
  UsageRange,
} from "#lib/types.js";
import { DEMO_VIEWER } from "./seed-constants";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Project bootstrap (#3105): no seeded repo is bootstrapping, nor offered it. */
const DEMO_BOOTSTRAP = {
  state: "off",
  phase: 1,
  overrideAt: null,
  missing: [],
  suggested: false,
  next: null,
};

/** Marks a response that NO handler produced — see the fallthrough comment in `handleApi`.
 *  `"1"` = nothing matched the route; `"error"` = a handler matched but threw. Kept distinct
 *  so a throwing handler can never be mistaken for a matching one. `coverage.test.ts` reads
 *  this header to prove every endpoint it claims is handled really is. */
const FALLTHROUGH_HEADER = "x-demo-fallthrough";

function fallthrough(isGet: boolean, kind: "1" | "error"): Response {
  return new Response(JSON.stringify(isGet ? {} : { ok: true }), {
    status: 200,
    headers: { "content-type": "application/json", [FALLTHROUGH_HEADER]: kind },
  });
}

/** Body may be a parsed object (readBody JSON) or absent; read a field defensively. */
function field<T>(body: unknown, key: string): T | undefined {
  if (body && typeof body === "object" && key in body) {
    return (body as Record<string, T>)[key];
  }
  return undefined;
}

/** Read a body field that is string-manipulated downstream (interpolated into a branch
 *  or worktree path, or slugified into a session name). `field()` casts without checking,
 *  so a non-string here would reach `.toLowerCase()` and throw. */
function str(body: unknown, key: string, fallback = ""): string {
  const v = field<unknown>(body, key);
  return typeof v === "string" ? v : fallback;
}

/** Shape the untyped `POST /api/sessions` body into a typed `CreateInput`, picking the
 *  union arm off the `terminal` discriminant. Every absent field falls back to the same
 *  default the real server applies, so the demo never invents a stronger choice than the
 *  operator made. */
function createInputFrom(body: unknown, repoPath: string): CreateInput {
  if (field<boolean>(body, "terminal") === true) return { terminal: true, repoPath };
  return {
    repoPath,
    baseBranch: str(body, "baseBranch", "main"),
    prompt: str(body, "prompt"),
    agentProvider: field<AgentProvider>(body, "agentProvider"),
    model: field<string | null>(body, "model") ?? null,
    effort: field<string | null>(body, "effort") ?? null,
    planGateEnabled: field<boolean | null>(body, "planGateEnabled") ?? null,
    autopilotEnabled: field<boolean | null>(body, "autopilotEnabled") ?? null,
    sandboxProfile: field<SandboxProfile | null>(body, "sandboxProfile") ?? null,
    research: field<boolean>(body, "research") === true,
    epicAuthoring: field<boolean>(body, "epicAuthoring") === true,
    issueRef: field<IssueRef>(body, "issueRef"),
  };
}

/** Extract the `:id` from `/api/sessions/:id/<tail>` (or `/api/held/:id/<tail>`). */
function seg(path: string, index: number): string {
  return decodeURIComponent(path.split("/")[index] ?? "");
}

/** Read the `repo` query param shared by most repo-scoped GET routes. */
function repoParam(url: URL): string {
  return url.searchParams.get("repo") ?? "";
}

type GetHandler = (url: URL) => Response;

// ── bootstrap ──────────────────────────────────────────────────────────────
const bootstrapGetRoutes: Record<string, GetHandler> = {
  "/api/me": () => json({ authenticated: true }),
  "/api/sessions": () => json(demoState.sessions()),
  // Tasks whose start on a connected machine is unknown (#2774): the demo connects no machines.
  "/api/remote-dispatches": () => json({ dispatches: [] }),
  "/api/remote-epics": () => json({ epics: [] }),
  // Admin "clear merged": derives the merged, non-archived session ids from live
  // state (currently `deps`) — shape matches getMergedClearable() in api.ts exactly.
  "/api/sessions/clear-merged": () => json(demoState.mergedClearable()),
  // Done lens (#Task 8): archived sessions, distinct from the live `sessions` list.
  "/api/sessions/done": () => json(demoState.doneSessions()),
  // Demo repositories have no real origin or committed rule file; settings stay local.
  "/api/repo-config": (url) =>
    json({
      ...demoState.repoConfig(repoParam(url)),
      repoConfigBranch: null,
      repoConfigCommit: null,
      leitrechner: null,
    }),
  // No connected repository machines in the demo; the local identity comes from /api/instance.
  "/api/repo-config/project": (url) =>
    json({
      remoteSlug: url.searchParams.get("remoteSlug") ?? "",
      machines: [],
    }),
  "/api/repo-bootstrap": () => json(DEMO_BOOTSTRAP),
  // Repo plugin/skill allowlist picker (#3780): a small plausible catalog, never the host's.
  "/api/agent-extensions": () =>
    json({
      plugins: [
        { name: "canva@openai-curated-remote", clis: ["codex"] },
        { name: "context7@claude-plugins-official", clis: ["claude"] },
      ],
      skills: [
        { name: "code-review", clis: ["claude"] },
        { name: "tdd", clis: ["claude", "codex"] },
      ],
    }),
  // Settings › Coding CLI's repos with their own values (#3447): the demo repos all inherit.
  "/api/repo-run-defaults": () => json({ repos: [] }),
  // Settings › Resources › Postgres's repos (#4232): no demo repo has Postgres on.
  "/api/postgres/repos": () => json({ repos: [] }),
  // Settings › Session's move-to-standard nudge (#4586): the demo host has no sandbox, so no nudge.
  "/api/sandbox/trusted-repos": () => json({ available: false, repos: [] }),
  // Operator schedules (#3469): the demo seeds none; a list keeps `schedules.listFor` an array.
  "/api/schedules": () => json({ schedules: [] }),
  // The repo index. Fired on mount by `repos.load()`; without it `listRepos()` saw the
  // permissive `{}` tail and `entries` became undefined, which threw inside Svelte's
  // flush and aborted the whole batch (#1800).
  "/api/repos": () => json(demoState.repos()),
  "/api/commands": (url) => {
    const provider = url.searchParams.get("provider");
    if (provider && provider !== "claude" && provider !== "codex")
      return json({ error: "invalid provider" }, 400);
    return json(demoState.commands(repoParam(url), provider === "codex" ? "codex" : "claude"));
  },
  "/api/todo": (url) => json(demoState.todo(repoParam(url))),
  // Owed lens (#Task 8): durable post-merge step records — outstanding only. Svelte's
  // `{#each}` silently no-ops on the old `{}` fallback, so this gap never threw; it
  // just left the lens empty even though `deps` seeds one genuinely-owed step.
  "/api/manual-steps/outstanding": () => json(demoState.outstandingManualSteps()),
  "/api/held": () => json(demoState.held()),
  "/api/usage/limits": () => json(demoState.usageLimits()),
  // The demo has no check slot: the master switch reads as off, so no chip or strip renders.
  "/api/heavy-slot": () => json(DEMO_HEAVY_SLOT_OFF),
  "/api/update": () => json(demoState.update()),
  "/api/update/log": () => json({ phase: "idle", exitCode: null, log: "" }),
  "/api/update/last": () => json({ last: null }),
  "/api/herdr-update": () => json(demoState.herdrUpdate()),
  "/api/codex-update": () => json(demoState.codexUpdate()),
  // Fetched at mount alongside the other update GETs, and again by Settings → Plugins.
  // The `{}` tail landed in `store.pluginUpdates`, where Settings' `$derived` reads
  // `pluginUpdates?.plugins.filter(...)` — `{}` is truthy, so the optional chain did not
  // save it and the throw aborted Svelte's flush (#1821).
  "/api/plugin-update": () => json(demoState.pluginUpdate()),
  "/api/star-prompt": () => json(demoState.starPrompt()),
  "/api/git": () => json(demoState.gitStates()),
  "/api/activity": () => json(demoState.activityStates()),
  "/api/claude-alive": () => json(demoState.claudeAliveStates()),
  // Paired with /api/claude-alive: the client folds the boolean snapshot, then upgrades these
  // ids to `stranded`. `setClaudeAlive` does `for…of` over the value, so the permissive `{}`
  // tail threw there — BEFORE the folded liveness map was assigned, silently dropping the
  // whole claude-alive bootstrap (#1821).
  "/api/stranded": () => json(demoState.stranded()),
  "/api/working-blocked": () => json(demoState.workingBlockedStates()),
  // No demo session runs a background shell — an empty map keeps every flag inert.
  "/api/background-busy": () => json({}),
  "/api/holds": () => json(demoState.holdStates()),
  "/api/subagents": () => json(demoState.subagentStates()),
  "/api/preview": () => json(demoState.previewStates()),
  "/api/drain": () => json(demoState.drain()),
  "/api/automerge": () => json(demoState.autoMerge()),
  "/api/epics/completed": () => json(demoState.completedEpics()),
  "/api/epics/history": () => json(demoState.completedEpics().filter((e) => e.outcome != null)),
};

// ── lenses / drawers ─────────────────────────────────────────────────────
const lensGetRoutes: Record<string, GetHandler> = {
  "/api/settings": () => json(demoState.settings()),
  "/api/plugins": () => json({ plugins: demoState.plugins() }),
  "/api/diagnostics": () => json(demoState.diagnostics()),
  "/api/backlog": () => json(demoState.backlog()),
  "/api/queues": () => json(demoState.buildQueues()),
  "/api/reviews": () => json(demoState.reviews()),
  "/api/reviews/inflight": () => json([]),
  "/api/plan-gates": () => json(demoState.planGates()),
  "/api/plan-gates/inflight": () => json([]),
  "/api/recaps": () =>
    json(
      Object.fromEntries(
        Object.entries(demoState.recaps()).map(([id, recap]) => {
          const summary = { ...recap };
          delete summary.blocks;
          return [id, summary];
        }),
      ),
    ),
  "/api/up-next": () => json(demoState.upNext()),
  "/api/up-next/body": (url) => {
    const issue = demoState.issue(repoParam(url), Number(url.searchParams.get("number")));
    if (!issue) return json({ error: "issue not found" }, 404);
    return json(issue.author ? { body: issue.body, author: issue.author } : { body: issue.body });
  },
  "/api/steers": () => json(demoState.steers()),
  "/api/project-icons": () => json(demoState.projectIcons()),
  // The demo connects no machines, so nothing can be the settings source (#3967).
  "/api/settings-source": () => json({ source: null }),
};

// ── epics ────────────────────────────────────────────────────────────────
const epicsGetRoutes: Record<string, GetHandler> = {
  "/api/epics": (url) => json(demoState.epicSummaries(repoParam(url))),
  "/api/epic": (url) => {
    const parent = Number(url.searchParams.get("parent") ?? "0");
    const epic = demoState.epic(repoParam(url), parent);
    return epic ? json(epic) : new Response(null, { status: 404 });
  },
};

// ── New Task dialog (#1800) ──────────────────────────────────────────────
// The GETs the composer fires as it opens, once a repo is selected. Each answers the
// exact shape its `api.ts` caller consumes: `listBranches()` and `listIssues()` both
// assign a response array straight into a `$state` array typed non-optional, so the
// `{}` tail would put `undefined` there and the next `$derived` over it would throw
// inside Svelte's flush — the same crash `/api/repos` caused.
const newTaskGetRoutes: Record<string, GetHandler> = {
  "/api/branches": (url) => json(demoState.branches(repoParam(url))),
  "/api/branch-status": (url) =>
    json(demoState.branchStatus(repoParam(url), url.searchParams.get("branch") ?? "")),
  "/api/issues": (url) => json(demoState.issues(repoParam(url))),
};

// ── settings dialog (#1821) ──────────────────────────────────────────────────
// The GETs only the Settings panels fire, on mount. Both were reaching the permissive `{}`
// tail with a shape their caller cannot survive: DirPicker reads `listing.entries.length`
// and SettingsAccessPanel reads `tokens.length`. A throw from either lands inside Svelte's
// flush and ABORTS THE BATCH, which stops every queued user `$effect` in the app — the whole
// UI goes stale until a reload, with no visible error. Same failure as `/api/repos` (#1800)
// and `PUT /api/settings` (#2240): the fix is always a correctly-shaped response.
const settingsGetRoutes: Record<string, GetHandler> = {
  "/api/fs/dirs": (url) => json(demoState.dirs(url.searchParams.get("path") ?? "")),
  "/api/access-tokens": () => json(demoState.accessTokens()),
  // Settings → Machines (#2759) reads both on mount; the panel dereferences `instances`.
  "/api/instance": () => json(demoState.instance()),
  "/api/remote-instances": () => json(demoState.remoteInstances()),
  // The update window and badge read it at boot; both dereference `machines`.
  "/api/remote-instances/updates": () => json(demoState.machineUpdates()),
  // Settings → Notifications (#2696) reads both on mount; the panel dereferences `devices`.
  "/api/push/apns/config": () => json(demoState.apnsConfig()),
  "/api/push/devices": () => json(demoState.pushDevices()),
  // Settings → Decision model (#3071) reads it on mount and dereferences `env` / `defaults`.
  "/api/judge/connection": () => json(demoState.judgeConnection()),
  "/api/entire/connections": () => json(demoState.entireStatus()),
};

// ── repo-scoped lenses (#2295) ───────────────────────────────────────────────
// The Backlog drawer's PRs / Actions / Readiness tabs, the RepoSwitcher's two lazy
// reads, and Settings → Automation's role pickers. Every one of these was falling
// through to the permissive `{}` tail; `listPullRequests()`, `listWorkflowRuns()` and
// `getReadiness()` each assign a response field straight into a `$state` array or a
// required-field prop, so `{}` is the #1800 flush-abort again, one tab click away.
const repoLensGetRoutes: Record<string, GetHandler> = {
  "/api/prs": (url) => json(demoState.pullRequests(repoParam(url))),
  "/api/actions": (url) => json(demoState.workflowRuns(repoParam(url))),
  "/api/actions/history": (url) =>
    json(
      demoState.workflowHistory(repoParam(url), Number(url.searchParams.get("workflowId") ?? "0")),
    ),
  "/api/actions/run-jobs": (url) =>
    json(demoState.runJobs(repoParam(url), Number(url.searchParams.get("runId") ?? "0"))),
  "/api/readiness": (url) => json(demoState.readiness(repoParam(url))),
  "/api/readiness/overview": () => json(demoState.readinessOverview()),
  "/api/readiness/overview/issues": () => json(demoState.openReadinessIssues()),
  "/api/readiness/forge": () => json(demoState.forgeReadiness()),
  "/api/readiness/agent-config": () => json(demoState.repoAgentConfig()),
  "/api/readiness/harden": () => json(demoState.hardenPrompt()),
  "/api/readiness/drift": () => json(demoState.frameworkDrift()),
  "/api/readiness/greenfield": () => json(demoState.greenfieldReadiness()),
  "/api/repo-web": (url) => json(demoState.repoWeb(repoParam(url))),
  "/api/repo-roles": (url) => json(demoState.repoRoles(repoParam(url))),
  "/api/repo-collaborators": (url) => json(demoState.repoCollaborators(repoParam(url))),
  // The demo has no egress firewall, so nothing was blocked (#3922).
  "/api/repo-egress-blocks": () => json({ hosts: [] }),
  // …and no repo checkout to read lockfiles from (#3927).
  "/api/repo-egress-suggestions": () => json({ hosts: [] }),
  // …and spawns no agents, so no repo has an autonomous-tier dry run (#4598).
  "/api/repo-autonomy-probe": () => json({ probe: null }),
  // The demo spawns no agents, so no repo holds agent secrets (#4122). Saving one lands on the
  // permissive tail; the list stays empty.
  "/api/repo-secrets": () => json({ secrets: [] }),
  "/api/drain/queue": (url) => json(demoState.drainQueue(repoParam(url))),
  "/api/doc-agent/runs": (url) => json(demoState.docAgentRuns(repoParam(url))),
};

// ── usage lens (#2295) ───────────────────────────────────────────────────────
// `Usage.svelte`'s loaders all try/catch, but a `{}` body is `r.ok` so none of them
// catch anything — it lands in `$state` and the render `$derived` throws inside the
// flush. `range` is echoed back from the query (see the RANGE note in seed-usage.ts);
// an unrecognized value falls back to the same "7d" default the lens opens on rather
// than inventing a range the UI has no tab for.
const USAGE_RANGES = new Set<UsageRange>(["24h", "7d", "30d", "all"]);

function rangeParam(url: URL): UsageRange {
  const raw = url.searchParams.get("range") ?? "";
  return USAGE_RANGES.has(raw as UsageRange) ? (raw as UsageRange) : "7d";
}

const usageGetRoutes: Record<string, GetHandler> = {
  "/api/usage/breakdown": (url) => json(demoState.usageBreakdown(rangeParam(url))),
  "/api/usage/timeline": (url) => json(demoState.usageTimeline(rangeParam(url))),
  "/api/usage/delivery": (url) => json(demoState.deliveryMetrics(rangeParam(url))),
  "/api/usage/github": () => json(demoState.githubRateLimit()),
  "/api/usage/github-actions": () => json(demoState.githubActionsBilling()),
  "/api/wrapped": (url) => json(buildWrappedDemo(Number(url.searchParams.get("year")))),
  "/api/prompt-budget": () => json(demoState.promptBudgets()),
  // Steering report (#4175): the demo has no archived history to retro, so no report exists.
  "/api/steering/report": () => json({ running: false, report: null, trend: [], unread: false }),
  "/api/stuck/report": () => json({ running: false, report: null }),
  // No backups in the demo, so nothing to recover.
  "/api/stats-import": () => json({ offer: null, running: null, last: null }),
};

// ── ambient reads (#2295) ────────────────────────────────────────────────────
// Reachable but with nothing real to show, plus the three where `{}` was ALREADY the
// right answer. The latter are handled explicitly rather than left on the tail so that
// anything the dev-only `[demo-unmatched]` warn still prints is a genuine gap, not a
// known-benign one someone has to re-triage.
const ambientGetRoutes: Record<string, GetHandler> = {
  "/api/plugins/manage/installed": () => json(demoState.installedPlugins()),
  // The New Project dialog's owner picker: the operator plus the one org they belong to.
  "/api/github/owners": () => json({ login: DEMO_VIEWER, orgs: ["acme"] }),
  // The update modal's pre-flight. The demo deploys nothing, so the tree is genuinely
  // clean; `sig` is null because there is no diff to sign.
  "/api/update/dirty": () => json({ dirty: false, dirtyFiles: [], dirtyCount: 0, sig: null }),
  // Codex release notes: the seeded codex install is already current, so there is no
  // newer version to describe. `complete:true` — this is the whole (empty) answer, not a
  // truncated fetch the modal should offer to retry.
  "/api/codex-update/notes": () => json({ current: null, latest: null, notes: [], complete: true }),
  // The voice-whisper plugin is not installed in the demo, so the compose-bar mic keeps
  // the browser's Web Speech engine. Mirrors `VOICE_ABSENT` in api.ts.
  "/api/plugins/voice-whisper/status": () =>
    json({
      available: false,
      engine: null,
      model: null,
      ffmpeg: false,
      language: "auto",
      preferLocal: false,
      hint: "",
    }),
  // The four below are typed `Record<…>` by their `api.ts` callers, so `{}` genuinely
  // IS the correct "none" — no session in the scenario is blocked by a block reason,
  // carries a task amendment, had a spawn clamped/refused, or waits on a Login Request.
  "/api/blocks": () => json({}),
  "/api/amendments": () => json({}),
  "/api/spawn-notices": () => json({}),
  // No seeded session filed an agent problem report.
  "/api/agent-reports": () => json({}),
  "/api/login-requests": () => json({}),
  "/api/gh-permission-requests": () => json({}),
  "/api/shared-repo-requests": () => json({}),
  "/api/action-requests": () => json({}),
  // No seeded session has a PR with review feedback waiting (#4126).
  "/api/review-feedback/pending": () => json({}),
  // The demo runs no agents, so the Operator Assistant (#1446) can't either. `reason` stays null:
  // neither live-node failure (no `claude`, herdr down) is true of a demo.
  "/api/operator-assistant": () => json({ available: false, reason: null, session: null }),
};

const exactGetRoutes: Record<string, GetHandler> = {
  ...bootstrapGetRoutes,
  ...lensGetRoutes,
  ...epicsGetRoutes,
  ...newTaskGetRoutes,
  ...settingsGetRoutes,
  ...repoLensGetRoutes,
  ...usageGetRoutes,
  ...ambientGetRoutes,
};

// ── session-detail tabs (Task 8 sibling audit) ─────────────────────────────
// Every GET a Viewport tab (or its always-on chrome) fires when a session is opened,
// plus the single-session PR-state GET. Each returns a correctly-shaped, never-`{}`
// response — see the matching demoState getter in state.ts for the exact fallback
// shape per endpoint. Must run after the exact-match table above — "done" (etc.)
// isn't a session id, so the exact routes take priority.
function handleSessionDetailGet(path: string, url: URL): Response | null {
  if (/^\/api\/sessions\/[^/]+\/recap$/.test(path)) {
    const recap = demoState.recaps()[seg(path, 3)];
    return recap ? json(recap) : json({ error: "not found" }, 404);
  }
  if (/^\/api\/sessions\/[^/]+\/git$/.test(path)) {
    const git = demoState.gitState(seg(path, 3));
    return git ? json(git) : new Response(null, { status: 404 });
  }
  // No demo session was ever steered: an empty log keeps every card's verdict honest.
  if (/^\/api\/sessions\/[^/]+\/steer-log$/.test(path)) return json([]);
  if (/^\/api\/sessions\/[^/]+\/diff$/.test(path)) {
    return json(demoState.diff(seg(path, 3)));
  }
  if (/^\/api\/sessions\/[^/]+\/scratchpad$/.test(path)) {
    // Root listing only (matches the demo's flat, non-nested scratchpad seeds); a
    // non-root `path` query still returns a valid empty listing at that path, never {}.
    const reqPath = url.searchParams.get("path") ?? "";
    const root = demoState.scratchpadRoot(seg(path, 3));
    return json(reqPath ? { path: reqPath, parent: "", entries: [] } : root);
  }
  // Task-id menu's "Copy scratchpad path": a plausible host path, never the tail's `{}`
  // (the caller reads `.path` and would copy "undefined").
  if (/^\/api\/sessions\/[^/]+\/scratchpad\/root$/.test(path)) {
    return json({ path: `/tmp/claude-1000/demo/${seg(path, 3)}/scratchpad` });
  }
  if (/^\/api\/sessions\/[^/]+\/worktree$/.test(path)) {
    // Demo has no seeded worktree tree; return a valid (empty) listing so the Files-tab
    // Worktree view renders its empty state instead of crashing on a shapeless {} body.
    const reqPath = url.searchParams.get("path") ?? "";
    return json({ path: reqPath, parent: reqPath ? "" : null, entries: [] });
  }
  if (/^\/api\/sessions\/[^/]+\/usage$/.test(path)) {
    return json(demoState.sessionUsage(seg(path, 3)));
  }
  if (/^\/api\/sessions\/[^/]+\/leftovers$/.test(path)) {
    return json(demoState.leftovers());
  }
  // Lasting steers (#4590): no demo session keeps any, so the Chat shows no list.
  if (/^\/api\/sessions\/[^/]+\/lasting-constraints$/.test(path)) {
    return json({ constraints: [] });
  }
  return handlePlanGet(path);
}

function handlePlanGet(path: string): Response | null {
  if (/^\/api\/sessions\/[^/]+\/plan$/.test(path)) {
    const id = seg(path, 3);
    if (!demoState.sessions().some((session) => session.id === id))
      return json({ error: "Unknown session" }, 404);
    const gate = demoState.planGates()[id];
    if (!gate) return json({ error: "No plan", code: "no_plan" }, 404);
    return json({ plan: gate.plan, planHash: gate.planHash, revision: null });
  }
  if (/^\/api\/sessions\/[^/]+\/queue$/.test(path)) {
    return json(demoState.sessionBuildQueue(seg(path, 3)));
  }
  return null;
}

// ── issue peek (#2295) ───────────────────────────────────────────────────────
/** GET /api/issues/:number?repo= — the session card's hover issue preview.
 *
 *  Wrapped under `issue`, NOT returned bare: `getIssue()` reads `body.issue ?? null`, so
 *  a bare `Issue` is discarded exactly as the permissive `{}` tail was and the preview
 *  renders blank fields either way. Must run after the exact-match table — `/api/issues`
 *  with no number is the list endpoint. */
function handleIssuePeekGet(path: string, url: URL): Response | null {
  if (!/^\/api\/issues\/[^/]+$/.test(path)) return null;
  const number = Number(seg(path, 3));
  if (!Number.isFinite(number)) return json({ issue: null });
  return json({ issue: demoState.issue(repoParam(url), number) });
}

/** GET /api/manual-steps/:sessionId/prompt — a short stand-in for the server's fenced prompt. */
function handleOwedPromptGet(path: string): Response | null {
  if (!/^\/api\/manual-steps\/[^/]+\/prompt$/.test(path)) return null;
  const rec = demoState.outstandingManualSteps().find((r) => r.sessionId === seg(path, 3));
  if (!rec) return json({ error: "post-merge steps not found" }, 404);
  const open = rec.steps.filter((s) => s.doneAt == null).map((s) => `- ${s.text}`);
  return json({ prompt: `PR #${rec.prNumber} has merged. Open steps:\n${open.join("\n")}` });
}

function handleGet(path: string, url: URL): Response | null {
  const exact = exactGetRoutes[path];
  if (exact) return exact(url);
  return (
    handleOwedPromptGet(path) ?? handleIssuePeekGet(path, url) ?? handleSessionDetailGet(path, url)
  );
}

// ── session mutations ───────────────────────────────────────────────────────
// The `/api/sessions/:id/<tail>` (+ `DELETE /api/sessions/:id`) family is
// data-driven: one row per (method, tail pattern) rather than a chain of
// `if (method === … && regex.test(path))` branches, so adding a route doesn't
// grow this function's branching — only the table.
type SessionMutationHandler = (path: string, body: unknown) => Response;

const sessionIdMutationRoutes: ReadonlyArray<{
  method: string;
  pattern: RegExp;
  handle: SessionMutationHandler;
}> = [
  {
    // POST /api/sessions/:id/reply
    method: "POST",
    pattern: /^\/api\/sessions\/[^/]+\/reply$/,
    handle: (path, body) => {
      demoState.reply(seg(path, 3), field<string>(body, "text") ?? "");
      return json({});
    },
  },
  {
    // PUT /api/sessions/:id/autopilot
    method: "PUT",
    pattern: /^\/api\/sessions\/[^/]+\/autopilot$/,
    handle: (path, body) => {
      demoState.setAutopilot(seg(path, 3), field<boolean | null>(body, "enabled") ?? null);
      return json({});
    },
  },
  {
    // POST /api/sessions/:id/review-plan
    method: "POST",
    pattern: /^\/api\/sessions\/[^/]+\/review-plan$/,
    handle: (path) => {
      const status = demoState.reviewPlan(seg(path, 3));
      return json({ status });
    },
  },
  {
    // POST /api/sessions/:id/go  (release plan gate)
    method: "POST",
    pattern: /^\/api\/sessions\/[^/]+\/go$/,
    handle: (path) => {
      const ok = demoState.releasePlanGate(seg(path, 3));
      return json({ ok }, ok ? 200 : 409);
    },
  },
  {
    // POST /api/sessions/:id/answer-plan-questions
    method: "POST",
    pattern: /^\/api\/sessions\/[^/]+\/answer-plan-questions$/,
    handle: (path) => json(demoState.answerPlanQuestions(seg(path, 3))),
  },
  {
    // POST /api/sessions/:id/git/merge
    method: "POST",
    pattern: /^\/api\/sessions\/[^/]+\/git\/merge$/,
    handle: (path) => json(demoState.mergePr(seg(path, 3))),
  },
  {
    // POST /api/sessions/:id/git/close
    method: "POST",
    pattern: /^\/api\/sessions\/[^/]+\/git\/close$/,
    handle: (path) => json(demoState.closePr(seg(path, 3))),
  },
  {
    // POST /api/sessions/:id/ready
    method: "POST",
    pattern: /^\/api\/sessions\/[^/]+\/ready$/,
    handle: (path, body) => {
      demoState.setReadyToMerge(seg(path, 3), field<boolean>(body, "ready") ?? true);
      return json({});
    },
  },
  {
    // POST /api/sessions/:id/shelve
    method: "POST",
    pattern: /^\/api\/sessions\/[^/]+\/shelve$/,
    handle: (path, body) => {
      demoState.setShelved(seg(path, 3), field<boolean>(body, "shelved") ?? true);
      return json({ ok: true });
    },
  },
  {
    // POST /api/sessions/:id/ack-manual-steps
    method: "POST",
    pattern: /^\/api\/sessions\/[^/]+\/ack-manual-steps$/,
    handle: (path) => {
      demoState.ackManualSteps(seg(path, 3));
      return json({ ok: true });
    },
  },
  {
    // POST /api/sessions/:id/restore
    method: "POST",
    pattern: /^\/api\/sessions\/[^/]+\/restore$/,
    handle: (path) => {
      const s = demoState.restoreSession(seg(path, 3));
      return s ? json(s) : json({ error: "not found" }, 404);
    },
  },
  {
    // DELETE /api/sessions/:id  (archive)
    method: "DELETE",
    pattern: /^\/api\/sessions\/[^/]+$/,
    handle: (path) => {
      demoState.archiveSession(seg(path, 3));
      return json({});
    },
  },
];

function handleSessionMutation(
  method: string,
  path: string,
  url: URL,
  body: unknown,
): Response | null {
  // POST /api/sessions/clear-merged — archives the given merged ids in demoState.
  // Shape matches clearMerged() in api.ts. Handled before the /:id/<tail> table
  // below — "clear-merged" isn't a session id.
  if (method === "POST" && path === "/api/sessions/clear-merged") {
    return json(demoState.clearMerged(field<string[]>(body, "ids") ?? []));
  }
  // POST /api/sessions — New Task create + clean-terminal create. Handled before the
  // /:id/<tail> table (there is no id segment). Without it the `{ok:true}` tail let
  // `createSession()` resolve to a body with no `id`, and the page then selected
  // `undefined` instead of the new session.
  if (method === "POST" && path === "/api/sessions") {
    const repoPath = str(body, "repoPath");
    if (!repoPath) return json({ error: "repoPath required" }, 400);
    return json(demoState.createSession(createInputFrom(body, repoPath)));
  }
  // POST /api/epic/approve-next needs the URL query, so it's handled here alongside
  // the other epic-shaped mutations rather than inline in handleApi.
  if (method === "POST" && path === "/api/epic/approve-next") {
    const parent = Number(url.searchParams.get("parent") ?? "0");
    const epic = demoState.approveEpicNext(repoParam(url), parent);
    return epic ? json(epic) : new Response(null, { status: 404 });
  }
  const route = sessionIdMutationRoutes.find((r) => r.method === method && r.pattern.test(path));
  return route ? route.handle(path, body) : null;
}

// ── epic queue (#2624) ───────────────────────────────────────────────────────
// POST|DELETE /api/epic/queue — the demo has no drain to queue on; answer the epic so the caller
// gets its real shape. PUT (reorder, #2973) echoes the requested order as the new queue.
function handleEpicQueueMutation(
  method: string,
  path: string,
  url: URL,
  body: unknown,
): Response | null {
  if (path !== "/api/epic/queue") return null;
  if (method === "PUT") return json({ queued: field<number[]>(body, "order") ?? [] });
  if (method !== "POST" && method !== "DELETE") return null;
  const parent = Number(url.searchParams.get("parent") ?? "0");
  const epic = demoState.epic(repoParam(url), parent);
  return epic ? json(epic) : new Response(null, { status: 404 });
}

// ── held-session mutations ───────────────────────────────────────────────────
function handleHeldMutation(method: string, path: string): Response | null {
  // POST /api/held/:id/spawn
  if (method === "POST" && /^\/api\/held\/[^/]+\/spawn$/.test(path)) {
    const s = demoState.spawnHeld(seg(path, 3));
    return s ? json(s) : new Response(null, { status: 404 });
  }
  return null;
}

// ── manual-steps (Owed lens) mutations ───────────────────────────────────────
function handleManualStepsMutation(method: string, path: string, body: unknown): Response | null {
  // POST /api/manual-steps/:sessionId/steps/:stepId — tick/un-tick one owed step.
  if (method === "POST" && /^\/api\/manual-steps\/[^/]+\/steps\/[^/]+$/.test(path)) {
    const updated = demoState.setManualStepDone(
      seg(path, 3),
      seg(path, 5),
      field<boolean>(body, "done") ?? true,
    );
    return updated ? json(updated) : new Response(null, { status: 404 });
  }
  // POST /api/manual-steps/:sessionId/dismiss — clear a whole owed record.
  if (method === "POST" && /^\/api\/manual-steps\/[^/]+\/dismiss$/.test(path)) {
    const updated = demoState.dismissManualSteps(seg(path, 3));
    return updated ? json(updated) : new Response(null, { status: 404 });
  }
  // POST /api/manual-steps/:sessionId/handoff — the demo's agents take no input, so it only acks.
  if (method === "POST" && /^\/api\/manual-steps\/[^/]+\/handoff$/.test(path)) {
    return json({ ok: true });
  }
  return null;
}

// ── settings mutations ───────────────────────────────────────────────────────
/** PUT /api/settings — every settings control in the dialog saves through here.
 *
 *  Without a handler this fell to the permissive `{ok:true}` tail, and callers that assign the
 *  echoed field straight back (`defaultModel = r.defaultModel`) got `undefined`. A required-string
 *  prop turning undefined throws inside a `$derived` during Svelte's flush, which aborts the batch
 *  and leaves the whole Settings subtree stale until a reload (#2240). */
function handleSettingsMutation(method: string, path: string, body: unknown): Response | null {
  if (method !== "PUT" || path !== "/api/settings") return null;
  // The server takes exactly one field per call and dispatches on the first it recognizes.
  const entries = body && typeof body === "object" ? Object.entries(body) : [];
  const patch = entries[0];
  if (!patch) return json(demoState.settings());
  return json(demoState.patchSettings(patch[0], patch[1]));
}

/** PUT /api/settings-source (#3967): clearing answers the unchanged `{source:null}`; naming a
 *  machine answers what the server says for one it doesn't know, since the demo connects none. */
function handleSettingsSourceMutation(
  method: string,
  path: string,
  body: unknown,
): Response | null {
  if (method !== "PUT" || path !== "/api/settings-source") return null;
  return str(body, "instanceId") ? json({ error: "not found" }, 404) : json({ source: null });
}

/** Settings → Decision model writes (#3071). The demo has no backend to check a key against, so a
 *  key save answers honestly that it could not be checked and nothing was stored; every other
 *  write answers the unchanged status — a correctly-shaped JudgeConnectionStatus, never the
 *  generic success stub, which the panel would adopt and then dereference. */
function handleJudgeConnectionMutation(
  method: string,
  path: string,
  body: unknown,
): Response | null {
  const status = path === "/api/judge/connection" && (method === "PUT" || method === "DELETE");
  const verify = path === "/api/judge/connection/verify" && method === "POST";
  if (!status && !verify) return null;
  if (method === "PUT" && str(body, "key")) {
    return json({ error: "unreachable", field: "key", status: null }, 502);
  }
  return json(demoState.judgeConnection());
}

/** Settings → Workspace → Entire writes (#4763). The demo reaches no Entire host and changes no git
 *  config, and says so; the generic success stub would be adopted as a status. */
function handleEntireMutation(method: string, path: string): Response | null {
  if (method === "GET" || !path.startsWith("/api/entire/")) return null;
  if (path === "/api/entire/git-include") return json({ error: "git_config_failed" }, 500);
  return method === "DELETE"
    ? json({ error: "not_found" }, 404)
    : json({ error: "unreachable" }, 502);
}

// ── repo mutations (#2295) ───────────────────────────────────────────────────
/** The two mutations that reach a surface this change made live.
 *
 *  `POST /api/projects` needs a real handler for the same reason `POST /api/sessions`
 *  did: `NewProject.svelte` passes the response into `ondone(entry, …)` and the caller
 *  reads `entry.path`, so the `{ok:true}` tail put `undefined` there. (The New Task
 *  Shape/Attach buttons deliberately stay on the tail — they degrade honestly, and there
 *  is no LLM round-trip to simulate. See coverage.test.ts.)
 *
 *  `POST /api/adopt-gitignore` is the Readiness panel's Adopt button, which only became
 *  clickable because this change seeded that panel. `already` is the honest answer: the
 *  demo opens no PRs, and the seeded repos' `.gitignore` needs nothing. */
function handleRepoMutation(method: string, path: string, body: unknown): Response | null {
  if (method === "POST" && path === "/api/projects") {
    const name = str(body, "name");
    if (!name) return json({ error: "newproject_failed_name_required" }, 400);
    return json(
      demoState.createProject(
        name,
        str(body, "owner"),
        field<boolean>(body, "createRemote") === true,
      ),
    );
  }
  if (method === "POST" && path === "/api/adopt-gitignore") {
    return json({ status: "already" });
  }
  if (method === "POST" && path === "/api/readiness/overview/issues") {
    return json(
      demoState.fileReadinessIssues(
        field<string[]>(body, "repos") ?? [],
        field<GuardrailId>(body, "check") ?? null,
      ),
    );
  }
  // Protected-path proposals (#4599): a canned classifier answer — nothing is spawned.
  if (method === "POST" && path === "/api/protected-path-proposals") {
    return json({
      status: "ok",
      scanned: 30,
      proposals: [
        {
          path: "infra/deploy.sh",
          tier: "riskiest",
          prs: [
            { number: 412, title: "ci: deploy previews from tags" },
            { number: 398, title: "fix: deploy script quoting" },
          ],
        },
        {
          path: "db/migrations/0042_users.sql",
          tier: "riskiest",
          prs: [{ number: 405, title: "feat: user handles" }],
        },
      ],
    });
  }
  return null;
}

/** Project bootstrap writes (#3105): the demo persists none, so it answers the unchanged `off`
 *  view — a correctly-shaped RepoBootstrapView, never the generic success stub. */
function handleRepoBootstrapMutation(method: string, path: string): Response | null {
  const write =
    (method === "PUT" && path === "/api/repo-bootstrap") ||
    (method === "POST" && path === "/api/repo-bootstrap/override");
  return write ? json(DEMO_BOOTSTRAP) : null;
}

/** The demo spawns no helper, so a steering (or stuck) run answers the server's own "unavailable" refusal
 *  (the lens shows its retry hint) rather than the success stub, which would spin forever. */
function handleSteeringMutation(method: string, path: string): Response | null {
  if (method !== "POST") return null;
  if (path === "/api/steering/report/seen") return json({ unread: false });
  if (path.startsWith("/api/stats-import/"))
    return json({ error: "stats import unavailable" }, 503);
  if (path === "/api/stuck/report/run") return json({ error: "stuck report unavailable" }, 503);
  if (path !== "/api/steering/report/run") return null;
  return json({ error: "steering report unavailable" }, 503);
}

function handleMutation(method: string, path: string, url: URL, body: unknown): Response | null {
  return (
    handleSteeringMutation(method, path) ??
    handleSettingsMutation(method, path, body) ??
    handleSettingsSourceMutation(method, path, body) ??
    handleJudgeConnectionMutation(method, path, body) ??
    handleEntireMutation(method, path) ??
    handleRepoMutation(method, path, body) ??
    handleRepoBootstrapMutation(method, path) ??
    handleSessionMutation(method, path, url, body) ??
    handleEpicQueueMutation(method, path, url, body) ??
    handleHeldMutation(method, path) ??
    handleManualStepsMutation(method, path, body)
  );
}

/** Map an intercepted `/api/**` request to a Response. Always resolves; never throws. */
export async function handleApi(method: string, url: URL, body: unknown): Promise<Response> {
  try {
    const path = url.pathname;
    const m = method.toUpperCase();
    const res = m === "GET" ? handleGet(path, url) : handleMutation(m, path, url, body);
    if (res) return res;

    // Permissive fallback for off-screen endpoints: unmatched read → benign empty
    // object; unmatched mutation → a generic success. Keeps the demo UI from
    // erroring on endpoints no showcased screen touches.
    //
    // It is shape-BLIND, though, so it is only benign for a caller whose type tolerates
    // `{}` (a `Record<string, …>` map). Hand it to a caller expecting an array or a
    // required field and the `undefined` that lands downstream throws inside a `$derived`
    // during Svelte's flush, which aborts the batch and freezes every user `$effect` in the
    // app — a stale UI with no visible error (#1821, #1800, #2240). Dev-only warn so the
    // next such gap announces itself in `bun run dev:demo` instead of presenting as a
    // mysteriously frozen page; silent in the built public demo.
    if (import.meta.env.DEV) console.warn("[demo-unmatched]", m, path);
    return fallthrough(m === "GET", "1");
  } catch {
    // Never throw out of the transport — a malformed request degrades to a stub.
    return fallthrough(method.toUpperCase() === "GET", "error");
  }
}
