// Seam validator for plugin-authored declarative UI descriptors (issue #1185).
// Never throws; returns a normalized PluginUIView (re-parsed JSON) or null (invalid).

import type { PluginGearAction, PluginGearItem, PluginUIView } from "./types";

/** Guards against a *buggy* (not malicious) trusted plugin — sizes are generous
 *  enough for a rich panel, small enough to catch runaway generators. */
const MAX_BYTES = 64 * 1024; // 64 KB JSON ceiling
const MAX_ARRAY = 500; // max length of any props array or children array
const MAX_NODES = 256; // max total nodes in the tree
const MAX_DEPTH = 16; // max nesting depth (root = depth 1)

const VALID_SLOTS = new Set<string>(["settings-panel", "session-sidebar", "dashboard-card"]);

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}

/** True when no array value in `props` exceeds MAX_ARRAY. */
function propsWithinBounds(props: Record<string, unknown>): boolean {
  for (const val of Object.values(props)) {
    if (Array.isArray(val) && val.length > MAX_ARRAY) return false;
  }
  return true;
}

/** Per-type validation for the interactive `action-button` node (issue #1209). The host POSTs
 *  the plugin-authored `body` verbatim to `/api/plugins/<thisPluginId>/<route.path>`, so the
 *  route is hard-validated: method MUST be POST (a GET fetch with a body throws), and the path
 *  is namespace-relative (no leading `/`, no `..`) via the same `validRoutePath` the gear route
 *  action uses. Invalid → the whole view is dropped fail-open, consistent with the tree's
 *  all-or-nothing semantics. `body`/`confirm`/`tone`/`label` carry no extra structural checks
 *  here (the renderer coerces them defensively); `body` is bounded by the overall byte cap. */
function validActionButtonProps(props: Record<string, unknown>): boolean {
  const label = props["label"];
  if (typeof label !== "string" || label.trim().length === 0) return false;
  if (!validPostRoute(props["route"])) return false;
  // Opt-in to sending the view's input fields (issue #1961).
  return optionalType(props["submit"], "boolean");
}

/** A node-carried route: POST only, namespace-relative path. */
function validPostRoute(route: unknown): boolean {
  if (!isPlainObject(route) || route["method"] !== "POST") return false;
  const path = route["path"];
  return typeof path === "string" && validRoutePath(path);
}

/** True when `value` is absent, or present with the expected primitive type. Optional props
 *  are only ever wrong when they are BOTH present and mistyped. */
function optionalType(value: unknown, type: "string" | "boolean"): boolean {
  return value === undefined || typeof value === type;
}

/** A seeded number must be finite — NaN/Infinity do not survive JSON, but a plugin could still
 *  hand us something the control cannot render. */
function finiteOrAbsent(value: unknown): boolean {
  return value === undefined || Number.isFinite(value);
}

/** `select`'s choice list: required, non-empty (a select with nothing to choose is meaningless),
 *  every entry a `{ value: string; label?: string }`. Length is already capped by
 *  `propsWithinBounds`. */
function validSelectOptions(options: unknown): boolean {
  if (!Array.isArray(options) || options.length === 0) return false;
  return options.every(
    (o) => isPlainObject(o) && typeof o["value"] === "string" && optionalType(o["label"], "string"),
  );
}

/** A field `name` is a JSON body key the plugin's own route handler reads back, so it is held
 *  to a safe, bounded charset rather than accepting arbitrary text. */
const VALID_FIELD_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/** `action-list`: one node holding many rows, so a long list stays clear of the node budget.
 *  A row click POSTs `{ [param]: value }` to the node's route, so route and param are held to
 *  the same rules as `action-button` routes and field names. */
function validActionListProps(props: Record<string, unknown>): boolean {
  const items = props["items"];
  if (!Array.isArray(items) || items.length === 0) return false;
  const param = props["param"];
  if (typeof param !== "string" || !VALID_FIELD_NAME.test(param)) return false;
  return (
    validPostRoute(props["route"]) &&
    optionalType(props["label"], "string") &&
    optionalType(props["mono"], "boolean") &&
    items.every(
      (i) =>
        isPlainObject(i) &&
        typeof i["value"] === "string" &&
        optionalType(i["label"], "string") &&
        optionalType(i["meta"], "string") &&
        optionalType(i["current"], "boolean"),
    )
  );
}

