import { test, expect, beforeEach, afterEach } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  realpathSync,
  existsSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../src/store";
import { EventHub } from "../src/events";
import { makeApp, type AppDeps } from "../src/server";
import {
  config,
  clampCap,
  clampFraction,
  PR_REVIEW_CYCLES_MIN,
  PR_REVIEW_CYCLES_MAX,
} from "../src/config";
import type { AuthMode } from "../src/auth-mode";
import { EFFORTS } from "../src/types";
import { OPERATOR_LANGUAGES, normalizeOperatorLanguage } from "../src/operator-language";
import {
  DEFAULT_ASSISTANT_PERMISSIONS,
  type AssistantPermissions,
} from "../src/operator-assistant-permissions";
import { DEFAULT_HOUSE_STACK, type HouseStack, type HouseStackResolver } from "../src/house-stack";
import { DEFAULT_ISSUE_FILTER } from "../src/issue-filter";
import { JudgeSettings } from "../src/judge-settings";
import type { Judge } from "../src/judge";

let tmp: string;
let savedRoot: string;
let savedCeiling: string;
let savedRc: boolean;
let savedRpm: boolean;
let savedHk: boolean;
let savedPrCap: number;
let savedPlanCap: number;
let savedDefaultModel: string;
let savedDefaultCodexModel: string;
let savedEngineEfforts: { claude: string; codex: string; global: string };
const ROLE_BASES = ["critic", "planner", "recap", "docAgent", "namer", "autopilot"] as const;
let savedRoleEnvs: Record<string, string>;
let savedDefaultAgentProvider: typeof config.defaultAgentProvider;
let savedExtraCredits: number;
let savedAuthMode: AuthMode;
let savedOperatorLanguage: typeof config.operatorLanguage;
let savedAuthApiKeyHelperPath: string | null;
let savedHome: string | undefined;
let savedTuiFullscreen: boolean;
let savedTuiDisableMouse: boolean;
let savedUsageDowngrade: {
  enabled: boolean;
  pct: number;
  model: string;
};

beforeEach(() => {
  // realpath so comparisons hold where tmpdir() is a symlink (macOS)
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "shepherd-settings-test-")));
  mkdirSync(join(tmp, "child"));
  savedRoot = config.repoRoot; // PUT mutates the shared config; restore after
  savedCeiling = config.rootCeiling;
  savedRc = config.remoteControlAtStartup;
  savedRpm = config.reducedPushMode;
  savedHk = config.sessionHousekeepingEnabled;
  savedPrCap = config.prReviewCyclesCap;
  savedPlanCap = config.planReviewCyclesCap;
  savedDefaultModel = config.defaultModel;
  savedDefaultCodexModel = config.defaultCodexModel;
  savedEngineEfforts = {
    claude: config.defaultClaudeEffort,
    codex: config.defaultCodexEffort,
    global: config.defaultEffort,
  };
  savedRoleEnvs = {};
  const cfg = config as unknown as Record<string, string>;
  for (const role of ROLE_BASES) {
    savedRoleEnvs[`${role}Cli`] = cfg[`${role}Cli`]!;
    savedRoleEnvs[`${role}Model`] = cfg[`${role}Model`]!;
    savedRoleEnvs[`${role}Effort`] = cfg[`${role}Effort`]!;
  }
  savedDefaultAgentProvider = config.defaultAgentProvider;
  savedExtraCredits = config.extraCreditsDrainCeiling;
  savedAuthMode = config.authMode;
  savedOperatorLanguage = config.operatorLanguage;
  savedAuthApiKeyHelperPath = config.authApiKeyHelperPath;
  savedTuiFullscreen = config.tuiFullscreen;
  savedTuiDisableMouse = config.tuiDisableMouse;
  savedUsageDowngrade = {
    enabled: config.usageDowngradeEnabled,
    pct: config.usageDowngradePct,
    model: config.usageDowngradeModel,
  };
  savedHome = process.env.HOME;
  // the ceiling is the immutable boundary; point it at our temp dir for the test so
  // dirs inside tmp validate and the dir browser is confined to tmp.
  config.rootCeiling = tmp;
  // redirect HOME so putAnthropicApiKey writes into our temp dir, not ~/.shepherd
  process.env.HOME = tmp;
});

afterEach(() => {
  config.repoRoot = savedRoot;
  config.rootCeiling = savedCeiling;
  config.remoteControlAtStartup = savedRc;
  config.reducedPushMode = savedRpm;
  config.sessionHousekeepingEnabled = savedHk;
  config.prReviewCyclesCap = savedPrCap;
  config.planReviewCyclesCap = savedPlanCap;
  config.defaultModel = savedDefaultModel;
  config.defaultCodexModel = savedDefaultCodexModel;
  config.defaultClaudeEffort = savedEngineEfforts.claude;
  config.defaultCodexEffort = savedEngineEfforts.codex;
  config.defaultEffort = savedEngineEfforts.global;
  const cfg = config as unknown as Record<string, string>;
  for (const role of ROLE_BASES) {
    cfg[`${role}Cli`] = savedRoleEnvs[`${role}Cli`]!;
    cfg[`${role}Model`] = savedRoleEnvs[`${role}Model`]!;
    cfg[`${role}Effort`] = savedRoleEnvs[`${role}Effort`]!;
  }
  config.defaultAgentProvider = savedDefaultAgentProvider;
  config.extraCreditsDrainCeiling = savedExtraCredits;
  config.authMode = savedAuthMode;
  config.operatorLanguage = savedOperatorLanguage;
  config.authApiKeyHelperPath = savedAuthApiKeyHelperPath;
  config.tuiFullscreen = savedTuiFullscreen;
  config.tuiDisableMouse = savedTuiDisableMouse;
  config.usageDowngradeEnabled = savedUsageDowngrade.enabled;
  config.usageDowngradePct = savedUsageDowngrade.pct;
  config.usageDowngradeModel = savedUsageDowngrade.model;
  if (savedHome !== undefined) process.env.HOME = savedHome;
  else delete process.env.HOME;
  rmSync(tmp, { recursive: true, force: true });
});

function harness(
  opts: {
    codexAuthMode?: "chatgpt" | "apikey" | "unknown";
    judgeSettings?: AppDeps["judgeSettings"];
    mythosAvailable?: boolean | ((model?: string) => boolean);
  } = {},
): {
  app: ReturnType<typeof makeApp>;
  store: SessionStore;
} {
  const store = new SessionStore(":memory:");
  const deps: AppDeps = {
    store,
    events: new EventHub(),
    service: {} as any,
    usageLimits: { limits: () => ({}) } as any,
    readCodexAuthMode: () => opts.codexAuthMode ?? "unknown",
    mythosAvailable:
      typeof opts.mythosAvailable === "function"
        ? opts.mythosAvailable
        : () => (opts.mythosAvailable as boolean | undefined) ?? false,
    ...(opts.judgeSettings ? { judgeSettings: opts.judgeSettings } : {}),
  };
  return { app: makeApp(deps), store };
}

const put = (app: ReturnType<typeof makeApp>, body: unknown) =>
  app.fetch(
    new Request("http://x/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

const patch = (app: ReturnType<typeof makeApp>, body: unknown) =>
  app.fetch(
    new Request("http://x/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

test("PATCH /api/settings persists one setting, returns a partial response, and refreshes via GET", async () => {
  config.repoRoot = tmp;
  const { app, store } = harness();
  for (const value of [true, false]) {
    const res = await patch(app, { reducedPushMode: value });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reducedPushMode: value });
    expect(config.reducedPushMode).toBe(value);
    expect(store.getSetting("reducedPushMode")).toBe(value ? "1" : "0");
    const got = await (await app.fetch(new Request("http://x/api/settings"))).json();
    expect(got.reducedPushMode).toBe(value);
    expect(got.repoRoot).toBe(tmp);
  }
  expect(store.getSetting("repoRoot")).toBeNull();
});

test("PATCH /api/settings reuses setting validation and numeric clamping", async () => {
  config.reducedPushMode = false;
  const { app, store } = harness();
  const bad = await patch(app, { reducedPushMode: "true" });
  expect(bad.status).toBe(400);
  expect(await bad.json()).toEqual({ error: "reducedPushMode must be a boolean" });
  expect(config.reducedPushMode).toBe(false);
  expect(store.getSetting("reducedPushMode")).toBeNull();

  const capped = await patch(app, { prReviewCyclesCap: 99 });
  expect(capped.status).toBe(200);
  expect(await capped.json()).toEqual({ prReviewCyclesCap: PR_REVIEW_CYCLES_MAX });
  expect(config.prReviewCyclesCap).toBe(PR_REVIEW_CYCLES_MAX);
  expect(store.getSetting("prReviewCyclesCap")).toBe(String(PR_REVIEW_CYCLES_MAX));
});

test("PATCH /api/settings warmRepoDays clamps to 0..30 and persists (#2837)", async () => {
  const saved = config.warmRepoDays;
  try {
    const { app, store } = harness();
    const bad = await patch(app, { warmRepoDays: "3" });
    expect(bad.status).toBe(400);
    const high = await patch(app, { warmRepoDays: 99 });
    expect(await high.json()).toEqual({ warmRepoDays: 30 });
    expect(store.getSetting("warmRepoDays")).toBe("30");
    const off = await patch(app, { warmRepoDays: 0 });
    expect(await off.json()).toEqual({ warmRepoDays: 0 });
    expect(config.warmRepoDays).toBe(0);
  } finally {
    config.warmRepoDays = saved;
  }
});

test("PATCH /api/settings rejects malformed, non-object, empty, and multi-field bodies without writes", async () => {
  config.remoteControlAtStartup = false;
  config.reducedPushMode = false;
  const { app, store } = harness();
  for (const body of [
    "",
    "{",
    "null",
    "true",
    "42",
    '"reducedPushMode"',
    "[]",
    '[{"reducedPushMode":true}]',
    "{}",
    '{"reducedPushMode":true,"remoteControlAtStartup":true}',
    '{"reducedPushMode":true,"unknown":true}',
    JSON.stringify({ reducedPushMode: true, repoRoot: join(tmp, "child") }),
  ]) {
    const res = await app.fetch(
      new Request("http://x/api/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body,
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "exactly one setting is required" });
  }
  expect(config.remoteControlAtStartup).toBe(false);
  expect(config.reducedPushMode).toBe(false);
  expect(config.repoRoot).toBe(savedRoot);
  for (const key of ["remoteControlAtStartup", "reducedPushMode", "repoRoot", "unknown"]) {
    expect(store.getSetting(key)).toBeNull();
  }
});

test("PATCH /api/settings rejects unknown, read-only, and repoRoot fields", async () => {
  const { app, store } = harness();
  for (const field of ["unknown", "repoRoot", "firstRunPending", "constructor", "__proto__"]) {
    const res = await patch(app, { [field]: join(tmp, "child") });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "unknown setting" });
    expect(store.getSetting(field)).toBeNull();
  }
  expect(config.repoRoot).toBe(savedRoot);
});

