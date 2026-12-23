import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../src/store";
import { EventHub } from "../src/events";
import { PluginRegistry } from "../src/plugins/loader";
import { validatePluginUIView } from "../src/plugins/ui-validate";
import type { PluginUINode, PluginUIView } from "../src/plugins/types";

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), "shep-plugins-ui-"));
}

function writePlugin(root: string, id: string, opts: { index?: string } = {}): void {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "plugin.json"),
    JSON.stringify({ id, name: id, version: "1.0.0", apiVersion: 1 }),
  );
  if (opts.index !== undefined) writeFileSync(join(dir, "index.js"), opts.index);
}

function makeRegistry(pluginsDir: string) {
  const store = new SessionStore(":memory:");
  const events = new EventHub();
  const registry = new PluginRegistry({ pluginsDir, store, events });
  return { registry, store, events };
}

// ── validator unit tests ─────────────────────────────────────────────────────

test("validatePluginUIView: valid minimal view round-trips and normalizes", () => {
  const view: PluginUIView = {
    schemaVersion: 1,
    slot: "settings-panel",
    root: { type: "Label", props: { text: "hello" } },
  };
  expect(validatePluginUIView(view)).toEqual(view);
});

test("validatePluginUIView: non-object / null / array returns null", () => {
  expect(validatePluginUIView(null)).toBeNull();
  expect(validatePluginUIView("string")).toBeNull();
  expect(validatePluginUIView(42)).toBeNull();
  expect(validatePluginUIView([])).toBeNull();
});

test("validatePluginUIView: missing root returns null", () => {
  expect(validatePluginUIView({ schemaVersion: 1, slot: "settings-panel" })).toBeNull();
});

test("validatePluginUIView: wrong schemaVersion returns null", () => {
  expect(
    validatePluginUIView({ schemaVersion: 2, slot: "settings-panel", root: { type: "X" } }),
  ).toBeNull();
  expect(
    validatePluginUIView({ schemaVersion: "1", slot: "settings-panel", root: { type: "X" } }),
  ).toBeNull();
});

test("validatePluginUIView: unknown or missing slot returns null", () => {
  expect(
    validatePluginUIView({ schemaVersion: 1, slot: "unknown-slot", root: { type: "X" } }),
  ).toBeNull();
  expect(validatePluginUIView({ schemaVersion: 1, slot: null, root: { type: "X" } })).toBeNull();
});

test("validatePluginUIView: all valid slots are accepted", () => {
  for (const slot of ["settings-panel", "session-sidebar", "dashboard-card"] as const) {
    expect(validatePluginUIView({ schemaVersion: 1, slot, root: { type: "X" } })).not.toBeNull();
  }
});

test("validatePluginUIView: view exceeding 64 KB returns null", () => {
  const big = {
    schemaVersion: 1,
    slot: "settings-panel",
    root: { type: "Label", props: { text: "x".repeat(70_000) } },
  };
  expect(validatePluginUIView(big)).toBeNull();
});

test("validatePluginUIView: props array > 500 entries returns null", () => {
  const big = {
    schemaVersion: 1,
    slot: "settings-panel",
    root: { type: "Table", props: { rows: Array(501).fill({ v: 1 }) } },
  };
  expect(validatePluginUIView(big)).toBeNull();
});

test("validatePluginUIView: children array > 500 entries returns null", () => {
  const big = {
    schemaVersion: 1,
    slot: "settings-panel",
    root: { type: "List", children: Array(501).fill({ type: "Item" }) },
  };
  expect(validatePluginUIView(big)).toBeNull();
});

test("validatePluginUIView: depth > 16 returns null", () => {
  // Build a tree 17 levels deep (root = depth 1, leaf = depth 17).
  let node: PluginUINode = { type: "Leaf" };
  for (let i = 0; i < 16; i++) {
    node = { type: "Container", children: [node] };
  }
  expect(validatePluginUIView({ schemaVersion: 1, slot: "settings-panel", root: node })).toBeNull();
});