/** True when a seed is absent or has the type the input node declares. */
function validSeed(value: unknown, type: "string" | "number" | "boolean" | "strings"): boolean {
  if (value === undefined) return true;
  if (type !== "strings") return typeof value === type;
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/** The input node types (issue #1961). `value` is the JS type that node's seed must have;
 *  `extra` validates only what the type itself owns — the shared `name`/`label`/`value`
 *  contract lives in {@link validInputProps}. Every entry contributes a named field to a
 *  submitting `action-button`; none of them posts alone. */
const INPUT_ARMS: Record<
  string,
  {
    value: "string" | "number" | "boolean" | "strings";
    extra: (props: Record<string, unknown>) => boolean;
  }
> = {
  "text-input": {
    value: "string",
    extra: (p) => optionalType(p["placeholder"], "string") && optionalType(p["secret"], "boolean"),
  },
  select: {
    value: "string",
    extra: (p) =>
      validSelectOptions(p["options"]) &&
      optionalType(p["searchable"], "boolean") &&
      optionalType(p["mono"], "boolean"),
  },
  "multi-select": {
    value: "strings",
    extra: (p) => validSelectOptions(p["options"]) && optionalType(p["mono"], "boolean"),
  },
  checkbox: {
    value: "boolean",
    extra: () => true,
  },
  number: {
    value: "number",
    extra: (p) => optionalType(p["placeholder"], "string") && finiteOrAbsent(p["value"]),
  },
};

/** Validate an input node's field contract. Non-input types pass straight through.
 *
 *  `names` accumulates every field name in the tree: two inputs sharing a name would make the
 *  submitted body non-deterministic (last mount wins), so a duplicate drops the whole view
 *  rather than silently posting one of the two values. */
function validInputProps(
  type: string,
  props: Record<string, unknown>,
  names: Set<string>,
): boolean {
  const arm = INPUT_ARMS[type];
  if (!arm) return true; // not an input node — nothing to enforce here

  const name = props["name"];
  if (typeof name !== "string" || !VALID_FIELD_NAME.test(name)) return false;
  if (names.has(name)) return false;
  names.add(name);

  if (!validSeed(props["value"], arm.value)) return false;
  return optionalType(props["label"], "string") && arm.extra(props);
}

/** Names collected across one view's tree, so cross-tree duplicates can be rejected. */
interface Seen {
  fields: Set<string>;
  sections: Set<string>;
  nodes: number;
}

/** `section`: an id unique in the view (the host keys tabs by it) and a visible label. */
function validSectionProps(props: Record<string, unknown>, sections: Set<string>): boolean {
  const { id, label, count } = props;
  if (typeof id !== "string" || !VALID_FIELD_NAME.test(id) || sections.has(id)) return false;
  sections.add(id);
  return typeof label === "string" && label.trim().length > 0 && finiteOrAbsent(count);
}

/** Per-type prop contract, for the node types that have one. Display nodes have none — the
 *  renderer coerces their props defensively. */
function validNodeProps(type: string, props: Record<string, unknown>, seen: Seen): boolean {
  // Interactive node: its route is security-relevant, so it is validated up front (see helper).
  if (type === "action-button") return validActionButtonProps(props);
  if (type === "action-list") return validActionListProps(props);
  if (type === "section") return validSectionProps(props, seen.sections);
  return validInputProps(type, props, seen.fields);
}

/** Secret fields are WRITE-ONLY (issue #2461): a `secret: true` text-input never carries a
 *  seeded `value` to the UI, so a plugin cannot echo a stored secret back into the panel.
 *  Mutates the re-parsed copy, never the plugin's own object. */
function stripSecretSeed(type: string, props: Record<string, unknown>): void {
  if (type === "text-input" && props["secret"] === true) delete props["value"];
}

/** A node's `props`: optional, within the structural caps, and valid for its type. */
function validProps(type: string, props: unknown, seen: Seen): boolean {
  if (props === undefined) return validNodeProps(type, {}, seen);
  if (!isPlainObject(props) || !propsWithinBounds(props)) return false;
  if (!validNodeProps(type, props, seen)) return false;
  stripSecretSeed(type, props);
  return true;
}

/** Recursively validate one node (re-parsed JSON) against the structural caps.
 *  `seen` accumulates the node count and the names used across the whole tree. `inForm` is true
 *  below a `form`: forms can't nest, since a field would then belong to two of them. */
function validateNode(node: unknown, depth: number, seen: Seen, inForm = false): boolean {
  if (depth > MAX_DEPTH) return false;
  if (!isPlainObject(node)) return false;
  if (++seen.nodes > MAX_NODES) return false;
  const { type, props, children } = node;
  if (typeof type !== "string" || type.length === 0) return false;
  const isForm = type === "form";
  if (isForm && inForm) return false;
  if (!validProps(type, props, seen)) return false;

  if (children === undefined) return true;
  if (!Array.isArray(children) || children.length > MAX_ARRAY) return false;
  return children.every((child) => validateNode(child, depth + 1, seen, inForm || isForm));
}

/** Guards against a large gear item payload — a gear item is tiny in practice. */
const MAX_GEAR_BYTES = 8 * 1024; // 8 KB

/** Validate a `kind:"route"` action path: non-empty, safe charset, no leading `/`, no `..`. */
function validRoutePath(path: string): boolean {
  if (path.length === 0 || path.length > 256) return false;
  if (!/^[A-Za-z0-9._/-]+$/.test(path)) return false;
  if (path.startsWith("/")) return false;
  return !path.split("/").some((seg) => seg === "..");
}

/** Validate a `kind:"url"` action: absolute http/https only; returns the normalized href. */
function validateUrlAction(raw: Record<string, unknown>): PluginGearAction | null {
  const href = raw["href"];
  if (typeof href !== "string") return null;
  try {
    const u = new URL(href);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return { kind: "url", href: u.href };
  } catch {
    return null;
  }
}

/** Validate a `kind:"route"` action: method GET/POST + a safe relative path. */
function validateRouteAction(raw: Record<string, unknown>): PluginGearAction | null {
  const method = raw["method"];
  const path = raw["path"];
  if (method !== "GET" && method !== "POST") return null;
  if (typeof path !== "string" || !validRoutePath(path)) return null;
  return { kind: "route", method, path };
}

/** Validate and normalize the action sub-object of a gear item. */
function validateGearAction(raw: unknown): PluginGearAction | null {
  if (!isPlainObject(raw)) return null;
  switch (raw["kind"]) {
    case "panel":
      return { kind: "panel" };
    case "url":
      return validateUrlAction(raw);
    case "route":
      return validateRouteAction(raw);
    default:
      return null;
  }
}

/** Validate and normalize a plugin-authored gear-menu item.
 *  Returns the re-parsed (normalized) PluginGearItem on success, or null if invalid.
 *  NEVER throws — invalid publishGearItem calls are dropped fail-open. */
export function validatePluginGearItem(item: unknown): PluginGearItem | null {
  // 1. Serializability: catches cycles / BigInt.
  let s: string;
  try {
    const raw = JSON.stringify(item);
    if (raw === undefined) return null;
    s = raw;
  } catch {
    return null;
  }

  // 2. Byte-size cap.
  if (Buffer.byteLength(s, "utf8") > MAX_GEAR_BYTES) return null;

  // 3. Re-parse then validate shape.
  const parsed = JSON.parse(s) as unknown;
  if (!isPlainObject(parsed)) return null;

  // label: non-empty after trim, length ≤ 80 (store original, reject if trimmed empty).
  const label = parsed["label"];
  if (typeof label !== "string" || label.trim().length === 0 || label.length > 80) return null;

  // icon: optional; if present must be string ≤ 8 chars.
  const icon = parsed["icon"];
  if (icon !== undefined) {
    if (typeof icon !== "string" || icon.length > 8) return null;
  }

  // action: required.
  const action = validateGearAction(parsed["action"]);
  if (action === null) return null;

  const result: PluginGearItem = { label, action };
  if (icon !== undefined) result.icon = icon;
  return result;
}

const VALID_TONES = new Set<unknown>(["neutral", "ok", "warn", "error", "info"]);

function validHeaderToggle(toggle: unknown): boolean {
  if (toggle === undefined) return true;
  if (!isPlainObject(toggle) || typeof toggle["value"] !== "boolean") return false;
  const param = toggle["param"];
  return (
    typeof param === "string" && VALID_FIELD_NAME.test(param) && validPostRoute(toggle["route"])
  );
}

function validHeaderStatus(status: unknown): boolean {
  if (status === undefined) return true;
  return (
    isPlainObject(status) &&
    typeof status["text"] === "string" &&
    (status["tone"] === undefined || VALID_TONES.has(status["tone"])) &&
    finiteOrAbsent(status["at"])
  );
}

function validHeader(header: unknown): boolean {
  if (header === undefined) return true;
  if (!isPlainObject(header) || !optionalType(header["description"], "string")) return false;
  const action = header["action"];
  return (
    validHeaderToggle(header["toggle"]) &&
    validHeaderStatus(header["status"]) &&
    (action === undefined || (isPlainObject(action) && validActionButtonProps(action)))
  );
}

/** One language of a view, against its own size and node budget. `locales` is checked by the
 *  caller and not counted here. */
function validSingleView(view: unknown): view is Record<string, unknown> {
  if (!isPlainObject(view)) return false;
  const own = JSON.stringify({ ...view, locales: undefined });
  if (Buffer.byteLength(own, "utf8") > MAX_BYTES) return false;
  if (view["schemaVersion"] !== 1) return false;
  if (typeof view["slot"] !== "string" || !VALID_SLOTS.has(view["slot"])) return false;
  if (!validHeader(view["header"])) return false;
  return validateNode(view["root"], 1, { fields: new Set(), sections: new Set(), nodes: 0 });
}

const MAX_LOCALES = 4;

function validLocales(locales: unknown): boolean {
  if (locales === undefined) return true;
  if (!isPlainObject(locales)) return false;
  const entries = Object.entries(locales);
  return (
    entries.length <= MAX_LOCALES &&
    entries.every(
      ([lang, view]) =>
        /^[a-z]{2}$/.test(lang) && validSingleView(view) && view["locales"] === undefined,
    )
  );
}

/** Validate and normalize a plugin-authored UI view descriptor.
 *  Returns the re-parsed (normalized) PluginUIView on success, or null if invalid.
 *  NEVER throws — invalid publishUI calls are dropped fail-open. */
export function validatePluginUIView(view: unknown): PluginUIView | null {
  // Serializability via JSON.stringify: catches cycles/BigInt (they throw).
  // Functions/undefined/symbols are silently stripped; the stored view is the
  // re-parsed form so those props are dropped, not rejected.
  let parsed: unknown;
  try {
    const raw = JSON.stringify(view);
    if (raw === undefined) return null;
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return validSingleView(parsed) && validLocales(parsed["locales"])
    ? (parsed as unknown as PluginUIView)
    : null;
}