test("PATCH /api/settings requires authentication before parsing or mutating settings", async () => {
  const savedToken = config.token;
  config.token = "settings-test-token";
  config.reducedPushMode = false;
  const { app, store } = harness();
  try {
    for (const body of [{ reducedPushMode: true }, {}]) {
      const res = await patch(app, body);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
    }
    expect(config.reducedPushMode).toBe(false);
    expect(store.getSetting("reducedPushMode")).toBeNull();
    const authenticated = await app.fetch(
      new Request("http://x/api/settings", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer settings-test-token",
        },
        body: JSON.stringify({ reducedPushMode: true }),
      }),
    );
    expect(authenticated.status).toBe(200);
    expect(await authenticated.json()).toEqual({ reducedPushMode: true });
    expect(store.getSetting("reducedPushMode")).toBe("1");
  } finally {
    config.token = savedToken;
  }
});

for (const method of ["PUT", "PATCH"]) {
  test(`${method} /api/settings rejects foreign origins without writes`, async () => {
    const savedToken = config.token;
    config.token = "settings-test-token";
    config.reducedPushMode = false;
    const { app, store } = harness();
    try {
      for (const [origin, error] of [
        [`http://localhost:${config.previewPortBase}`, "forbidden: origin not allowed"],
        ["https://untrusted.invalid", "forbidden: origin host not allowed"],
      ] as const) {
        const res = await app.fetch(
          new Request("http://localhost:7330/api/settings", {
            method,
            headers: {
              "content-type": "application/json",
              authorization: "Bearer settings-test-token",
              origin,
            },
            body: JSON.stringify({ reducedPushMode: true }),
          }),
        );
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error });
        expect(config.reducedPushMode).toBe(false);
        expect(store.getSetting("reducedPushMode")).toBeNull();
      }
    } finally {
      config.token = savedToken;
    }
  });

  test(`${method} /api/settings accepts the same origin and persists the setting`, async () => {
    const savedToken = config.token;
    config.token = "settings-test-token";
    config.reducedPushMode = false;
    const { app, store } = harness();
    try {
      const res = await app.fetch(
        new Request("http://localhost:7330/api/settings", {
          method,
          headers: {
            "content-type": "application/json",
            authorization: "Bearer settings-test-token",
            origin: "http://localhost:7330",
          },
          body: JSON.stringify({ reducedPushMode: true }),
        }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ reducedPushMode: true });
      expect(config.reducedPushMode).toBe(true);
      expect(store.getSetting("reducedPushMode")).toBe("1");
    } finally {
      config.token = savedToken;
    }
  });
}

test("PUT /api/settings retains legacy first-match dispatch for multiple settings", async () => {
  config.remoteControlAtStartup = false;
  config.reducedPushMode = false;
  const { app, store } = harness();
  const res = await put(app, { reducedPushMode: true, remoteControlAtStartup: true });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ remoteControlAtStartup: true });
  expect(store.getSetting("remoteControlAtStartup")).toBe("1");
  expect(config.reducedPushMode).toBe(false);
  expect(store.getSetting("reducedPushMode")).toBeNull();
});

test("GET /api/settings returns the current repo root and remote-control flag", async () => {
  config.repoRoot = tmp;
  config.remoteControlAtStartup = false;
  const { app } = harness();
  const res = await app.fetch(new Request("http://x/api/settings"));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.repoRoot).toBe(tmp);
  expect(typeof body.repoRootDisplay).toBe("string");
  expect(body.remoteControlAtStartup).toBe(false);
  // housekeeping flag + display-only retention thresholds
  expect(typeof body.sessionHousekeepingEnabled).toBe("boolean");
  expect(body.sessionRetentionDays).toBeGreaterThan(0);
  expect(body.sessionRetentionKeep).toBeGreaterThan(0);
  // PR + plan review caps, each with its display-only bounds
  expect(typeof body.prReviewCyclesCap).toBe("number");
  expect(body.prReviewCyclesMin).toBeGreaterThan(0);
  expect(body.prReviewCyclesMax).toBeGreaterThanOrEqual(body.prReviewCyclesMin);
  expect(typeof body.planReviewCyclesCap).toBe("number");
  expect(body.planReviewCyclesMin).toBeGreaterThan(0);
  expect(body.planReviewCyclesMax).toBeGreaterThanOrEqual(body.planReviewCyclesMin);
});

test("PUT /api/settings sets prReviewCyclesCap in range, persists, leaves repoRoot intact", async () => {
  config.repoRoot = tmp;
  config.prReviewCyclesCap = 3;
  const { app, store } = harness();
  const res = await put(app, { prReviewCyclesCap: 5 });
  expect(res.status).toBe(200);
  expect((await res.json()).prReviewCyclesCap).toBe(5);
  expect(config.prReviewCyclesCap).toBe(5); // live
  expect(store.getSetting("prReviewCyclesCap")).toBe("5"); // persisted as a string
  expect(config.repoRoot).toBe(tmp); // a cap patch must not touch the repo root
  const got = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(got.prReviewCyclesCap).toBe(5);
});

test("PUT /api/settings clamps an out-of-range prReviewCyclesCap into the valid bounds", async () => {
  const { app, store } = harness();
  const high = await put(app, { prReviewCyclesCap: 99 });
  expect(high.status).toBe(200);
  const hi = (await high.json()).prReviewCyclesCap;
  expect(hi).toBe(8); // snapped to its MAX, not rejected
  expect(store.getSetting("prReviewCyclesCap")).toBe(String(hi));
  const low = await put(app, { prReviewCyclesCap: 0 });
  expect(low.status).toBe(200);
  expect((await low.json()).prReviewCyclesCap).toBe(1); // snapped to its MIN
});

test("PUT /api/settings rounds a fractional prReviewCyclesCap to an integer", async () => {
  const { app } = harness();
  const res = await put(app, { prReviewCyclesCap: 4.7 });
  expect(res.status).toBe(200);
  expect((await res.json()).prReviewCyclesCap).toBe(5);
});

test("PUT /api/settings rejects a non-number prReviewCyclesCap", async () => {
  const { app } = harness();
  config.prReviewCyclesCap = 3;
  for (const bad of ["4", true, null, NaN]) {
    const res = await put(app, { prReviewCyclesCap: bad });
    expect(res.status).toBe(400);
  }
  expect(config.prReviewCyclesCap).toBe(3); // unchanged on failure
});

test("PUT /api/settings sets planReviewCyclesCap in range, persists, leaves repoRoot intact", async () => {
  config.repoRoot = tmp;
  config.planReviewCyclesCap = 5;
  const { app, store } = harness();
  const res = await put(app, { planReviewCyclesCap: 7 });
  expect(res.status).toBe(200);
  expect((await res.json()).planReviewCyclesCap).toBe(7);
  expect(config.planReviewCyclesCap).toBe(7); // live
  expect(store.getSetting("planReviewCyclesCap")).toBe("7"); // persisted as a string
  expect(config.repoRoot).toBe(tmp); // a cap patch must not touch the repo root
  const got = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(got.planReviewCyclesCap).toBe(7);
});

test("PUT /api/settings clamps an out-of-range planReviewCyclesCap into ITS bounds (1–12)", async () => {
  const { app, store } = harness();
  const high = await put(app, { planReviewCyclesCap: 99 });
  expect(high.status).toBe(200);
  expect((await high.json()).planReviewCyclesCap).toBe(12); // snapped to its MAX (12, not 8)
  expect(store.getSetting("planReviewCyclesCap")).toBe("12");
  const low = await put(app, { planReviewCyclesCap: 0 });
  expect(low.status).toBe(200);
  expect((await low.json()).planReviewCyclesCap).toBe(1); // snapped to its MIN
});

test("PUT /api/settings rounds a fractional planReviewCyclesCap to an integer", async () => {
  const { app } = harness();
  const res = await put(app, { planReviewCyclesCap: 8.4 });
  expect(res.status).toBe(200);
  expect((await res.json()).planReviewCyclesCap).toBe(8);
});

test("PUT /api/settings rejects a non-number planReviewCyclesCap", async () => {
  const { app } = harness();
  config.planReviewCyclesCap = 5;
  for (const bad of ["4", true, null, NaN]) {
    const res = await put(app, { planReviewCyclesCap: bad });
    expect(res.status).toBe(400);
  }
  expect(config.planReviewCyclesCap).toBe(5); // unchanged on failure
});

// Migration read-fallback: an install predating the cap split persisted only the legacy
// `reviewCyclesCap` key. The boot-override in src/index.ts seeds the PR cap from
// `getSetting("prReviewCyclesCap") ?? getSetting("reviewCyclesCap")`. That override is
// top-level module code that runs the whole server bootstrap on import, so rather than
// import it we assert the equivalent expression directly against a real store + clampCap.
test("legacy reviewCyclesCap seeds the PR cap when no prReviewCyclesCap key exists", () => {
  const store = new SessionStore(":memory:");
  store.setSetting("reviewCyclesCap", "6"); // legacy single-cap value, no new key
  const savedPr = store.getSetting("prReviewCyclesCap") ?? store.getSetting("reviewCyclesCap");
  expect(savedPr).toBe("6"); // fallback resolves to the legacy value
  expect(clampCap(Number(savedPr), PR_REVIEW_CYCLES_MIN, PR_REVIEW_CYCLES_MAX, 3)).toBe(6);
  // a fresh store with neither key → no persisted value → boot keeps the env/default seed
  const fresh = new SessionStore(":memory:");
  expect(fresh.getSetting("prReviewCyclesCap") ?? fresh.getSetting("reviewCyclesCap")).toBeNull();
});

test("PUT /api/settings toggles remoteControlAtStartup, persists, leaves repoRoot intact", async () => {
  config.repoRoot = tmp;
  config.remoteControlAtStartup = false;
  const { app, store } = harness();
  const res = await put(app, { remoteControlAtStartup: true });
  expect(res.status).toBe(200);
  expect((await res.json()).remoteControlAtStartup).toBe(true);
  expect(config.remoteControlAtStartup).toBe(true); // live
  expect(store.getSetting("remoteControlAtStartup")).toBe("1"); // persisted as "1"/"0"
  expect(config.repoRoot).toBe(tmp); // a RC patch must not touch the repo root
  // reflected by GET, and toggling back persists "0"
  const got = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(got.remoteControlAtStartup).toBe(true);
  await put(app, { remoteControlAtStartup: false });
  expect(store.getSetting("remoteControlAtStartup")).toBe("0");
});