test("validatePluginUIView: depth 16 is accepted", () => {
  // Build a tree 16 levels deep (root = depth 1, leaf = depth 16).
  let node: PluginUINode = { type: "Leaf" };
  for (let i = 0; i < 15; i++) {
    node = { type: "Container", children: [node] };
  }
  expect(
    validatePluginUIView({ schemaVersion: 1, slot: "settings-panel", root: node }),
  ).not.toBeNull();
});

test("validatePluginUIView: node count > 256 returns null", () => {
  // Root + 256 children = 257 nodes total → rejected.
  const children = Array(256).fill({ type: "Item" });
  expect(
    validatePluginUIView({
      schemaVersion: 1,
      slot: "settings-panel",
      root: { type: "List", children },
    }),
  ).toBeNull();
});

test("validatePluginUIView: node count 256 is accepted", () => {
  // Root + 255 children = 256 nodes total → accepted.
  const children = Array(255).fill({ type: "Item" });
  expect(
    validatePluginUIView({
      schemaVersion: 1,
      slot: "settings-panel",
      root: { type: "List", children },
    }),
  ).not.toBeNull();
});

test("validatePluginUIView: cyclic object returns null (does not throw)", () => {
  const o: Record<string, unknown> = {
    schemaVersion: 1,
    slot: "settings-panel",
    root: { type: "Panel", props: {} },
  };
  (o["root"] as Record<string, unknown>)["props"] = { self: o };
  expect(() => validatePluginUIView(o)).not.toThrow();
  expect(validatePluginUIView(o)).toBeNull();
});

test("validatePluginUIView: function prop is accepted but stripped from result", () => {
  const view = {
    schemaVersion: 1,
    slot: "settings-panel",
    root: { type: "Button", props: { label: "click", onClick: () => {} } },
  };
  const result = validatePluginUIView(view);
  expect(result).not.toBeNull();
  expect(result!.root.props?.["onClick"]).toBeUndefined();
  expect(result!.root.props?.["label"]).toBe("click");
});

// ── action-button node validation (issue #1209) ──────────────────────────────

/** A view whose root is an `action-button` with the given props. */
function abView(props: unknown) {
  return { schemaVersion: 1, slot: "settings-panel", root: { type: "action-button", props } };
}

test("action-button: submit must be boolean when present", () => {
  expect(
    validatePluginUIView(
      abView({ label: "Save", route: { method: "POST", path: "config" }, submit: "yes" }),
    ),
  ).toBeNull();
  expect(
    validatePluginUIView(
      abView({ label: "Save", route: { method: "POST", path: "config" }, submit: true }),
    ),
  ).not.toBeNull();
});

test("action-button: valid node round-trips, preserving body and confirm", () => {
  const props = {
    label: "Make primary",
    tone: "neutral",
    route: { method: "POST", path: "switch-primary" },
    body: { mode: "specific", account: 2 },
    confirm: "Switch the primary account?",
  };
  const result = validatePluginUIView(abView(props));
  expect(result).not.toBeNull();
  expect(result!.root.props).toEqual(props);
});

test("action-button: valid node nested inside a stack is accepted", () => {
  const view = {
    schemaVersion: 1,
    slot: "settings-panel",
    root: {
      type: "stack",
      children: [
        { type: "action-button", props: { label: "Go", route: { method: "POST", path: "go" } } },
      ],
    },
  };
  expect(validatePluginUIView(view)).not.toBeNull();
});

test("action-button: missing/empty label drops the whole view", () => {
  expect(validatePluginUIView(abView({ route: { method: "POST", path: "go" } }))).toBeNull();
  expect(
    validatePluginUIView(abView({ label: "   ", route: { method: "POST", path: "go" } })),
  ).toBeNull();
});

test("action-button: non-POST method (incl. GET) drops the whole view", () => {
  expect(
    validatePluginUIView(abView({ label: "x", route: { method: "GET", path: "go" } })),
  ).toBeNull();
  expect(
    validatePluginUIView(abView({ label: "x", route: { method: "DELETE", path: "go" } })),
  ).toBeNull();
});

