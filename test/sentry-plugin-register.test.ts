// Sentry plugin (#2464): loads from the real bundled dir, is inert by default, publishes a
// valid panel, and its routes validate operator input.

import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SessionStore } from "../src/store";
import { EventHub } from "../src/events";
import { PluginRegistry } from "../src/plugins/loader";
import { applySettingsForm, normalizeHost } from "../src/plugins/bundled/sentry";
import { STRINGS } from "../src/plugins/bundled/sentry/panel";
import { DEFAULT_SETTINGS } from "../src/plugins/bundled/sentry/state";
import type { PluginRepo, PluginUINode } from "../src/plugins/types";

const BUNDLED = resolve(import.meta.dir, "../src/plugins/bundled");

async function load() {
  const empty = mkdtempSync(join(tmpdir(), "shep-sentry-reg-"));
  const secretsDir = mkdtempSync(join(tmpdir(), "shep-sentry-sec-"));
  const repos: PluginRepo[] = [
    { path: "/r/web", name: "web", autoLabel: "shepherd:auto", lightweight: false },
    { path: "/r/local", name: "local", autoLabel: "shepherd:auto", lightweight: true },
  ];
  const store = new SessionStore(":memory:");
  const reg = new PluginRegistry({
    pluginsDir: empty,
    bundledPluginsDir: BUNDLED,
    store,
    events: new EventHub(),
    repos: () => repos,
    secretsPath: join(secretsDir, "secrets.json"),
  });
  await reg.loadAll();
  const post = (path: string, body: unknown) =>
    reg.handleRoute(
      "POST",
      "sentry",
      path,
      new Request("http://x/", { method: "POST", body: JSON.stringify(body) }),
    );
  const cleanup = () => {
    reg.teardown();
    rmSync(empty, { recursive: true, force: true });
    rmSync(secretsDir, { recursive: true, force: true });
  };
  return { reg, store, post, cleanup };
}

const walk = (n: PluginUINode): PluginUINode[] => [n, ...(n.children ?? []).flatMap(walk)];

test("bundled sentry plugin loads ok, disabled, with a valid settings panel", async () => {
  const { reg, store, cleanup } = await load();
  try {
    const info = reg.list().find((p) => p.id === "sentry")!;
    expect(info.health).toBe("ok");
    expect(info.ui?.slot).toBe("settings-panel");
    expect(JSON.stringify(info.ui)).toContain("Sentry host");
    // Nothing persisted as "enabled" — the plugin is inert until the operator turns it on.
    expect(store.getPluginState("sentry", "settings")).toBeNull();
  } finally {
    cleanup();
  }
});

test("settings route validates, stores the token as a secret, and never publishes it", async () => {
  const { reg, store, post, cleanup } = await load();
  try {
    expect((await post("settings", { host: "ftp://x" }))!.status).toBe(400);
    expect((await post("settings", { org: "Not A Slug" }))!.status).toBe(400);
    const res = await post("settings", {
      host: "https://sentry.example.com/",
      org: "acme",
      token: "sntrys_SECRET_TOKEN",
      pollMinutes: 0,
      minTimesSeen: 3,
    });
    expect(res!.status).toBe(200);
    expect(JSON.parse(store.getPluginState("sentry", "settings")!)).toMatchObject({
      enabled: false,
      host: "https://sentry.example.com",
      org: "acme",
      pollMinutes: 1,
      minTimesSeen: 3,
    });
    const info = reg.list().find((p) => p.id === "sentry")!;
    expect(JSON.stringify(info)).not.toContain("sntrys_SECRET_TOKEN");
    expect(JSON.stringify(info.ui)).toContain("sentry.example.com");
    expect(
      store
        .listPluginStateKeys("sentry")
        .some((k) => (store.getPluginState("sentry", k) ?? "").includes("sntrys_SECRET_TOKEN")),
    ).toBe(false);
    // The token is bound to the host it was saved with; a later host change keeps that binding.
    expect(JSON.parse(store.getPluginState("sentry", "tokenHost")!)).toBe(
      "https://sentry.example.com",
    );
    expect((await post("settings", { host: "https://elsewhere.example" }))!.status).toBe(200);
    expect(JSON.parse(store.getPluginState("sentry", "tokenHost")!)).toBe(
      "https://sentry.example.com",
    );
  } finally {
    cleanup();
  }
});