test("PUT /api/settings rejects a non-boolean remoteControlAtStartup", async () => {
  const { app } = harness();
  const res = await put(app, { remoteControlAtStartup: "yes" });
  expect(res.status).toBe(400);
});

test('PUT /api/settings toggles reducedPushMode, persists ("1"/"0"), leaves repoRoot intact', async () => {
  config.repoRoot = tmp;
  config.reducedPushMode = false;
  const { app, store } = harness();
  const res = await put(app, { reducedPushMode: true });
  expect(res.status).toBe(200);
  expect((await res.json()).reducedPushMode).toBe(true);
  expect(config.reducedPushMode).toBe(true); // live
  expect(store.getSetting("reducedPushMode")).toBe("1"); // persisted as "1"/"0"
  expect(config.repoRoot).toBe(tmp); // a reducedPushMode patch must not touch the repo root
  // reflected by GET, and toggling back persists "0"
  const got = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(got.reducedPushMode).toBe(true);
  await put(app, { reducedPushMode: false });
  expect(store.getSetting("reducedPushMode")).toBe("0");
});

test("PUT /api/settings rejects a non-boolean reducedPushMode", async () => {
  const { app } = harness();
  const res = await put(app, { reducedPushMode: "yes" });
  expect(res.status).toBe(400);
});

test("PUT /api/settings toggles sessionHousekeepingEnabled, persists, leaves repoRoot intact", async () => {
  config.repoRoot = tmp;
  config.sessionHousekeepingEnabled = true;
  const { app, store } = harness();
  const res = await put(app, { sessionHousekeepingEnabled: false });
  expect(res.status).toBe(200);
  expect((await res.json()).sessionHousekeepingEnabled).toBe(false);
  expect(config.sessionHousekeepingEnabled).toBe(false); // live
  expect(store.getSetting("sessionHousekeepingEnabled")).toBe("0"); // persisted as "1"/"0"
  expect(config.repoRoot).toBe(tmp); // a housekeeping patch must not touch the repo root
  const got = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(got.sessionHousekeepingEnabled).toBe(false);
  await put(app, { sessionHousekeepingEnabled: true });
  expect(store.getSetting("sessionHousekeepingEnabled")).toBe("1");
});

test("PUT /api/settings toggles autoReviveEnabled, persists as 1/0, exposed on GET", async () => {
  config.repoRoot = tmp;
  const savedAr = config.autoReviveEnabled;
  config.autoReviveEnabled = false;
  try {
    const { app, store } = harness();
    const res = await put(app, { autoReviveEnabled: true });
    expect(res.status).toBe(200);
    expect((await res.json()).autoReviveEnabled).toBe(true);
    expect(config.autoReviveEnabled).toBe(true); // live
    expect(store.getSetting("autoReviveEnabled")).toBe("1"); // persisted
    const got = await (await app.fetch(new Request("http://x/api/settings"))).json();
    expect(got.autoReviveEnabled).toBe(true);
    await put(app, { autoReviveEnabled: false });
    expect(store.getSetting("autoReviveEnabled")).toBe("0");
  } finally {
    config.autoReviveEnabled = savedAr;
  }
});

test("PUT /api/settings rejects a non-boolean autoReviveEnabled", async () => {
  const savedAr = config.autoReviveEnabled;
  try {
    const { app } = harness();
    const res = await put(app, { autoReviveEnabled: "yes" });
    expect(res.status).toBe(400);
  } finally {
    config.autoReviveEnabled = savedAr;
  }
});

test("GET /api/stranded returns the current stranded ids (for client bootstrap)", async () => {
  const store = new SessionStore(":memory:");
  const deps = {
    store,
    events: new EventHub(),
    service: {} as unknown,
    usageLimits: { limits: () => ({}) },
    stranded: { ids: () => ["a", "b"] },
  } as unknown as AppDeps;
  const app = makeApp(deps);
  const res = await app.fetch(new Request("http://x/api/stranded"));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(["a", "b"]);
});

test("GET /api/stranded → [] when unwired", async () => {
  const store = new SessionStore(":memory:");
  const deps = {
    store,
    events: new EventHub(),
    service: {} as unknown,
    usageLimits: { limits: () => ({}) },
  } as unknown as AppDeps;
  const app = makeApp(deps);
  const res = await app.fetch(new Request("http://x/api/stranded"));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual([]);
});

test("POST /api/revive-stranded revives the current stranded set, returns counts", async () => {
  const revivedIds: string[] = [];
  const store = new SessionStore(":memory:");
  const deps = {
    store,
    events: new EventHub(),
    service: {
      reviveAll: async (ids: string[]) => {
        revivedIds.push(...ids);
        return { revived: ids.length, failed: 0 };
      },
    },
    usageLimits: { limits: () => ({}) },
    stranded: { ids: () => ["s1", "s2"] },
  } as unknown as AppDeps;
  const app = makeApp(deps);
  const res = await app.fetch(new Request("http://x/api/revive-stranded", { method: "POST" }));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ revived: 2, failed: 0 });
  expect(revivedIds).toEqual(["s1", "s2"]);
});

test("PUT /api/settings rejects a non-boolean sessionHousekeepingEnabled", async () => {
  const { app } = harness();
  const before = config.sessionHousekeepingEnabled;
  const res = await put(app, { sessionHousekeepingEnabled: "yes" });
  expect(res.status).toBe(400);
  expect(config.sessionHousekeepingEnabled).toBe(before); // unchanged on failure
});

test("PUT /api/settings updates config, persists, and is reflected by GET", async () => {
  const { app, store } = harness();
  const child = join(tmp, "child");
  const res = await put(app, { repoRoot: child });
  expect(res.status).toBe(200);
  expect((await res.json()).repoRoot).toBe(child);
  // runtime config updated
  expect(config.repoRoot).toBe(child);
  // persisted
  expect(store.getSetting("repoRoot")).toBe(child);
  // reflected by a subsequent GET
  const got = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(got.repoRoot).toBe(child);
});

test("PUT /api/settings with a dir inside the ceiling → 200", async () => {
  const { app } = harness();
  const res = await put(app, { repoRoot: join(tmp, "child") });
  expect(res.status).toBe(200);
});

test("PUT /api/settings with a dir OUTSIDE the ceiling → 400", async () => {
  const { app } = harness();
  const before = config.repoRoot;
  for (const outside of ["/etc", "/tmp", "/"]) {
    const res = await put(app, { repoRoot: outside });
    expect(res.status).toBe(400);
  }
  expect(config.repoRoot).toBe(before); // unchanged on failure
});

test("PUT /api/settings rejects a non-existent directory", async () => {
  const { app } = harness();
  const before = config.repoRoot;
  const res = await put(app, { repoRoot: join(tmp, "does-not-exist") });
  expect(res.status).toBe(400);
  expect(config.repoRoot).toBe(before); // unchanged on failure
});

test("GET /api/fs/dirs lists sub-directories within the ceiling", async () => {
  const { app } = harness();
  const res = await app.fetch(new Request(`http://x/api/fs/dirs?path=${encodeURIComponent(tmp)}`));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.path).toBe(tmp);
  expect(body.entries.map((e: { name: string }) => e.name)).toEqual(["child"]);
  expect(body.parent).toBeNull(); // at the ceiling → no parent
});

test("GET /api/fs/dirs?path=/ stays clamped to the ceiling (never escapes to '/')", async () => {
  const { app } = harness();
  const res = await app.fetch(new Request("http://x/api/fs/dirs?path=/"));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.path).toBe(tmp);
  expect(body.parent).toBeNull();
});

test("GET /api/settings includes defaultModel (raw, unresolved)", async () => {
  config.defaultModel = "opus";
  const { app } = harness();
  const res = await app.fetch(new Request("http://x/api/settings"));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.defaultModel).toBe("opus");
});

test("GET /api/settings includes the provider-specific Codex default model", async () => {
  config.defaultCodexModel = "gpt-5.4";
  const { app } = harness();
  const body = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(body.defaultCodexModel).toBe("gpt-5.4");
});

test("GET /api/settings includes defaultAgentProvider", async () => {
  config.defaultAgentProvider = "codex";
  const { app } = harness();
  const res = await app.fetch(new Request("http://x/api/settings"));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.defaultAgentProvider).toBe("codex");
});

test("PUT /api/settings sets defaultModel, persists, leaves repoRoot intact", async () => {
  config.repoRoot = tmp;
  config.defaultModel = "auto";
  const { app, store } = harness();
  const res = await put(app, { defaultModel: "fable" });
  expect(res.status).toBe(200);
  expect((await res.json()).defaultModel).toBe("fable");
  expect(config.defaultModel).toBe("fable"); // live
  expect(store.getSetting("defaultModel")).toBe("fable"); // persisted
  expect(config.repoRoot).toBe(tmp); // a defaultModel patch must not touch the repo root
  const got = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(got.defaultModel).toBe("fable");
});

test("PUT /api/settings accepts defaultModel 'auto' and 'default'", async () => {
  const { app } = harness();
  const r1 = await put(app, { defaultModel: "auto" });
  expect(r1.status).toBe(200);
  expect((await r1.json()).defaultModel).toBe("auto");
  const r2 = await put(app, { defaultModel: "default" });
  expect(r2.status).toBe(200);
  expect((await r2.json()).defaultModel).toBe("default");
});

test("GET /api/settings exposes the account's Mythos availability", async () => {
  for (const mythosAvailable of [true, false]) {
    const { app } = harness({ mythosAvailable });
    const body = await (await app.fetch(new Request("http://x/api/settings"))).json();
    expect(body.mythosAvailable).toBe(mythosAvailable);
  }
});

test.each([
  ["defaultModel", () => config.defaultModel],
  ["usageDowngradeModel", () => config.usageDowngradeModel],
  ["criticModel", () => config.criticModel],
] as const)(
  "PUT /api/settings %s=Mythos: 422 model_unavailable without access, saved with it",
  async (key, read) => {
    const before = read();
    const refused = await put(harness({ mythosAvailable: false }).app, {
      [key]: "claude-mythos-5-1",
    });
    expect(refused.status).toBe(422);
    expect((await refused.json()).code).toBe("model_unavailable");
    expect(read()).toBe(before); // unchanged on refusal

    const saved = await put(harness({ mythosAvailable: true }).app, { [key]: "claude-mythos-5-1" });
    expect(saved.status).toBe(200);
    expect(read()).toBe("claude-mythos-5-1");
  },
);

test("PUT /api/settings checks the exact Mythos id: 5.2 refused when the account only has 5.1", async () => {
  const before = config.defaultModel;
  const only51 = (model?: string) => model === undefined || model === "claude-mythos-5-1";
  const { app } = harness({ mythosAvailable: only51 });
  const body = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(body.mythosAvailable).toBe(true);
  const refused = await put(app, { defaultModel: "claude-mythos-5-2" });
  expect(refused.status).toBe(422);
  expect((await refused.json()).code).toBe("model_unavailable");
  expect(config.defaultModel).toBe(before);
});