test("action-button: missing or malformed route drops the whole view", () => {
  expect(validatePluginUIView(abView({ label: "x" }))).toBeNull();
  expect(validatePluginUIView(abView({ label: "x", route: "go" }))).toBeNull();
  expect(validatePluginUIView(abView({ label: "x", route: { method: "POST" } }))).toBeNull();
});

test("action-button: namespace-escaping path is rejected (leading slash, .., bad charset)", () => {
  expect(
    validatePluginUIView(abView({ label: "x", route: { method: "POST", path: "/abs" } })),
  ).toBeNull();
  expect(
    validatePluginUIView(abView({ label: "x", route: { method: "POST", path: "../escape" } })),
  ).toBeNull();
  expect(
    validatePluginUIView(abView({ label: "x", route: { method: "POST", path: "a/../b" } })),
  ).toBeNull();
  expect(
    validatePluginUIView(abView({ label: "x", route: { method: "POST", path: "has space" } })),
  ).toBeNull();
  expect(
    validatePluginUIView(abView({ label: "x", route: { method: "POST", path: "" } })),
  ).toBeNull();
});

// ── input node validation (issue #1961) ──────────────────────────────────────

/** A view whose root is a stack over the given input/button nodes. */
function formView(...children: PluginUINode[]): PluginUIView {
  return { schemaVersion: 1, slot: "settings-panel", root: { type: "stack", children } };
}

const SAVE_BUTTON: PluginUINode = {
  type: "action-button",
  props: { label: "Save", submit: true, route: { method: "POST", path: "config" } },
};

test("input nodes: a full settings form round-trips unchanged", () => {
  const view = formView(
    {
      type: "text-input",
      props: { name: "relayUrl", label: "Relay URL", value: "wss://relay/buzz" },
    },
    { type: "text-input", props: { name: "keyEnv", secret: true, placeholder: "BUZZ_TOKEN" } },
    {
      type: "select",
      props: {
        name: "verbosity",
        value: "normal",
        options: [{ value: "quiet" }, { value: "normal", label: "Normal" }],
      },
    },
    { type: "checkbox", props: { name: "relayEvents", value: true } },
    { type: "number", props: { name: "retries", value: 3 } },
    SAVE_BUTTON,
  );
  expect(validatePluginUIView(view)).toEqual(view);
});

test("input nodes: a missing or malformed name drops the whole view", () => {
  expect(validatePluginUIView(formView({ type: "text-input", props: {} }))).toBeNull();
  expect(validatePluginUIView(formView({ type: "text-input" }))).toBeNull();
  expect(validatePluginUIView(formView({ type: "text-input", props: { name: "" } }))).toBeNull();
  expect(
    validatePluginUIView(formView({ type: "text-input", props: { name: "has space" } })),
  ).toBeNull();
  expect(validatePluginUIView(formView({ type: "text-input", props: { name: "a/b" } }))).toBeNull();
  expect(
    validatePluginUIView(formView({ type: "text-input", props: { name: "x".repeat(65) } })),
  ).toBeNull();
  expect(validatePluginUIView(formView({ type: "text-input", props: { name: 7 } }))).toBeNull();
});

test("input nodes: two inputs sharing a name drop the whole view", () => {
  // Duplicate names would make the submitted body non-deterministic (last mount wins).
  const dup = formView(
    { type: "text-input", props: { name: "relayUrl" } },
    {
      type: "stack",
      children: [{ type: "select", props: { name: "relayUrl", options: [{ value: "a" }] } }],
    },
  );
  expect(validatePluginUIView(dup)).toBeNull();
  // The same name in two SEPARATE views is fine — the scope is one published view.
  expect(
    validatePluginUIView(formView({ type: "text-input", props: { name: "relayUrl" } })),
  ).not.toBeNull();
});

test("input nodes: a seeded value must match the node's own type", () => {
  expect(
    validatePluginUIView(formView({ type: "text-input", props: { name: "a", value: 1 } })),
  ).toBeNull();
  expect(
    validatePluginUIView(formView({ type: "checkbox", props: { name: "a", value: "yes" } })),
  ).toBeNull();
  expect(
    validatePluginUIView(formView({ type: "number", props: { name: "a", value: "3" } })),
  ).toBeNull();
  expect(
    validatePluginUIView(
      formView({ type: "select", props: { name: "a", value: 2, options: [{ value: "x" }] } }),
    ),
  ).toBeNull();
  // Omitting `value` entirely is always fine — the field just starts empty.
  expect(validatePluginUIView(formView({ type: "checkbox", props: { name: "a" } }))).not.toBeNull();
});