test("mapping routes: add/confirm validate repo + slug; lightweight repos refused; toggle + remove", async () => {
  const { store, post, cleanup } = await load();
  try {
    expect((await post("mapping/add", { mapRepo: "/r/local", mapProject: "web" }))!.status).toBe(
      400,
    );
    expect((await post("mapping/add", { mapRepo: "/r/nope", mapProject: "web" }))!.status).toBe(
      400,
    );
    expect((await post("mapping/add", { mapRepo: "/r/web", mapProject: "Bad!" }))!.status).toBe(
      400,
    );
    expect((await post("mapping/add", { mapRepo: "/r/web", mapProject: "web" }))!.status).toBe(200);
    const mappings = () => JSON.parse(store.getPluginState("sentry", "mappings")!);
    expect(mappings()).toEqual({
      "/r/web": { project: "web", autoDrain: false, source: "manual" },
    });

    expect((await post("mapping/auto-drain", { repo: "/r/web", autoDrain: true }))!.status).toBe(
      200,
    );
    expect(mappings()["/r/web"].autoDrain).toBe(true);
    // Re-confirming keeps the operator's auto-drain choice.
    expect((await post("mapping/confirm", { repo: "/r/web", project: "web2" }))!.status).toBe(200);
    expect(mappings()["/r/web"]).toEqual({ project: "web2", autoDrain: true, source: "manual" });

    expect((await post("mapping/remove", { repo: "/r/web" }))!.status).toBe(200);
    expect(mappings()).toEqual({});
    expect((await post("mapping/remove", { repo: "/r/web" }))!.status).toBe(404);
  } finally {
    cleanup();
  }
});

test("normalizeHost / applySettingsForm", () => {
  expect(normalizeHost("https://sentry.io/")).toBe("https://sentry.io");
  expect(normalizeHost("https://sentry.local:9000/base/")).toBe("https://sentry.local:9000/base");
  expect(normalizeHost("http://sentry.local:9000/base/")).toBeNull();
  expect(normalizeHost("https://u:p@sentry.io")).toBeNull();
  expect(normalizeHost("javascript:alert(1)")).toBeNull();
  const t = STRINGS.en;
  expect(applySettingsForm(DEFAULT_SETTINGS, { enabled: true, org: "" }, t)).toMatchObject({
    enabled: true,
    org: "",
  });
  expect(applySettingsForm(DEFAULT_SETTINGS, { pollMinutes: 99999 }, t)).toMatchObject({
    pollMinutes: 1440,
  });
});

test("a maximal panel (row caps hit everywhere) still passes the host UI validator", async () => {
  const { buildView } = await import("../src/plugins/bundled/sentry/panel");
  const { validatePluginUIView } = await import("../src/plugins/ui-validate");
  const repos = Array.from({ length: 200 }, (_, i) => ({
    path: `/r/repo-${i}`,
    name: `repo-${i}`,
    autoLabel: "shepherd:auto",
    lightweight: false,
  }));
  const mappings = Object.fromEntries(
    repos
      .slice(0, 50)
      .map((r) => [r.path, { project: "p", autoDrain: false, source: "manual" as const }]),
  );
  const rejected = Array.from({ length: 60 }, (_, i) => ({
    sentryId: String(i),
    shortId: `APP-${i}`,
    repo: "/r/repo-0",
    title: "Sentry APP: production error in p",
    permalink: "",
    untrusted: [],
    regressionKey: null,
    verdict: null,
    reason: "r".repeat(400),
    outcome: "rejected" as const,
    overridden: false,
    triagedAt: "2026-09-25T00:00:00Z",
  }));
  const view = buildView({
    settings: { ...DEFAULT_SETTINGS, org: "acme" },
    hasToken: true,
    status: { lastPollAt: 1, lastError: "x", backoffUntil: 0, strikes: 0, lastResult: { ok: 1 } },
    mappings,
    suggestions: repos
      .slice(50, 80)
      .map((r) => ({ repo: r.path, org: "other", project: "p", source: "sentry-config" as const })),
    repos,
    filedToday: () => 1,
    rejected,
  });
  expect(validatePluginUIView(view)).not.toBeNull();
});