test("PUT /api/settings rejects an unknown defaultModel value", async () => {
  const { app } = harness();
  config.defaultModel = "auto";
  const res = await put(app, { defaultModel: "gpt9" });
  expect(res.status).toBe(400);
  expect(config.defaultModel).toBe("auto"); // unchanged on failure
});

test.each([
  "gpt-5.4",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "gpt-6.3-astra",
  "codex-latest-sol",
  "codex-latest-astra",
  "codex-latest-terra",
  "codex-latest-luna",
])("PUT /api/settings persists Codex default %s", async (model) => {
  const { app, store } = harness();
  config.defaultCodexModel = "gpt-5.5";
  const res = await put(app, { defaultCodexModel: model });
  expect(res.status).toBe(200);
  expect((await res.json()).defaultCodexModel).toBe(model);
  expect(config.defaultCodexModel).toBe(model);
  expect(store.getSetting("defaultCodexModel")).toBe(model);
  const got = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(got.defaultCodexModel).toBe(model);
});

test("PUT /api/settings accepts provider default and rejects invalid Codex models", async () => {
  const { app } = harness();
  config.defaultCodexModel = "gpt-5.5";
  const accepted = await put(app, { defaultCodexModel: "default" });
  expect(accepted.status).toBe(200);
  expect(config.defaultCodexModel).toBe("default");
  const rejected = await put(app, { defaultCodexModel: "opus" });
  expect(rejected.status).toBe(400);
  expect(config.defaultCodexModel).toBe("default");
});

test("GET and PUT resolve a ChatGPT-incompatible Codex model to provider default", async () => {
  const { app, store } = harness({ codexAuthMode: "chatgpt" });
  config.defaultCodexModel = "gpt-5.3-codex";
  const got = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(got.defaultCodexModel).toBe("default");

  const res = await put(app, { defaultCodexModel: "gpt-5.3-codex" });
  expect(res.status).toBe(200);
  expect((await res.json()).defaultCodexModel).toBe("default");
  expect(config.defaultCodexModel).toBe("default");
  expect(store.getSetting("defaultCodexModel")).toBe("default");
});

// ── per-engine default effort ──
test("GET /api/settings includes each engine's raw default effort", async () => {
  config.defaultClaudeEffort = "inherit";
  config.defaultCodexEffort = "xhigh";
  const { app } = harness();
  const body = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(body.defaultClaudeEffort).toBe("inherit");
  expect(body.defaultCodexEffort).toBe("xhigh");
});

test.each([
  ["defaultClaudeEffort", "high"],
  ["defaultClaudeEffort", "default"],
  ["defaultCodexEffort", "ultra"],
  ["defaultCodexEffort", "inherit"],
] as const)("PUT /api/settings persists %s = %s", async (key, value) => {
  const { app, store } = harness();
  config[key] = key === "defaultCodexEffort" && value === "inherit" ? "low" : "inherit";
  const res = await put(app, { [key]: value });
  expect(res.status).toBe(200);
  expect((await res.json())[key]).toBe(value);
  expect(config[key]).toBe(value);
  expect(store.getSetting(key)).toBe(value);
});

test("PUT /api/settings rejects a tier the engine lacks and junk", async () => {
  const { app, store } = harness();
  config.defaultClaudeEffort = "inherit";
  config.defaultCodexEffort = "inherit";
  for (const [key, value] of [
    ["defaultClaudeEffort", "ultra"],
    ["defaultClaudeEffort", "auto"],
    ["defaultCodexEffort", "minimal"],
    ["defaultCodexEffort", 3],
  ] as const) {
    const res = await put(app, { [key]: value });
    expect(res.status).toBe(400);
    expect(config[key]).toBe("inherit");
    expect(store.getSetting(key)).toBeNull();
  }
});

// ── plan-gated execution effort (#3434) ──
test("GET/PUT /api/settings defaultExecutionEffort round-trips and rejects junk", async () => {
  const saved = config.defaultExecutionEffort;
  try {
    config.defaultExecutionEffort = "default";
    const { app, store } = harness();
    const got = await (await app.fetch(new Request("http://x/api/settings"))).json();
    expect(got.defaultExecutionEffort).toBe("default");
    const ok = await put(app, { defaultExecutionEffort: "medium" });
    expect(ok.status).toBe(200);
    expect((await ok.json()).defaultExecutionEffort).toBe("medium");
    expect(config.defaultExecutionEffort).toBe("medium");
    expect(store.getSetting("defaultExecutionEffort")).toBe("medium");
    for (const bad of ["inherit", "auto", 3]) {
      expect((await put(app, { defaultExecutionEffort: bad })).status).toBe(400);
    }
    expect(config.defaultExecutionEffort).toBe("medium");
  } finally {
    config.defaultExecutionEffort = saved;
  }
});

// ── per-role environment settings (cli + model + effort) ──
test("GET /api/settings includes every per-role cli + model + effort setting (raw, unresolved)", async () => {
  config.criticCli = "codex";
  config.criticModel = "gpt-5.5";
  config.criticEffort = "high";
  config.plannerCli = "inherit";
  config.plannerModel = "default";
  config.plannerEffort = "default";
  config.recapCli = "claude";
  config.recapModel = "sonnet";
  config.recapEffort = "low";
  const { app } = harness();
  const body = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(body.criticCli).toBe("codex");
  expect(body.criticModel).toBe("gpt-5.5");
  expect(body.criticEffort).toBe("high");
  expect(body.plannerCli).toBe("inherit");
  expect(body.plannerModel).toBe("default");
  expect(body.plannerEffort).toBe("default");
  expect(body.recapCli).toBe("claude");
  expect(body.recapModel).toBe("sonnet");
  expect(body.recapEffort).toBe("low");
});

for (const role of ROLE_BASES) {
  const cliKey = `${role}Cli`;
  const modelKey = `${role}Model`;

  test(`PUT /api/settings sets ${cliKey} (codex), persists, leaves repoRoot intact`, async () => {
    config.repoRoot = tmp;
    const { app, store } = harness();
    const res = await put(app, { [cliKey]: "codex" });
    expect(res.status).toBe(200);
    expect((await res.json())[cliKey]).toBe("codex");
    expect((config as Record<string, unknown>)[cliKey]).toBe("codex"); // live
    expect(store.getSetting(cliKey)).toBe("codex"); // persisted
    expect(config.repoRoot).toBe(tmp); // a role patch must not touch the repo root
  });

  test(`PUT /api/settings accepts 'inherit' for ${cliKey}`, async () => {
    const { app } = harness();
    const res = await put(app, { [cliKey]: "inherit" });
    expect(res.status).toBe(200);
    expect((await res.json())[cliKey]).toBe("inherit");
  });

  test(`PUT /api/settings rejects an unknown ${cliKey} value`, async () => {
    const { app } = harness();
    (config as Record<string, unknown>)[cliKey] = "inherit";
    const res = await put(app, { [cliKey]: "gpt9" });
    expect(res.status).toBe(400);
    expect((config as Record<string, unknown>)[cliKey]).toBe("inherit"); // unchanged on failure
  });

  test(`PUT /api/settings sets ${modelKey} (alias + 'default'), persists`, async () => {
    const { app, store } = harness();
    const r1 = await put(app, { [modelKey]: "opus" });
    expect(r1.status).toBe(200);
    expect((await r1.json())[modelKey]).toBe("opus");
    expect(store.getSetting(modelKey)).toBe("opus"); // persisted
    const r2 = await put(app, { [modelKey]: "default" });
    expect(r2.status).toBe(200);
    expect((await r2.json())[modelKey]).toBe("default");
  });

  test(`PUT /api/settings rejects unknown / 'inherit' for ${modelKey}`, async () => {
    const { app } = harness();
    (config as Record<string, unknown>)[modelKey] = "default";
    expect((await put(app, { [modelKey]: "gpt9" })).status).toBe(400);
    // "inherit" is a cli value, not a model token → rejected on the model key.
    expect((await put(app, { [modelKey]: "inherit" })).status).toBe(400);
    expect((config as Record<string, unknown>)[modelKey]).toBe("default"); // unchanged on failure
  });

  const effortKey = `${role}Effort`;

  test(`PUT /api/settings accepts every effort tier + 'default' for ${effortKey}, persists`, async () => {
    const { app, store } = harness();
    for (const tier of [...EFFORTS, "default"]) {
      const res = await put(app, { [effortKey]: tier });
      expect(res.status).toBe(200);
      expect((await res.json())[effortKey]).toBe(tier);
      expect((config as Record<string, unknown>)[effortKey]).toBe(tier); // live
      expect(store.getSetting(effortKey)).toBe(tier); // persisted
    }
  });

  test(`PUT /api/settings rejects an unknown ${effortKey} value`, async () => {
    const { app } = harness();
    (config as Record<string, unknown>)[effortKey] = "default";
    const res = await put(app, { [effortKey]: "bogus" });
    expect(res.status).toBe(400);
    expect((config as Record<string, unknown>)[effortKey]).toBe("default"); // unchanged on failure
  });
}

test("PUT /api/settings rejects a non-string defaultModel", async () => {
  const { app } = harness();
  config.defaultModel = "auto";
  const res = await put(app, { defaultModel: 42 });
  expect(res.status).toBe(400);
  expect(config.defaultModel).toBe("auto"); // unchanged on failure
});

// ── usage-aware model downgrade (enabled / pct / model) ──
test("GET /api/settings includes the usage downgrade settings", async () => {
  config.usageDowngradeEnabled = true;
  config.usageDowngradePct = 75;
  config.usageDowngradeModel = "sonnet";
  const { app } = harness();
  const body = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(body.usageDowngradeEnabled).toBe(true);
  expect(body.usageDowngradePct).toBe(75);
  expect(body.usageDowngradeModel).toBe("sonnet");
});

test("PUT /api/settings toggles usageDowngradeEnabled and persists", async () => {
  config.usageDowngradeEnabled = false;
  const { app, store } = harness();
  const res = await put(app, { usageDowngradeEnabled: true });
  expect(res.status).toBe(200);
  expect((await res.json()).usageDowngradeEnabled).toBe(true);
  expect(config.usageDowngradeEnabled).toBe(true); // live
  expect(store.getSetting("usageDowngradeEnabled")).toBe("1"); // persisted
});

test("PUT /api/settings clamps usageDowngradePct to 0–100 and persists", async () => {
  const { app, store } = harness();
  const res = await put(app, { usageDowngradePct: 150 });
  expect(res.status).toBe(200);
  expect((await res.json()).usageDowngradePct).toBe(100);
  expect(config.usageDowngradePct).toBe(100);
  expect(store.getSetting("usageDowngradePct")).toBe("100");
});

