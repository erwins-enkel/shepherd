// Bundled Sentry plugin (#2464, epic #2467): Sentry → triaged GitHub issues → normal drain.
// Off by default: it loads (so its settings panel is visible) but every tick is a no-op until
// the operator enables it. Plugin code — reaches core only through `ctx`.

import type { PluginContext } from "../../types";
import { isSlug } from "./api";
import { localizedView, requestLocale } from "../shared";
import { buildView, STRINGS, type PanelInput, type Strings } from "./panel";
import { createPoller, type Poller } from "./poller";
import { registerTriageRoutes } from "./triage";
import {
  clampInt,
  dayKey,
  filedToday,
  POLL_MINUTES,
  readMappings,
  readSettings,
  readStatus,
  readSuggestions,
  readTokenHost,
  TIMES_SEEN,
  writeMappings,
  writeSettings,
  writeSuggestions,
  writeTokenHost,
  type MappingSource,
  type Settings,
} from "./state";

/** Scheduler granularity; the configured poll interval is enforced inside `tick()`. */
const TICK_MS = 60_000;

type Body = Record<string, unknown>;

async function readBody(req: Request): Promise<Body> {
  try {
    const b: unknown = await req.json();
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Body) : {};
  } catch {
    return {};
  }
}

const reply = (msg: string, status = 200) => new Response(msg, { status });

/** `https://host[/path]` without a trailing slash, or null. Plain http would send the token in
 *  the clear (#3338). */
export function normalizeHost(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:") return null;
    if (u.username || u.password || u.search || u.hash) return null;
    return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

/** Merge a submitted settings form into `cur`; a string is an error message. */
export function applySettingsForm(cur: Settings, b: Body, t: Strings): Settings | string {
  const next = { ...cur };
  if (typeof b.enabled === "boolean") next.enabled = b.enabled;
  if (typeof b.host === "string") {
    const host = normalizeHost(b.host);
    if (!host) return t.invalidHost;
    next.host = host;
  }
  if (typeof b.org === "string") {
    const org = b.org.trim();
    if (org && !isSlug(org)) return t.invalidOrg;
    next.org = org;
  }
  next.pollMinutes = clampInt(b.pollMinutes, POLL_MINUTES.min, POLL_MINUTES.max, cur.pollMinutes);
  next.minTimesSeen = clampInt(b.minTimesSeen, TIMES_SEEN.min, TIMES_SEEN.max, cur.minTimesSeen);
  return next;
}

export default function register(ctx: PluginContext): void {
  const { state, log } = ctx;
  // A token saved before host binding (#3338) is bound once to the host it was used with.
  const legacyHost = readSettings(state).host;
  if (ctx.secrets.get("token") && !readTokenHost(state) && normalizeHost(legacyHost) === legacyHost)
    writeTokenHost(state, legacyHost);
  const poller: Poller = createPoller({
    state,
    secrets: ctx.secrets,
    envToken: () => process.env.SHEPHERD_SENTRY_TOKEN,
    issues: ctx.issues,
    sessions: ctx.sessions,
    agents: ctx.agents,
    repos: () => ctx.repos.list(),
    fetch: (input, init) => fetch(input, init),
    now: () => new Date(),
    log,
  });

  const usableRepos = () => ctx.repos.list().filter((r) => !r.lightweight);
  const strings = (req: Request) => STRINGS[requestLocale(req)];

  function republish(): void {
    const day = dayKey(new Date());
    const input: PanelInput = {
      settings: readSettings(state),
      hasToken: poller.hasToken(),
      status: readStatus(state),
      mappings: readMappings(state),
      suggestions: readSuggestions(state),
      repos: usableRepos(),
      filedToday: (repo) => filedToday(state, repo, day),
      rejected: poller.stage.rejected(),
    };
    ctx.publishUI(localizedView((locale) => buildView(input, locale)));
  }

  /** Run a background job, then refresh the panel; failures are logged, never thrown. */
  function background(what: string, job: () => Promise<unknown>): void {
    void job()
      .catch((e: unknown) => log.warn(`${what} failed: ${(e as Error).message}`))
      .finally(republish);
  }

  function setMapping(
    req: Request,
    repo: string,
    project: string,
    source: MappingSource,
  ): Response {
    const t = strings(req);
    if (!usableRepos().some((r) => r.path === repo)) return reply(t.invalidRepo, 400);
    if (!isSlug(project)) return reply(t.invalidProject, 400);
    const mappings = readMappings(state);
    mappings[repo] = { project, autoDrain: mappings[repo]?.autoDrain ?? false, source };
    writeMappings(state, mappings);
    writeSuggestions(
      state,
      readSuggestions(state).filter((s) => s.repo !== repo),
    );
    republish();
    return reply(t.saved);
  }

  ctx.route("POST", "settings", async (req) => {
    const b = await readBody(req);
    const cur = readSettings(state);
    const next = applySettingsForm(cur, b, strings(req));
    if (typeof next === "string") return reply(next, 400);
    if (typeof b.token === "string" && b.token.trim()) {
      await ctx.secrets.set("token", b.token.trim());
      writeTokenHost(state, next.host);
    }
    writeSettings(state, next);
    if (next.enabled && !cur.enabled) background("detect", () => poller.detect());
    republish();
    return reply(strings(req).saved);
  });

  ctx.route("POST", "mapping/add", async (req) => {
    const b = await readBody(req);
    const repo = String(b.mapRepo ?? "");
    if (repo === "") return reply(strings(req).pickRepo, 400);
    const project = typeof b.mapProject === "string" ? b.mapProject.trim() : "";
    return setMapping(req, repo, project, "manual");
  });

  ctx.route("POST", "mapping/confirm", async (req) => {
    const b = await readBody(req);
    const repo = String(b.repo ?? "");
    const project = String(b.project ?? "");
    const sg = readSuggestions(state).find((s) => s.repo === repo && s.project === project);
    return setMapping(req, repo, project, sg?.source ?? "manual");
  });

  ctx.route("POST", "mapping/remove", async (req) => {
    const repo = String((await readBody(req)).repo ?? "");
    const mappings = readMappings(state);
    if (!mappings[repo]) return reply(strings(req).unknownMapping, 404);
    delete mappings[repo];
    writeMappings(state, mappings);
    republish();
    return reply(strings(req).saved);
  });

  ctx.route("POST", "mapping/auto-drain", async (req) => {
    const b = await readBody(req);
    const repo = String(b.repo ?? "");
    const mappings = readMappings(state);
    const m = mappings[repo];
    if (!m || typeof b.autoDrain !== "boolean") return reply(strings(req).unknownMapping, 404);
    mappings[repo] = { ...m, autoDrain: b.autoDrain };
    writeMappings(state, mappings);
    republish();
    return reply(strings(req).saved);
  });

  ctx.route("POST", "detect", async (req) => {
    await poller.detect();
    republish();
    return reply(strings(req).detected);
  });

  ctx.route("POST", "poll-now", (req) => {
    background("poll", () => poller.poll());
    return reply(strings(req).pollStarted);
  });

  registerTriageRoutes(ctx, poller.stage, republish, requestLocale);

  ctx.schedule(TICK_MS, async () => {
    await poller.tick();
    republish();
  });
  republish();
}