test("select: options are required, non-empty and string-valued", () => {
  const sel = (props: Record<string, unknown>) =>
    validatePluginUIView(formView({ type: "select", props }));
  expect(sel({ name: "a" })).toBeNull();
  expect(sel({ name: "a", options: [] })).toBeNull();
  expect(sel({ name: "a", options: "quiet" })).toBeNull();
  expect(sel({ name: "a", options: ["quiet"] })).toBeNull();
  expect(sel({ name: "a", options: [{ value: 1 }] })).toBeNull();
  expect(sel({ name: "a", options: [{ value: "q", label: 2 }] })).toBeNull();
  expect(sel({ name: "a", options: [{ value: "q" }] })).not.toBeNull();
});

test("text-input: secret and placeholder must be well-typed when present", () => {
  const ti = (props: Record<string, unknown>) =>
    validatePluginUIView(formView({ type: "text-input", props }));
  expect(ti({ name: "a", secret: "yes" })).toBeNull();
  expect(ti({ name: "a", placeholder: 1 })).toBeNull();
  expect(ti({ name: "a", label: 1 })).toBeNull();
  expect(ti({ name: "a", secret: true, placeholder: "…", label: "A" })).not.toBeNull();
});

test("text-input: a secret field's seeded value is stripped (write-only); plain fields keep it", () => {
  const secret = { type: "text-input", props: { name: "tok", secret: true, value: "s3cr3t" } };
  const plain = { type: "text-input", props: { name: "dsn", value: "https://x" } };
  const input: PluginUIView = formView(secret, plain);
  const v = validatePluginUIView(input)!;
  expect(v.root.children![0]!.props).toEqual({ name: "tok", secret: true });
  expect(v.root.children![1]!.props!["value"]).toBe("https://x");
  expect(secret.props.value).toBe("s3cr3t"); // the plugin's own object is untouched
});

// ── loader integration tests ─────────────────────────────────────────────────

test("publishUI: valid view sets list().ui and emits plugin:ui event", async () => {
  const root = tmpDir();
  const view = {
    schemaVersion: 1,
    slot: "settings-panel",
    root: { type: "Label", props: { text: "hi" } },
  } satisfies PluginUIView;
  writePlugin(root, "ui-pub", {
    index: `export function register(ctx) { ctx.publishUI(${JSON.stringify(view)}); }`,
  });
  const { registry, events } = makeRegistry(root);
  const uiEvents: Array<{ id: string; ui: unknown }> = [];
  events.subscribe((event, data) => {
    if (event === "plugin:ui") uiEvents.push(data as { id: string; ui: unknown });
  });
  await registry.loadAll();
  const info = registry.list().find((p) => p.id === "ui-pub")!;
  expect(info.ui).toEqual(view);
  expect(uiEvents).toContainEqual({ id: "ui-pub", ui: view });
  rmSync(root, { recursive: true, force: true });
});

test("publishUI(null): clears list().ui to null and emits", async () => {
  const root = tmpDir();
  const view = { schemaVersion: 1, slot: "settings-panel", root: { type: "Label" } };
  writePlugin(root, "ui-null", {
    index: `export function register(ctx) {
      ctx.publishUI(${JSON.stringify(view)});
      ctx.publishUI(null);
    }`,
  });
  const { registry, events } = makeRegistry(root);
  const uiEvents: Array<{ id: string; ui: unknown }> = [];
  events.subscribe((event, data) => {
    if (event === "plugin:ui") uiEvents.push(data as { id: string; ui: unknown });
  });
  await registry.loadAll();
  expect(registry.list().find((p) => p.id === "ui-null")!.ui).toBeNull();
  expect(uiEvents.at(-1)).toEqual({ id: "ui-null", ui: null });
  rmSync(root, { recursive: true, force: true });
});