test("PUT /api/settings sets usageDowngradeModel (accepts auto/default/alias), persists", async () => {
  const { app, store } = harness();
  const r1 = await put(app, { usageDowngradeModel: "haiku" });
  expect(r1.status).toBe(200);
  expect((await r1.json()).usageDowngradeModel).toBe("haiku");
  expect(store.getSetting("usageDowngradeModel")).toBe("haiku");
  const r2 = await put(app, { usageDowngradeModel: "auto" });
  expect(r2.status).toBe(200);
  expect((await r2.json()).usageDowngradeModel).toBe("auto");
});

test("PUT /api/settings rejects an unknown usageDowngradeModel (and 'inherit')", async () => {
  const { app } = harness();
  config.usageDowngradeModel = "haiku";
  expect((await put(app, { usageDowngradeModel: "gpt9" })).status).toBe(400);
  // "inherit" is invalid here — a downgrade target has nothing to inherit from.
  expect((await put(app, { usageDowngradeModel: "inherit" })).status).toBe(400);
  expect(config.usageDowngradeModel).toBe("haiku"); // unchanged on failure
});

test("PUT /api/settings sets defaultAgentProvider, persists, leaves repoRoot intact", async () => {
  config.repoRoot = tmp;
  config.defaultAgentProvider = "claude";
  const { app, store } = harness();
  const res = await put(app, { defaultAgentProvider: "codex" });
  expect(res.status).toBe(200);
  expect((await res.json()).defaultAgentProvider).toBe("codex");
  expect(String(config.defaultAgentProvider)).toBe("codex");
  expect(store.getSetting("defaultAgentProvider")).toBe("codex");
  expect(config.repoRoot).toBe(tmp);
  const got = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(got.defaultAgentProvider).toBe("codex");
});

test("PUT /api/settings rejects an unknown defaultAgentProvider value", async () => {
  const { app } = harness();
  config.defaultAgentProvider = "claude";
  const res = await put(app, { defaultAgentProvider: "other" });
  expect(res.status).toBe(400);
  expect(config.defaultAgentProvider).toBe("claude");
});

test("GET /api/settings includes extraCreditsDrainCeiling", async () => {
  config.extraCreditsDrainCeiling = 25;
  const { app } = harness();
  const res = await app.fetch(new Request("http://x/api/settings"));
  const body = await res.json();
  expect(body.extraCreditsDrainCeiling).toBe(25);
});

test("PUT /api/settings sets extraCreditsDrainCeiling, persists, leaves repoRoot intact", async () => {
  config.repoRoot = tmp;
  config.extraCreditsDrainCeiling = 0;
  const { app, store } = harness();
  const res = await put(app, { extraCreditsDrainCeiling: 50 });
  expect(res.status).toBe(200);
  expect((await res.json()).extraCreditsDrainCeiling).toBe(50);
  expect(config.extraCreditsDrainCeiling).toBe(50); // live
  expect(store.getSetting("extra_credits_drain_ceiling")).toBe("50"); // persisted
  expect(config.repoRoot).toBe(tmp); // patch must not touch the repo root
  const got = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(got.extraCreditsDrainCeiling).toBe(50);
});

test("PUT /api/settings accepts a fractional extraCreditsDrainCeiling (currency amount)", async () => {
  const { app, store } = harness();
  const res = await put(app, { extraCreditsDrainCeiling: 0.5 });
  expect(res.status).toBe(200);
  expect((await res.json()).extraCreditsDrainCeiling).toBe(0.5);
  expect(store.getSetting("extra_credits_drain_ceiling")).toBe("0.5");
});

test("PUT /api/settings rejects a negative extraCreditsDrainCeiling", async () => {
  const { app } = harness();
  config.extraCreditsDrainCeiling = 0;
  const res = await put(app, { extraCreditsDrainCeiling: -5 });
  expect(res.status).toBe(400);
  expect(config.extraCreditsDrainCeiling).toBe(0); // unchanged on failure
});

test("PUT /api/settings rejects a non-number extraCreditsDrainCeiling", async () => {
  const { app } = harness();
  config.extraCreditsDrainCeiling = 0;
  const res = await put(app, { extraCreditsDrainCeiling: "lots" });
  expect(res.status).toBe(400);
  expect(config.extraCreditsDrainCeiling).toBe(0); // unchanged on failure
});

// ── authMode ──────────────────────────────────────────────────────────────────

test("GET /api/settings includes authMode and hasApiKey, never key/path", async () => {
  config.authMode = "subscription";
  config.authApiKeyHelperPath = null;
  const { app } = harness();
  const res = await app.fetch(new Request("http://x/api/settings"));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.authMode).toBe("subscription");
  expect(body.hasApiKey).toBe(false);
  // must NOT expose the raw key or helper path
  expect("authApiKeyHelperPath" in body).toBe(false);
  expect("anthropicApiKey" in body).toBe(false);
});

test("GET /api/settings hasApiKey is true when helper path is set", async () => {
  config.authMode = "api-key";
  config.authApiKeyHelperPath = "/some/path/helper.sh";
  const { app } = harness();
  const res = await app.fetch(new Request("http://x/api/settings"));
  const body = await res.json();
  expect(body.authMode).toBe("api-key");
  expect(body.hasApiKey).toBe(true);
  expect("authApiKeyHelperPath" in body).toBe(false);
});

test("PUT /api/settings sets authMode to 'api-key', persists, returns shape", async () => {
  config.authMode = "subscription";
  config.authApiKeyHelperPath = null;
  const { app, store } = harness();
  const res = await put(app, { authMode: "api-key" });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.authMode).toBe("api-key");
  expect(typeof body.hasApiKey).toBe("boolean");
  expect(config.authMode as string).toBe("api-key"); // live
  expect(store.getSetting("authMode")).toBe("api-key"); // persisted
});

test("PUT /api/settings sets authMode to 'subscription', persists", async () => {
  config.authMode = "api-key";
  const { app, store } = harness();
  const res = await put(app, { authMode: "subscription" });
  expect(res.status).toBe(200);
  expect((await res.json()).authMode).toBe("subscription");
  expect(config.authMode as string).toBe("subscription");
  expect(store.getSetting("authMode")).toBe("subscription");
});

test("PUT /api/settings allows switching to api-key with no key configured", async () => {
  config.authMode = "subscription";
  config.authApiKeyHelperPath = null;
  const { app } = harness();
  const res = await put(app, { authMode: "api-key" });
  expect(res.status).toBe(200);
  // hasApiKey reflects no key is set yet
  expect((await res.json()).hasApiKey).toBe(false);
});

test("PUT /api/settings rejects an unknown authMode value → 400", async () => {
  config.authMode = "subscription";
  const { app } = harness();
  for (const bad of ["oauth", "api_key", "", 42, null, true]) {
    const res = await put(app, { authMode: bad });
    expect(res.status).toBe(400);
  }
  expect(config.authMode).toBe("subscription"); // unchanged on failure
});

// ── anthropicApiKey ───────────────────────────────────────────────────────────

test("PUT anthropicApiKey writes helper, sets config path, returns {hasApiKey:true} — no key/path in response", async () => {
  config.authApiKeyHelperPath = null;
  const { app, store } = harness();
  const res = await put(app, { anthropicApiKey: "sk-ant-api03-testkey" });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.hasApiKey).toBe(true);
  // NEVER expose raw key or path
  expect("authApiKeyHelperPath" in body).toBe(false);
  expect("anthropicApiKey" in body).toBe(false);
  // config updated
  expect(config.authApiKeyHelperPath).not.toBeNull();
  // persisted (we store the path; path must NOT contain the key text)
  const persisted = store.getSetting("authApiKeyHelperPath");
  expect(persisted).not.toBeNull();
  expect(persisted).not.toContain("sk-ant-api03-testkey");
  // helper file must exist
  expect(existsSync(config.authApiKeyHelperPath!)).toBe(true);
});

test("PUT anthropicApiKey trims whitespace from the key", async () => {
  config.authApiKeyHelperPath = null;
  const { app } = harness();
  const res = await put(app, { anthropicApiKey: "  sk-ant-api03-trimmed  " });
  expect(res.status).toBe(200);
  expect(config.authApiKeyHelperPath).not.toBeNull();
});

test("PUT anthropicApiKey with null clears helper, returns {hasApiKey:false}", async () => {
  // first set a key
  config.authApiKeyHelperPath = null;
  const { app, store } = harness();
  await put(app, { anthropicApiKey: "sk-ant-api03-somekey" });
  const pathAfterSet = config.authApiKeyHelperPath;
  expect(pathAfterSet).not.toBeNull();

  // now clear it
  const res = await put(app, { anthropicApiKey: null });
  expect(res.status).toBe(200);
  expect((await res.json()).hasApiKey).toBe(false);
  expect(config.authApiKeyHelperPath).toBeNull();
  expect(store.getSetting("authApiKeyHelperPath")).toBe(""); // marked cleared
  // file should be gone
  expect(existsSync(pathAfterSet!)).toBe(false);
});

test("PUT anthropicApiKey with empty string clears helper", async () => {
  config.authApiKeyHelperPath = null;
  const { app } = harness();
  await put(app, { anthropicApiKey: "sk-ant-api03-somekey" });
  const res = await put(app, { anthropicApiKey: "" });
  expect(res.status).toBe(200);
  expect((await res.json()).hasApiKey).toBe(false);
  expect(config.authApiKeyHelperPath).toBeNull();
});

test("PUT anthropicApiKey with non-string/non-null value → 400", async () => {
  const { app } = harness();
  for (const bad of [42, true, {}, []]) {
    const res = await put(app, { anthropicApiKey: bad });
    expect(res.status).toBe(400);
  }
});

// ── POST /api/settings/verify-key ──────────────────────────────────────────
// Builds an app wiring a stubbed deps.verifyKey (or omitting it).
function verifyHarness(verifyKey?: AppDeps["verifyKey"]): ReturnType<typeof makeApp> {
  const deps: AppDeps = {
    store: new SessionStore(":memory:"),
    events: new EventHub(),
    service: {} as any,
    usageLimits: { limits: () => ({}) } as any,
    verifyKey,
  };
  return makeApp(deps);
}

const postVerify = (app: ReturnType<typeof makeApp>) =>
  app.fetch(new Request("http://x/api/settings/verify-key", { method: "POST" }));

test("POST /api/settings/verify-key → 200 {ok:true} when the verify succeeds", async () => {
  const app = verifyHarness(async () => ({ ok: true }));
  const res = await postVerify(app);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
});