test("repo picker + mapping rows label by forge slug, dir name as fallback (#2556)", async () => {
  const { buildView } = await import("../src/plugins/bundled/sentry/panel");
  const base = { autoLabel: "shepherd:auto", lightweight: false };
  const view = buildView({
    settings: { ...DEFAULT_SETTINGS, org: "acme" },
    hasToken: true,
    status: { lastPollAt: 0, lastError: null, backoffUntil: 0, strikes: 0, lastResult: {} },
    mappings: { "/r/a": { project: "p", autoDrain: false, source: "manual" } },
    suggestions: [],
    repos: [
      { ...base, path: "/r/a", name: "a", slug: "acme/a" },
      { ...base, path: "/r/b", name: "b", slug: "other/b" },
      { ...base, path: "/r/c", name: "c" },
    ],
    filedToday: () => 0,
    rejected: [],
  });
  const json = JSON.stringify(view);
  expect(json).toContain('"key":"acme/a"');
  expect(json).toContain('{"value":"/r/b","label":"other/b"}');
  expect(json).toContain('{"value":"/r/c","label":"c"}');
});

test("add picker: searchable, sorted by visible label, and an empty pick is refused", async () => {
  const { buildView } = await import("../src/plugins/bundled/sentry/panel");
  const base = { autoLabel: "shepherd:auto", lightweight: false };
  const view = buildView({
    settings: DEFAULT_SETTINGS,
    hasToken: true,
    status: { lastPollAt: 0, lastError: null, backoffUntil: 0, strikes: 0, lastResult: {} },
    mappings: {},
    suggestions: [],
    repos: [
      { ...base, path: "/r/a", name: "a", slug: "zeta/a" },
      { ...base, path: "/r/b", name: "b" },
      { ...base, path: "/r/c", name: "c", slug: "Acme/c" },
    ],
    filedToday: () => 0,
    rejected: [],
  });
  const picker = walk(view.root).find((n) => n.props?.name === "mapRepo")!;
  expect(picker.props).toMatchObject({ searchable: true, mono: true });
  expect(picker.props?.value).toBeUndefined();
  expect((picker.props?.options as { label: string }[]).map((o) => o.label)).toEqual([
    "Acme/c",
    "b",
    "zeta/a",
  ]);

  const { post, cleanup } = await load();
  try {
    const res = await post("mapping/add", { mapRepo: "", mapProject: "web" });
    expect(res!.status).toBe(400);
    expect(await res!.text()).toBe("Pick a repository.");
  } finally {
    cleanup();
  }
});

test("the switch alone changes nothing else, and replies follow the caller's language", async () => {
  const { reg, store, post, cleanup } = await load();
  try {
    // A language stored by an earlier version is ignored.
    store.setPluginState(
      "sentry",
      "settings",
      JSON.stringify({ enabled: false, pollMinutes: 7, org: "acme", locale: "de" }),
    );
    expect(await (await post("settings", { enabled: true }))!.text()).toBe("Saved.");
    expect(JSON.parse(store.getPluginState("sentry", "settings")!)).toMatchObject({
      enabled: true,
      pollMinutes: 7,
      org: "acme",
    });
    const de = await reg.handleRoute(
      "POST",
      "sentry",
      "settings",
      new Request("http://x/", {
        method: "POST",
        headers: { "accept-language": "de" },
        body: "{}",
      }),
    );
    expect(await de!.text()).toBe("Gespeichert.");
    const ui = reg.list().find((x) => x.id === "sentry")?.ui;
    expect(ui?.header?.toggle?.value).toBe(true);
    expect(JSON.stringify(ui?.locales?.de)).toContain("Einstellungen speichern");
  } finally {
    cleanup();
  }
});

test("page: sections in order; missing setup and rate limits outrank the last poll", async () => {
  const { buildView } = await import("../src/plugins/bundled/sentry/panel");
  const poll = { lastPollAt: 5, lastError: "not-configured", strikes: 0, lastResult: {} };
  const view = (over: object, hasToken = true, backoffUntil = 0) =>
    buildView({
      settings: { ...DEFAULT_SETTINGS, org: "acme", enabled: true, ...over },
      hasToken,
      status: { ...poll, backoffUntil },
      mappings: {},
      suggestions: [],
      repos: [],
      filedToday: () => 0,
      rejected: [],
    });
  expect(view({}).root.children!.map((n) => n.props?.id)).toEqual([
    "repos",
    "rejected",
    "settings",
  ]);
  expect(view({ org: "" }).header?.status).toEqual({ text: STRINGS.en.needsSetup, tone: "warn" });
  expect(view({}, false).header?.status?.text).toBe(STRINGS.en.needsSetup);
  const until = Date.now() + 60_000;
  expect(view({}, true, until).header?.status).toMatchObject({ tone: "warn", at: until });
  // Set up since that poll: the first real check is still to come, not an error.
  expect(view({}).header?.status).toEqual({ text: STRINGS.en.statusWaiting });
});