test("publishUI: invalid view is dropped; prior view retained", async () => {
  const root = tmpDir();
  const good = {
    schemaVersion: 1,
    slot: "settings-panel",
    root: { type: "Label" },
  } satisfies PluginUIView;
  writePlugin(root, "ui-drop", {
    index: `export function register(ctx) {
      ctx.publishUI(${JSON.stringify(good)});
      ctx.publishUI({ schemaVersion: 99 }); // invalid — dropped, prior kept
    }`,
  });
  const { registry } = makeRegistry(root);
  await registry.loadAll();
  expect(registry.list().find((p) => p.id === "ui-drop")!.ui).toEqual(good);
  rmSync(root, { recursive: true, force: true });
});

test("publishUI: plugin that never calls publishUI has ui === null (back-compat)", async () => {
  const root = tmpDir();
  writePlugin(root, "ui-none", { index: "export function register(ctx) {}" });
  const { registry } = makeRegistry(root);
  await registry.loadAll();
  expect(registry.list().find((p) => p.id === "ui-none")!.ui).toBeNull();
  rmSync(root, { recursive: true, force: true });
});

test("publishUI(undefined): clears list().ui to null and emits (nullish clear)", async () => {
  const root = tmpDir();
  const view = { schemaVersion: 1, slot: "settings-panel", root: { type: "Label" } };
  writePlugin(root, "ui-undef", {
    index: `export function register(ctx) {
      ctx.publishUI(${JSON.stringify(view)});
      ctx.publishUI(undefined);
    }`,
  });
  const { registry, events } = makeRegistry(root);
  const uiEvents: Array<{ id: string; ui: unknown }> = [];
  events.subscribe((event, data) => {
    if (event === "plugin:ui") uiEvents.push(data as { id: string; ui: unknown });
  });
  await registry.loadAll();
  expect(registry.list().find((p) => p.id === "ui-undef")!.ui).toBeNull();
  expect(uiEvents.at(-1)).toEqual({ id: "ui-undef", ui: null });
  rmSync(root, { recursive: true, force: true });
});

test("select: searchable and mono must be booleans when present", () => {
  const sel = (props: Record<string, unknown>) =>
    validatePluginUIView(formView({ type: "select", props: { name: "a", ...props } }));
  const options = [{ value: "q" }];
  expect(sel({ options, searchable: "yes" })).toBeNull();
  expect(sel({ options, mono: 1 })).toBeNull();
  expect(sel({ options, searchable: true, mono: true })).not.toBeNull();
});

test("multi-select: options required, seed is a string array, names stay unique", () => {
  const multi = (props: Record<string, unknown>) =>
    validatePluginUIView(formView({ type: "multi-select", props: { name: "a", ...props } }));
  const options = [{ value: "q" }];
  expect(multi({})).toBeNull();
  expect(multi({ options: [] })).toBeNull();
  expect(multi({ options, value: "q" })).toBeNull();
  expect(multi({ options, value: [1] })).toBeNull();
  expect(multi({ options, mono: "x" })).toBeNull();
  expect(multi({ options })).not.toBeNull();
  expect(multi({ options, value: ["q"], mono: true })).not.toBeNull();
  expect(
    validatePluginUIView({
      schemaVersion: 1,
      slot: "settings-panel",
      root: {
        type: "stack",
        children: [
          { type: "multi-select", props: { name: "a", options } },
          { type: "text-input", props: { name: "a" } },
        ],
      },
    }),
  ).toBeNull();
});

test("action-list: items, param and route are enforced", () => {
  const list = (props: Record<string, unknown>) =>
    validatePluginUIView({
      schemaVersion: 1,
      slot: "settings-panel",
      root: { type: "action-list", props },
    });
  const ok = {
    param: "repo",
    route: { method: "POST", path: "repo/open" },
    items: [{ value: "/r/a", label: "a", meta: "on", current: true }],
  };
  expect(list(ok)).not.toBeNull();
  expect(list({ ...ok, items: [] })).toBeNull();
  expect(list({ ...ok, items: [{ label: "a" }] })).toBeNull();
  expect(list({ ...ok, items: [{ value: "a", meta: 1 }] })).toBeNull();
  expect(list({ ...ok, items: [{ value: "a", current: "yes" }] })).toBeNull();
  expect(list({ ...ok, param: "bad key" })).toBeNull();
  expect(list({ ...ok, route: { method: "GET", path: "x" } })).toBeNull();
  expect(list({ ...ok, route: { method: "POST", path: "../x" } })).toBeNull();
  expect(list({ ...ok, route: undefined })).toBeNull();
});