test("POST /api/settings/verify-key echoes reason+detail and leaks no key/path", async () => {
  const app = verifyHarness(async () => ({
    ok: false,
    reason: "not-authenticated",
    detail: "invalid x-api-key",
  }));
  const res = await postVerify(app);
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.ok).toBe(false);
  expect(body.reason).toBe("not-authenticated");
  expect(body.detail).toBe("invalid x-api-key");
  // Body must carry ONLY {ok,reason,detail} — never a key or its helper path.
  const allowed = new Set(["ok", "reason", "detail"]);
  expect(Object.keys(body).every((k) => allowed.has(k))).toBe(true);
});

test("POST /api/settings/verify-key → 503 when deps.verifyKey is absent", async () => {
  const app = verifyHarness(undefined);
  const res = await postVerify(app);
  expect(res.status).toBe(503);
});

test("GET /api/settings is unaffected by the verify-key route", async () => {
  config.repoRoot = tmp;
  const app = verifyHarness(async () => ({ ok: true }));
  const res = await app.fetch(new Request("http://x/api/settings"));
  expect(res.status).toBe(200);
  expect((await res.json()).repoRoot).toBe(tmp);
});

// ── tuiFullscreen ─────────────────────────────────────────────────────────────

test("GET /api/settings includes tuiFullscreen (default false)", async () => {
  config.tuiFullscreen = false;
  const { app } = harness();
  const res = await app.fetch(new Request("http://x/api/settings"));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.tuiFullscreen).toBe(false);
});

test('PUT /api/settings toggles tuiFullscreen, persists ("1"/"0"), leaves repoRoot intact', async () => {
  config.repoRoot = tmp;
  config.tuiFullscreen = false;
  const { app, store } = harness();
  const res = await put(app, { tuiFullscreen: true });
  expect(res.status).toBe(200);
  expect((await res.json()).tuiFullscreen).toBe(true);
  expect(config.tuiFullscreen).toBe(true); // live
  expect(store.getSetting("tuiFullscreen")).toBe("1"); // persisted as "1"/"0"
  expect(config.repoRoot).toBe(tmp); // a tuiFullscreen patch must not touch the repo root
  // reflected by GET, and toggling back persists "0"
  const got = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(got.tuiFullscreen).toBe(true);
  await put(app, { tuiFullscreen: false });
  expect(store.getSetting("tuiFullscreen")).toBe("0");
});

test("PUT /api/settings rejects a non-boolean tuiFullscreen", async () => {
  const { app } = harness();
  const res = await put(app, { tuiFullscreen: "yes" });
  expect(res.status).toBe(400);
});

// ── tuiDisableMouse ───────────────────────────────────────────────────────────

test("GET /api/settings includes tuiDisableMouse (default false)", async () => {
  config.tuiDisableMouse = false;
  const { app } = harness();
  const res = await app.fetch(new Request("http://x/api/settings"));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.tuiDisableMouse).toBe(false);
});

test('PUT /api/settings toggles tuiDisableMouse, persists ("1"/"0"), leaves repoRoot intact', async () => {
  config.repoRoot = tmp;
  config.tuiDisableMouse = false;
  const { app, store } = harness();
  const res = await put(app, { tuiDisableMouse: true });
  expect(res.status).toBe(200);
  expect((await res.json()).tuiDisableMouse).toBe(true);
  expect(config.tuiDisableMouse).toBe(true); // live
  expect(store.getSetting("tuiDisableMouse")).toBe("1"); // persisted as "1"/"0"
  expect(config.repoRoot).toBe(tmp); // a tuiDisableMouse patch must not touch the repo root
  // reflected by GET, and toggling back persists "0"
  const got = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(got.tuiDisableMouse).toBe(true);
  await put(app, { tuiDisableMouse: false });
  expect(store.getSetting("tuiDisableMouse")).toBe("0");
});

test("PUT /api/settings rejects a non-boolean tuiDisableMouse", async () => {
  const { app } = harness();
  const res = await put(app, { tuiDisableMouse: "yes" });
  expect(res.status).toBe(400);
});

// ── operatorLanguage ─────────────────────────────────────────────────────────

test("GET /api/settings includes operatorLanguage", async () => {
  config.operatorLanguage = "en";
  const { app } = harness();
  const res = await app.fetch(new Request("http://x/api/settings"));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.operatorLanguage).toBe("en");
});

test("PUT /api/settings sets operatorLanguage to 'de', persists, live-updates, reflected by GET", async () => {
  config.operatorLanguage = "en";
  const { app, store } = harness();
  const res = await put(app, { operatorLanguage: "de" });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.operatorLanguage).toBe("de");
  expect(config.operatorLanguage as string).toBe("de"); // live
  expect(store.getSetting("operatorLanguage")).toBe("de"); // persisted
  const got = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(got.operatorLanguage).toBe("de"); // reflected by a subsequent GET
});

test("PUT /api/settings rejects an unrecognised operatorLanguage value → 400", async () => {
  config.operatorLanguage = "en";
  const { app } = harness();
  for (const bad of ["fr", "", 42, null, true]) {
    const res = await put(app, { operatorLanguage: bad });
    expect(res.status).toBe(400);
  }
  expect(config.operatorLanguage).toBe("en"); // unchanged on failure
});

test("a persisted operatorLanguage row overrides the env seed at boot hydration", () => {
  // Mirrors the hydration snippet in src/index.ts: a UI-set row wins over whatever
  // the env seed produced.
  const store = new SessionStore(":memory:");
  store.setSetting("operatorLanguage", "de");
  config.operatorLanguage = "en"; // simulate the env-seeded default having booted first
  const savedOl = store.getSetting("operatorLanguage");
  expect(savedOl).not.toBeNull();
  if (savedOl !== null) {
    const v = normalizeOperatorLanguage(savedOl);
    if (v !== null) config.operatorLanguage = v;
  }
  expect(config.operatorLanguage).toBe("de"); // the persisted row won
});

test("OPERATOR_LANGUAGES is set-equal to the UI's Paraglide locales", () => {
  const settingsPath = join(import.meta.dir, "..", "ui", "project.inlang", "settings.json");
  const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as { locales: string[] };
  const locales = new Set(parsed.locales);
  const opLangs = new Set(OPERATOR_LANGUAGES as readonly string[]);
  expect(locales.size).toBe(opLangs.size);
  for (const l of locales) expect(opLangs.has(l)).toBe(true);
  for (const l of opLangs) expect(locales.has(l)).toBe(true);
});

// ── #1144: runaway-reaper knob clamping ──────────────────────────────────────

/** Exactly how config.ts reads these knobs: `Number(process.env.X ?? <default>)`. */
const asEnv = (raw: string | undefined, def: number) => Number(raw ?? def);

test("#1144: an empty SHEPHERD_REAP_RUNAWAY_MIN_AGE_S cannot disarm the age floor", () => {
  // `Number("")` is 0 — a SET-BUT-EMPTY env var slips past `??`, which only catches undefined. A 0
  // age floor would open the benign restore() race (restore SPAWNS the agent before store.unarchive
  // flips the row off `archived`), letting the sweep reap a freshly-respawned agent's own children.
  // The clamp, not a comment, is what prevents it.
  expect(asEnv("", 300)).toBe(0); // the trap itself
  expect(clampCap(asEnv("", 300), 60, 24 * 60 * 60, 300)).toBe(60); // …snapped to the floor
  expect(clampCap(asEnv(undefined, 300), 60, 24 * 60 * 60, 300)).toBe(300);
  expect(clampCap(asEnv("nonsense", 300), 60, 24 * 60 * 60, 300)).toBe(300); // NaN ⇒ fallback
  expect(clampCap(asEnv("99999999", 300), 60, 24 * 60 * 60, 300)).toBe(24 * 60 * 60);
});

test("#1144: the CPU fraction clamps WITHOUT rounding (clampCap would round 0.8 → 1)", () => {
  expect(clampFraction(asEnv("", 0.8), 0.05, 1, 0.8)).toBe(0.05); // empty ⇒ floor, not 0
  expect(clampFraction(asEnv(undefined, 0.8), 0.05, 1, 0.8)).toBe(0.8); // default survives intact
  expect(clampCap(asEnv(undefined, 0.8), 0.05, 1, 0.8)).toBe(1); // …which clampCap would ROUND away
  expect(clampFraction(asEnv("nonsense", 0.8), 0.05, 1, 0.8)).toBe(0.8);
  expect(clampFraction(asEnv("5", 0.8), 0.05, 1, 0.8)).toBe(1);
});

// ── judge settings (#2369) ────────────────────────────────────────────────────

test("GET /api/settings reports the judge flag, ceiling and key PRESENCE — never the key", async () => {
  const judgeSettings = new JudgeSettings(
    join(mkdtempSync(join(tmpdir(), "judge-")), "judge.json"),
    { key: "sk-secret-value", model: null, baseUrl: null, timeoutMs: null },
    { probe: async () => ({ ok: true, models: [] }), createJudge: () => ({}) as Judge },
  );
  judgeSettings.load();
  const { app } = harness({ judgeSettings });
  const body = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(body.judgeHasKey).toBe(true);
  expect(body.judgeEnabled).toBe(config.judgeEnabled);
  expect(body.judgeDailyUsd).toBe(config.judgeDailyUsd);
  // The credential must never reach a client. The UI needs only to distinguish "off" from
  // "cannot be turned on", which the boolean above gives it.
  expect(JSON.stringify(body)).not.toContain("sk-secret-value");

  const none = await (await harness().app.fetch(new Request("http://x/api/settings"))).json();
  expect(none.judgeHasKey).toBe(false);
});

test("PUT judgeEnabled arms/disarms and persists across a restart", async () => {
  const { app, store } = harness();
  const prev = config.judgeEnabled;
  try {
    expect(await (await put(app, { judgeEnabled: true })).json()).toEqual({ judgeEnabled: true });
    expect(config.judgeEnabled).toBe(true);
    // Persisted, so an operator who disarms it stays disarmed even with SHEPHERD_JUDGE=1 exported.
    expect(store.getSetting("judgeEnabled")).toBe("1");

    expect(await (await put(app, { judgeEnabled: false })).json()).toEqual({ judgeEnabled: false });
    expect(store.getSetting("judgeEnabled")).toBe("0");
  } finally {
    config.judgeEnabled = prev;
  }
});

test("PUT judgeEnabled rejects a non-boolean", async () => {
  const { app } = harness();
  const res = await put(app, { judgeEnabled: "yes" });
  expect(res.status).toBe(400);
});

test("PUT judgeDailyUsd clamps into range and persists", async () => {
  const { app, store } = harness();
  const prev = config.judgeDailyUsd;
  try {
    expect(await (await put(app, { judgeDailyUsd: 2.5 })).json()).toEqual({ judgeDailyUsd: 2.5 });
    expect(store.getSetting("judgeDailyUsd")).toBe("2.5");

    // 0 is a legitimate value — it disarms by spending nothing.
    expect(await (await put(app, { judgeDailyUsd: 0 })).json()).toEqual({ judgeDailyUsd: 0 });
    // Negative clamps up; absurd clamps down. A runaway guard must not be removable by a typo.
    expect(await (await put(app, { judgeDailyUsd: -5 })).json()).toEqual({ judgeDailyUsd: 0 });
    expect(await (await put(app, { judgeDailyUsd: 1e9 })).json()).toEqual({ judgeDailyUsd: 1000 });
  } finally {
    config.judgeDailyUsd = prev;
  }
});

test("PUT judgeDailyUsd rejects a non-number rather than storing NaN", async () => {
  const { app } = harness();
  // A NaN ceiling makes every comparison against it false, which reads as "the guard is off".
  expect((await put(app, { judgeDailyUsd: "1.00" })).status).toBe(400);
  expect((await put(app, { judgeDailyUsd: Number.NaN })).status).toBe(400);
});

test("GET settings exposes the blocked-pane backstop mode", async () => {
  const { app } = harness();
  const body = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(body.blockJudgeMode).toBe(config.blockJudgeMode);
});

test("PUT blockJudgeMode moves through the three modes and persists", async () => {
  const { app, store } = harness();
  const prev = config.blockJudgeMode;
  try {
    for (const mode of ["shadow", "armed", "off"] as const) {
      expect(await (await put(app, { blockJudgeMode: mode })).json()).toEqual({
        blockJudgeMode: mode,
      });
      expect(config.blockJudgeMode).toBe(mode);
      expect(store.getSetting("blockJudgeMode")).toBe(mode);
    }
  } finally {
    config.blockJudgeMode = prev;
  }
});

test("PUT blockJudgeMode rejects anything off-enum rather than coercing", async () => {
  const { app } = harness();
  const prev = config.blockJudgeMode;
  try {
    // `armed` is the only mode that can delay an operator-facing card; a typo must never land there
    // — and must not silently leave the old mode looking like it was changed either.
    for (const bad of ["ARMED", "on", true, 1, null, ""]) {
      expect((await put(app, { blockJudgeMode: bad })).status).toBe(400);
    }
    expect(config.blockJudgeMode).toBe(prev);
  } finally {
    config.blockJudgeMode = prev;
  }
});

test("PUT upNextReadiness accepts a boolean, persists, kicks an Up Next refresh; GET echoes", async () => {
  const store = new SessionStore(":memory:");
  let refreshes = 0;
  const app = makeApp({
    store,
    events: new EventHub(),
    service: {} as any,
    usageLimits: { limits: () => ({}) } as any,
    readCodexAuthMode: () => "unknown",
    upNext: {
      snapshot: () => null,
      refresh: async () => {
        refreshes++;
        return {} as any;
      },
      refreshIfStale: () => {},
      recomputeUntilCleared: async () => {},
      hiddenRepoPathsRaw: () => new Set(),
      refilter: () => {},
      syncPr: async () => true,
    },
  });
  const prev = config.upNextReadiness;
  try {
    for (const v of [true, false]) {
      expect(await (await put(app, { upNextReadiness: v })).json()).toEqual({ upNextReadiness: v });
      expect(config.upNextReadiness).toBe(v);
      expect(store.getSetting("upNextReadiness")).toBe(v ? "1" : "0");
      const body = await (await app.fetch(new Request("http://x/api/settings"))).json();
      expect(body.upNextReadiness).toBe(v);
    }
    expect(refreshes).toBe(2);
  } finally {
    config.upNextReadiness = prev;
  }
});

test("PATCH promptExperiments toggles one experiment, persists it, and GET lists every one", async () => {
  const { app, store } = harness();
  const get = async () =>
    (await (await app.fetch(new Request("http://x/api/settings"))).json()).promptExperiments;
  const boosters = { id: "boosters", enabled: false };
  const sp = { id: "superpowers-off-attended", enabled: false };
  expect(await get()).toEqual([{ id: "self-review", enabled: false }, boosters, sp]);
  for (const enabled of [true, false]) {
    const res = await put(app, { promptExperiments: { id: "self-review", enabled } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      promptExperiments: [{ id: "self-review", enabled }, boosters, sp],
    });
    expect(store.getSetting("promptExperiments")).toBe(
      JSON.stringify(enabled ? ["self-review"] : []),
    );
    expect(await get()).toEqual([{ id: "self-review", enabled }, boosters, sp]);
  }
});

test("PATCH promptExperiments rejects unknown ids and non-boolean flags", async () => {
  const { app, store } = harness();
  for (const bad of [
    null,
    true,
    { id: "nope", enabled: true },
    { id: "self-review", enabled: "true" },
    { id: "self-review" },
  ]) {
    expect((await put(app, { promptExperiments: bad })).status).toBe(400);
  }
  expect(store.getSetting("promptExperiments")).toBeNull();
});

test("PUT upNextReadiness rejects non-booleans", async () => {
  const { app, store } = harness();
  const prev = config.upNextReadiness;
  try {
    for (const bad of ["1", 1, "true", null]) {
      expect((await put(app, { upNextReadiness: bad })).status).toBe(400);
    }
    expect(config.upNextReadiness).toBe(prev);
    expect(store.getSetting("upNextReadiness")).toBeNull();
  } finally {
    config.upNextReadiness = prev;
  }
});

// ── assistantPermissions (Settings → Assistant) ─────────────────────────────

test("assistantPermissions: GET reports the set; a partial PUT/PATCH merges, persists, syncs, emits", async () => {
  const saved = config.assistantPermissions;
  try {
    config.assistantPermissions = { ...DEFAULT_ASSISTANT_PERMISSIONS };
    const store = new SessionStore(":memory:");
    const events = new EventHub();
    const frames: { event: string; data: any }[] = [];
    events.subscribe((event, data) => frames.push({ event, data }));
    let syncs = 0;
    const app = makeApp({
      store,
      events,
      service: { syncOperatorAssistantPermissions: () => syncs++ } as any,
      usageLimits: { limits: () => ({}) } as any,
    });
    const got = await (await app.fetch(new Request("http://x/api/settings"))).json();
    expect(got.assistantPermissions).toEqual(DEFAULT_ASSISTANT_PERMISSIONS);

    const res = await put(app, { assistantPermissions: { steer: "allow" } });
    expect(res.status).toBe(200);
    const merged: AssistantPermissions = { ...DEFAULT_ASSISTANT_PERMISSIONS, steer: "allow" };
    expect((await res.json()).assistantPermissions).toEqual(merged);
    expect(config.assistantPermissions).toEqual(merged); // live
    expect(JSON.parse(store.getSetting("assistantPermissions")!)).toEqual(merged); // persisted
    expect(syncs).toBe(1); // the running assistant's file is rewritten
    expect(frames.at(-1)).toEqual({
      event: "operator-assistant:update",
      data: {
        session: null,
        sessions: [],
        permissions: merged,
        assistantRuntime: config.assistantRuntime,
        switches: {},
      },
    });

    const res2 = await patch(app, { assistantPermissions: { shell: "all" } });
    expect(res2.status).toBe(200);
    expect(config.assistantPermissions).toEqual({ ...merged, shell: "all" });
  } finally {
    config.assistantPermissions = saved;
  }
});

test("assistantPermissions: an invalid patch is a 400 and changes nothing", async () => {
  const saved = config.assistantPermissions;
  try {
    config.assistantPermissions = { ...DEFAULT_ASSISTANT_PERMISSIONS };
    const { app, store } = harness();
    for (const bad of [{}, { files: "allow" }, { steer: "read" }, "allow", null]) {
      const res = await put(app, { assistantPermissions: bad });
      expect(res.status).toBe(400);
    }
    expect(config.assistantPermissions).toEqual(DEFAULT_ASSISTANT_PERMISSIONS);
    expect(store.getSetting("assistantPermissions")).toBeNull();
  } finally {
    config.assistantPermissions = saved;
  }
});

test("houseStack: default on GET, PATCH validates + persists, resolve route reports ok/errors", async () => {
  const store = new SessionStore(":memory:");
  let result: Awaited<ReturnType<HouseStackResolver["resolve"]>> = {
    ok: true,
    resolvedAt: "2026-10-15T00:00:00.000Z",
    npm: [{ name: "svelte", version: "5.40.1" }],
    crates: [],
    rustToolchain: null,
    swift: [],
    swiftToolchain: null,
    pypi: [],
    pythonToolchain: null,
  };
  const seen: HouseStack[] = [];
  const app = makeApp({
    store,
    events: new EventHub(),
    service: {} as any,
    usageLimits: { limits: () => ({}) } as any,
    readCodexAuthMode: () => "unknown",
    houseStackResolver: {
      resolve: async (s) => {
        seen.push(s);
        return result;
      },
    },
  });
  const got = await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect(got.houseStack).toEqual(DEFAULT_HOUSE_STACK);

  const bad = await patch(app, {
    houseStack: { npm: ["Not A Name"], crates: [], rustToolchain: true },
  });
  expect(bad.status).toBe(400);
  expect(store.getSetting("houseStack")).toBeNull();

  const value = {
    npm: ["svelte", " svelte "],
    crates: ["serde"],
    rustToolchain: false,
    swift: [" Apple/Swift-NIO "],
    swiftToolchain: false,
  };
  const ok = await patch(app, { houseStack: value });
  expect(ok.status).toBe(200);
  const normalized = {
    npm: ["svelte"],
    crates: ["serde"],
    rustToolchain: false,
    swift: ["apple/swift-nio"],
    swiftToolchain: false,
    pypi: ["pytest", "ruff", "ty", "vulture", "prek"],
    pythonToolchain: true,
  };
  expect(await ok.json()).toEqual({ houseStack: normalized });
  expect(JSON.parse(store.getSetting("houseStack")!)).toEqual(normalized);
  expect((await (await app.fetch(new Request("http://x/api/settings"))).json()).houseStack).toEqual(
    normalized,
  );

  const resolveRes = await app.fetch(new Request("http://x/api/house-stack/resolve"));
  expect(resolveRes.status).toBe(200);
  expect(await resolveRes.json()).toEqual(result);
  expect(seen).toEqual([normalized]);

  result = { ok: false, errors: [{ ecosystem: "npm", name: "svelte", reason: "timed out" }] };
  const failRes = await app.fetch(new Request("http://x/api/house-stack/resolve"));
  expect(failRes.status).toBe(502);
  expect(await failRes.json()).toEqual(result);
});