// ── header / section / form / locales ──────────────────────────────────────

const POST = (path: string) => ({ method: "POST", path });
const viewOf = (children: unknown[], extra: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  slot: "settings-panel",
  root: { type: "stack", children },
  ...extra,
});
const sectionNode = (id: unknown, extra: Record<string, unknown> = {}) => ({
  type: "section",
  props: { id, label: "Settings", ...extra },
  children: [],
});

test("header: a full header round-trips, malformed parts drop the view", () => {
  const header = {
    description: "What it does",
    toggle: { param: "enabled", value: false, route: POST("settings") },
    status: { text: "All good", tone: "ok", at: 1 },
    action: { label: "Poll now", route: POST("poll-now") },
  };
  const good = viewOf([], { header });
  expect(validatePluginUIView(good) as unknown).toEqual(good);
  for (const bad of [
    "nope",
    { description: 1 },
    { toggle: { ...header.toggle, value: "yes" } },
    { toggle: { ...header.toggle, param: "a/b" } },
    { toggle: { ...header.toggle, route: POST("../other") } },
    { status: { text: 5 } },
    { status: { text: "x", tone: "warning" } },
    { status: { text: "x", at: "now" } },
    { action: { label: "", route: POST("x") } },
  ])
    expect(validatePluginUIView(viewOf([], { header: bad }))).toBeNull();
});

test("section: needs a unique safe id and a label", () => {
  expect(validatePluginUIView(viewOf([sectionNode("a", { count: 2 }), sectionNode("b")]))).not.toBe(
    null,
  );
  expect(validatePluginUIView(viewOf([sectionNode("a"), sectionNode("a")]))).toBeNull();
  expect(validatePluginUIView(viewOf([sectionNode("a b")]))).toBeNull();
  expect(validatePluginUIView(viewOf([sectionNode("a", { label: " " })]))).toBeNull();
  expect(validatePluginUIView(viewOf([sectionNode("a", { count: "2" })]))).toBeNull();
});

test("form: siblings are fine, nesting is not, field names stay unique across forms", () => {
  const form = (...children: unknown[]) => ({ type: "form", children });
  const field = (name: string) => ({ type: "checkbox", props: { name } });
  expect(validatePluginUIView(viewOf([form(field("a")), form(field("b"))]))).not.toBeNull();
  expect(validatePluginUIView(viewOf([form(field("a")), form(field("a"))]))).toBeNull();
  expect(
    validatePluginUIView(viewOf([form({ type: "stack", children: [form(field("a"))] })])),
  ).toBeNull();
});

test("locales: each language has its own budget; bad entries drop the whole view", () => {
  const big = viewOf([{ type: "text", props: { value: "x".repeat(40_000) } }]);
  expect(validatePluginUIView({ ...big, locales: { de: big } })).not.toBeNull();
  const small = viewOf([]);
  const tooBig = viewOf([{ type: "text", props: { value: "x".repeat(70_000) } }]);
  for (const locales of [
    [],
    { german: small },
    { de: { ...small, schemaVersion: 2 } },
    { de: tooBig },
    { de: { ...small, locales: { en: small } } },
    { aa: small, bb: small, cc: small, dd: small, ee: small },
  ])
    expect(validatePluginUIView({ ...small, locales })).toBeNull();
});

test("locales: a translated secret field is stripped of its seed too", () => {
  const secret = viewOf([{ type: "text-input", props: { name: "t", secret: true, value: "s3" } }]);
  const out = validatePluginUIView({ ...viewOf([]), locales: { de: secret } });
  expect(JSON.stringify(out)).not.toContain("s3");
});