test("issueFilter: default on GET, partial PATCH merges + persists, emits, refilters Up Next", async () => {
  const store = new SessionStore(":memory:");
  const events = new EventHub();
  const frames: unknown[] = [];
  events.subscribe((event, data) => {
    if (event === "settings:issue-filter") frames.push(data);
  });
  let refilters = 0;
  let refreshes = 0;
  const app = makeApp({
    store,
    events,
    service: {} as any,
    usageLimits: { limits: () => ({}) } as any,
    readCodexAuthMode: () => "unknown",
    upNext: {
      snapshot: () => null,
      refresh: async () => {
        refreshes++;
        return {} as any;
      },
      refreshIfStale: () => {},
      recomputeUntilCleared: async () => {},
      hiddenRepoPathsRaw: () => new Set(),
      refilter: () => {
        refilters++;
      },
      syncPr: async () => true,
    },
  });
  const get = async () => await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect((await get()).issueFilter).toEqual(DEFAULT_ISSUE_FILTER);

  const first = await patch(app, {
    issueFilter: { forks: "hide", hiddenLabels: [" wip ", "WIP"] },
  });
  expect(first.status).toBe(200);
  const merged = { ...DEFAULT_ISSUE_FILTER, forks: "hide", hiddenLabels: ["wip"] };
  expect(await first.json()).toEqual({ issueFilter: merged });

  const second = await patch(app, { issueFilter: { scope: "all" } });
  const both = { ...merged, scope: "all" };
  expect(await second.json()).toEqual({ issueFilter: both });
  expect(JSON.parse(store.getSetting("issueFilter")!)).toEqual(both);
  expect((await get()).issueFilter).toEqual(both);
  expect(frames).toEqual([{ issueFilter: merged }, { issueFilter: both }]);
  expect(refilters).toBe(2);
  expect(refreshes).toBe(0); // no forge refetch

  for (const bad of [
    { scope: "everyone" },
    { forks: true },
    { hideActive: "no" },
    { hiddenLabels: [1] },
    { unknown: 1 },
    "all",
    null,
  ]) {
    expect((await patch(app, { issueFilter: bad })).status, JSON.stringify(bad)).toBe(400);
  }
  expect((await get()).issueFilter).toEqual(both);
  expect(frames).toHaveLength(2);
  expect(refilters).toBe(2);
});

test("issueFilter.repoOverrides: raw keys stored as realpath, unknown keys kept, bad values refused", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "issue-filter-overrides-")));
  try {
    const realRoot = join(base, "real");
    mkdirSync(join(realRoot, "app"), { recursive: true });
    const linkRoot = join(base, "link");
    symlinkSync(realRoot, linkRoot);
    config.repoRoot = linkRoot;
    const store = new SessionStore(":memory:");
    const app = makeApp({
      store,
      events: new EventHub(),
      service: {} as any,
      usageLimits: { limits: () => ({}) } as any,
      readCodexAuthMode: () => "unknown",
    });
    const res = await patch(app, {
      issueFilter: { repoOverrides: { [join(linkRoot, "app")]: "hide", "/gone/repo": "all" } },
    });
    expect(res.status).toBe(200);
    const want = { [join(realRoot, "app")]: "hide", "/gone/repo": "all" };
    expect((await res.json()).issueFilter.repoOverrides).toEqual(want);
    expect(JSON.parse(store.getSetting("issueFilter")!).repoOverrides).toEqual(want);
    // Another field's patch leaves the overrides as they are.
    const other = await patch(app, { issueFilter: { scope: "all" } });
    expect((await other.json()).issueFilter.repoOverrides).toEqual(want);
    const bad = await patch(app, { issueFilter: { repoOverrides: { "/r": "standard" } } });
    expect(bad.status).toBe(400);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("upnextQuickStarts: {} by default, per-CLI patch merges + persists, bad input 400s untouched", async () => {
  const store = new SessionStore(":memory:");
  const app = makeApp({
    store,
    events: new EventHub(),
    service: {} as any,
    usageLimits: { limits: () => ({}) } as any,
    readCodexAuthMode: () => "unknown",
  });
  const get = async () => await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect((await get()).upnextQuickStarts).toEqual({});

  const codex = { enabled: true, model: "gpt-6.1-sol", effort: "medium" };
  const first = await patch(app, { upnextQuickStarts: { codex } });
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({ upnextQuickStarts: { codex } });

  const claude = { enabled: false, model: null, effort: null };
  const second = await patch(app, { upnextQuickStarts: { claude: { enabled: false } } });
  expect(await second.json()).toEqual({ upnextQuickStarts: { claude, codex } });
  expect(JSON.parse(store.getSetting("upnextQuickStarts")!)).toEqual({ claude, codex });
  expect((await get()).upnextQuickStarts).toEqual({ claude, codex });

  const bad = await patch(app, {
    upnextQuickStarts: { claude: { enabled: true, effort: "ultra" } },
  });
  expect(bad.status).toBe(400);
  expect((await bad.json()).error).toContain("upnextQuickStarts.claude.effort");
  expect(
    (await patch(app, { upnextQuickStarts: { codex: { enabled: true, model: "opus" } } })).status,
  ).toBe(400);
  expect((await get()).upnextQuickStarts).toEqual({ claude, codex });
});

test("HUD runtime settings persist independently, merge provider fields and reject invalid models", async () => {
  const saved = config.assistantRuntime;
  try {
    const { app, store } = harness();
    const coding = { model: config.defaultModel, provider: config.defaultAgentProvider };
    const response = await put(app, {
      assistantRuntime: { preferredProvider: "codex", codex: { model: "gpt-6-astra" } },
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.assistantRuntime.preferredProvider).toBe("codex");
    expect(body.assistantRuntime.codex.model).toBe("gpt-6-astra");
    expect(body.assistantRuntime.claude).toEqual(saved.claude);
    expect(JSON.parse(store.getSetting("assistantRuntime")!)).toEqual(body.assistantRuntime);
    expect({ model: config.defaultModel, provider: config.defaultAgentProvider }).toEqual(coding);
    const rejected = await put(app, { assistantRuntime: { claude: { model: "gpt-6-astra" } } });
    expect(rejected.status).toBe(400);
    expect(config.assistantRuntime).toEqual(body.assistantRuntime);
  } finally {
    config.assistantRuntime = saved;
  }
});

test("resource settings persist partial edits and reject invalid values without changing saved state", async () => {
  const { app, store } = harness();
  const oldList = config.heavyListPath;
  const oldShims = config.slotShimDir;
  config.heavyListPath = join(tmp, "heavy-list", "list.json");
  config.slotShimDir = join(tmp, "shims");
  try {
    const changed = await put(app, { heavySlot: { enabled: false, slots: 3, waitMinutes: 4 } });
    expect(changed.status).toBe(200);
    expect((await changed.json()).heavySlot).toMatchObject({
      enabled: false,
      slots: 3,
      waitMinutes: 4,
    });
    expect((await put(app, { heavySlot: { brake: { psiFullMax: 15 } } })).status).toBe(200);
    expect(JSON.parse(store.getSetting("heavySlot")!)).toMatchObject({
      enabled: false,
      slots: 3,
      waitMinutes: 4,
      brake: { psiFullMax: 15 },
    });
    for (const invalid of [
      { slots: 0 },
      { waitMinutes: -1 },
      { brake: { psiFullMax: 101 } },
      { heavyList: { custom: [{ command: "../escape" }] } },
    ]) {
      expect((await put(app, { heavySlot: invalid })).status).toBe(400);
    }
    const got = await (await app.fetch(new Request("http://x/api/settings"))).json();
    expect(got.heavySlot).toMatchObject({
      enabled: false,
      slots: 3,
      waitMinutes: 4,
      brake: { psiFullMax: 15 },
    });
  } finally {
    config.heavyListPath = oldList;
    config.slotShimDir = oldShims;
  }
});

test("resource settings report a list-file failure without persisting a change", async () => {
  const { app, store } = harness();
  const old = config.heavyListPath;
  writeFileSync(join(tmp, "not-a-directory"), "x");
  config.heavyListPath = join(tmp, "not-a-directory", "list.json");
  try {
    const result = await put(app, { heavySlot: { slots: 3 } });
    expect(result.status).toBe(500);
    expect(store.getSetting("heavySlot")).toBeNull();
  } finally {
    config.heavyListPath = old;
  }
});

test("Codex speed default persists and an ineligible Fast choice is rejected", async () => {
  const previous = config.defaultCodexSpeed;
  const store = new SessionStore(":memory:");
  let tierAdvertised = false;
  const app = makeApp({
    store,
    events: new EventHub(),
    service: {
      codexFastAvailability: async () =>
        tierAdvertised ? { tier: "priority" } : { reason: "model" },
    } as unknown as AppDeps["service"],
    usageLimits: { limits: () => ({}) } as unknown as AppDeps["usageLimits"],
  });
  try {
    config.defaultCodexSpeed = "codex";
    expect((await put(app, { defaultCodexSpeed: "standard" })).status).toBe(400);
    expect((await put(app, { defaultCodexSpeed: "fast" })).status).toBe(409);
    expect(store.getSetting("defaultCodexSpeed")).toBeNull();
    tierAdvertised = true;
    expect((await put(app, { defaultCodexSpeed: "fast" })).status).toBe(200);
    expect(store.getSetting("defaultCodexSpeed")).toBe("fast");
  } finally {
    config.defaultCodexSpeed = previous;
  }
});

test("postgres (#4232): defaults, patch merges + persists + re-applies, bad input 400s untouched", async () => {
  const store = new SessionStore(":memory:");
  let applied = 0;
  const app = makeApp({
    store,
    events: new EventHub(),
    service: {} as any,
    usageLimits: { limits: () => ({}) } as any,
    readCodexAuthMode: () => "unknown",
    postgres: {
      applySettings: async () => void applied++,
      request: async () => ({ status: "starting" }),
      reset: async () => ({ status: "starting" }),
      sessionStatus: async () => ({ server: "off", database: "none" }),
      promote: async () => ({ template: "t" }),
      settings: () => ({ enabled: false, port: 54318, idleMinutes: 15, image: "postgres:18" }),
    },
  });
  const get = async () => await (await app.fetch(new Request("http://x/api/settings"))).json();
  expect((await get()).postgres).toEqual({
    enabled: false,
    port: 54318,
    idleMinutes: 15,
    image: "postgres:18",
  });
  const ok = await patch(app, { postgres: { enabled: true, idleMinutes: 5 } });
  expect(ok.status).toBe(200);
  const want = { enabled: true, port: 54318, idleMinutes: 5, image: "postgres:18" };
  expect(await ok.json()).toEqual({ postgres: want });
  expect(JSON.parse(store.getSetting("postgres")!)).toEqual(want);
  expect(applied).toBe(1);
  for (const bad of [{ port: 22 }, { image: "--privileged" }, { idleMinutes: 0 }, {}]) {
    const res = await patch(app, { postgres: bad });
    expect(res.status).toBe(400);
  }
  expect((await get()).postgres).toEqual(want);
  expect(applied).toBe(1);
});
