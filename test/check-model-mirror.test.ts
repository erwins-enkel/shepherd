import { test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MIRRORED_CONSTANTS,
  NATIVE_MIRRORED,
  compareAndroidMirror,
  compareMirror,
  compareNativeMirror,
  extractArrayLiteral,
  extractKotlinListLiteral,
  extractSwiftArrayLiteral,
} from "../scripts/check-model-mirror.mjs";

// Resolved from this file, never process.cwd(), so the live-tree case below behaves
// identically under `bun test ./test` and a single-file invocation.
const ROOT = join(import.meta.dir, "..");

/** A minimal `const NAME = [...] as const;` source, the shape both real files use. */
function src(name: string, elements: string[]): string {
  const body = elements.map((e) => `  "${e}",`).join("\n");
  return `export const ${name} = [\n${body}\n] as const;\n`;
}

/** A minimal Swift `static let name = [...]` source, the ComposeRunConfig.swift shape. */
function swift(name: string, elements: string[]): string {
  return `    static let ${name} = [${elements.map((e) => `"${e}"`).join(", ")}]\n`;
}

/** A minimal Kotlin `val name = listOf(...)` source, the RunConfig.kt shape. */
function kotlin(name: string, elements: string[]): string {
  return `    val ${name} =\n        listOf(\n${elements.map((e) => `            "${e}",\n`).join("")}        )\n`;
}

// ── extractArrayLiteral ──────────────────────────────────────────────────────

test("parses a multi-line exported literal", () => {
  expect(extractArrayLiteral(src("CODEX_MODELS", ["gpt-5", "o3"]), "CODEX_MODELS")).toEqual([
    "gpt-5",
    "o3",
  ]);
});

test("parses a NON-exported const (the CLAUDE_MODELS shape)", () => {
  const source = `const CLAUDE_MODELS = [\n  "opus",\n  "haiku",\n] as const;\n`;
  expect(extractArrayLiteral(source, "CLAUDE_MODELS")).toEqual(["opus", "haiku"]);
});

test("parses a single-line literal (the EFFORTS shape)", () => {
  const source = `export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;\n`;
  expect(extractArrayLiteral(source, "EFFORTS")).toEqual(["low", "medium", "high", "xhigh", "max"]);
});

test("keeps an element containing `]` intact instead of truncating there", () => {
  // A naive "up to the first ]" scan would stop inside "opus[1m]" and drop the rest.
  const elements = ["fable", "opus", "opus[1m]", "claude-opus-5[1m]", "sonnet[1m]", "haiku"];
  expect(extractArrayLiteral(src("CLAUDE_MODELS", elements), "CLAUDE_MODELS")).toEqual(elements);
});

test("does NOT run past an array that lacks `as const` into the next literal", () => {
  // The PREMIUM_MODELS shape (plain `];`) already exists in ui/src/lib/types.ts. An
  // `] as const`-anchored scan would swallow the following array's elements — which
  // in src/types.ts would mean CLAUDE_MODELS absorbing the effort tiers.
  const source =
    `export const CLAUDE_MODELS: readonly string[] = [\n  "opus",\n  "haiku",\n];\n\n` +
    `export const EFFORTS = ["low", "medium", "high"] as const;\n`;
  expect(extractArrayLiteral(source, "CLAUDE_MODELS")).toEqual(["opus", "haiku"]);
  expect(extractArrayLiteral(source, "EFFORTS")).toEqual(["low", "medium", "high"]);
});

test("ignores a doc comment naming the constant ABOVE the declaration", () => {
  // ui/src/lib/types.ts's real shape: the comment above CLAUDE_MODELS names it, and
  // carries a decoy bracketed list plus an `=` and an apostrophe.
  const source =
    `/** Selectable aliases. Mirrors src/types.ts CLAUDE_MODELS — don't diverge;\n` +
    ` *  ["decoy", "values"] here must be ignored. "default" = no flag. */\n` +
    `const CLAUDE_MODELS = [\n  "opus",\n  "haiku",\n] as const;\n`;
  expect(extractArrayLiteral(source, "CLAUDE_MODELS")).toEqual(["opus", "haiku"]);
});

test("ignores a comment naming the constant BELOW the declaration", () => {
  // src/types.ts's real shape: the CODEX_MODEL_RE comment names CODEX_MODELS after it.
  const source =
    `export const CODEX_MODELS = [\n  "gpt-5",\n  "o3",\n] as const;\n\n` +
    `/** …the installed CLI may learn names before the curated CODEX_MODELS list does. */\n` +
    `export const CODEX_MODEL_RE = /^[A-Za-z0-9]$/;\n`;
  expect(extractArrayLiteral(source, "CODEX_MODELS")).toEqual(["gpt-5", "o3"]);
});

test("ignores quoted strings and brackets inside a comment in the array body", () => {
  const source =
    `export const EFFORTS = [\n` +
    `  "low",\n` +
    `  // "ghost" and ["more", "ghosts"] — don't pick these up\n` +
    `  /* "block-ghost" */\n` +
    `  "high",\n` +
    `] as const;\n`;
  expect(extractArrayLiteral(source, "EFFORTS")).toEqual(["low", "high"]);
});

test("does not match a longer constant sharing the prefix", () => {
  const source = `export const CLAUDE_MODELS_LEGACY = ["opus"] as const;\n`;
  expect(extractArrayLiteral(source, "CLAUDE_MODELS")).toBeNull();
});

test("returns null for an absent, unterminated, or element-less literal", () => {
  expect(extractArrayLiteral(`export const OTHER = ["x"] as const;\n`, "EFFORTS")).toBeNull();
  expect(extractArrayLiteral(`export const EFFORTS = [\n  "low",\n`, "EFFORTS")).toBeNull();
  expect(extractArrayLiteral(`export const EFFORTS = [] as const;\n`, "EFFORTS")).toBeNull();
  // Shape changed to identifiers instead of string literals → unparseable, not empty.
  expect(
    extractArrayLiteral(`export const EFFORTS = [LOW, HIGH] as const;\n`, "EFFORTS"),
  ).toBeNull();
});

// ── compareMirror ────────────────────────────────────────────────────────────

/** Both sides of a synthetic mirror, so each case varies only what it tests. */
function pair(server: string[], ui: string[] = server): [string, string] {
  return [src("CLAUDE_MODELS", server), src("CLAUDE_MODELS", ui)];
}

const ONLY_CLAUDE = ["CLAUDE_MODELS"];

test("identical lists → ok with no deltas", () => {
  const [s, u] = pair(["opus", "haiku"]);
  expect(compareMirror(s, u, ONLY_CLAUDE)).toEqual({ ok: true, deltas: [] });
});

test("element added to the UI side only → onlyInUi names it", () => {
  const [s, u] = pair(["opus", "haiku"], ["opus", "claude-opus-5", "haiku"]);
  const { ok, deltas } = compareMirror(s, u, ONLY_CLAUDE);
  expect(ok).toBe(false);
  expect(deltas).toHaveLength(1);
  expect(deltas[0]!.constant).toBe("CLAUDE_MODELS");
  expect(deltas[0]!.onlyInUi).toEqual(["claude-opus-5"]);
  expect(deltas[0]!.onlyInServer).toEqual([]);
  expect(deltas[0]!.orderMismatch).toBe(false);
  expect(deltas[0]!.missingIn).toEqual([]);
});

test("element added to the server side only → onlyInServer names it", () => {
  const [s, u] = pair(["opus", "claude-opus-5", "haiku"], ["opus", "haiku"]);
  const { ok, deltas } = compareMirror(s, u, ONLY_CLAUDE);
  expect(ok).toBe(false);
  expect(deltas[0]!.onlyInServer).toEqual(["claude-opus-5"]);
  expect(deltas[0]!.onlyInUi).toEqual([]);
});

test("same elements, reordered → orderMismatch with both sides clean", () => {
  const [s, u] = pair(["opus", "haiku"], ["haiku", "opus"]);
  const { ok, deltas } = compareMirror(s, u, ONLY_CLAUDE);
  expect(ok).toBe(false);
  expect(deltas[0]!.orderMismatch).toBe(true);
  expect(deltas[0]!.onlyInServer).toEqual([]);
  expect(deltas[0]!.onlyInUi).toEqual([]);
});

test("literal unparseable on ONE side → missingIn names that side, not a skip", () => {
  const [s] = pair(["opus", "haiku"]);
  const renamedUi = src("CLAUDE_MODEL_ALIASES", ["opus", "haiku"]);

  const ui = compareMirror(s, renamedUi, ONLY_CLAUDE);
  expect(ui.ok).toBe(false);
  expect(ui.deltas[0]!.missingIn).toEqual(["ui"]);

  const server = compareMirror(renamedUi, s, ONLY_CLAUDE);
  expect(server.ok).toBe(false);
  expect(server.deltas[0]!.missingIn).toEqual(["server"]);
});

test("literal absent on BOTH sides → fails closed, never a vacuous match", () => {
  const empty = `export const SOMETHING_ELSE = ["x"] as const;\n`;
  const { ok, deltas } = compareMirror(empty, empty, ONLY_CLAUDE);
  expect(ok).toBe(false);
  expect(deltas[0]!.missingIn).toEqual(["server", "ui"]);
});

test("reports every diverged constant, not just the first", () => {
  const server = `${src("CLAUDE_MODELS", ["opus"])}\n${src("EFFORTS", ["low", "high"])}`;
  const ui = `${src("CLAUDE_MODELS", ["opus", "haiku"])}\n${src("EFFORTS", ["high", "low"])}`;
  const { deltas } = compareMirror(server, ui, ["CLAUDE_MODELS", "EFFORTS"]);
  expect(deltas.map((d) => d.constant)).toEqual(["CLAUDE_MODELS", "EFFORTS"]);
  expect(deltas[0]!.onlyInUi).toEqual(["haiku"]);
  expect(deltas[1]!.orderMismatch).toBe(true);
});

// ── Swift native mirror ──────────────────────────────────────────────────────

test("extractSwiftArrayLiteral parses a multi-line literal with `]` inside elements", () => {
  const source = `    static let claudeModels = ["fable", "opus[1m]",\n        "sonnet[1m]", "haiku"] // trailing\n`;
  expect(extractSwiftArrayLiteral(source, "claudeModels")).toEqual([
    "fable",
    "opus[1m]",
    "sonnet[1m]",
    "haiku",
  ]);
});

test("extractSwiftArrayLiteral: absent, prefix-sharing, unterminated or empty → null", () => {
  expect(extractSwiftArrayLiteral(swift("codexModels", ["o3"]), "claudeModels")).toBeNull();
  expect(extractSwiftArrayLiteral(swift("claudeModelsExtra", ["x"]), "claudeModels")).toBeNull();
  expect(extractSwiftArrayLiteral(`static let efforts = ["low",\n`, "efforts")).toBeNull();
  expect(extractSwiftArrayLiteral(`static let efforts: [String] = []\n`, "efforts")).toBeNull();
});

const ONLY_CLAUDE_NATIVE = { CLAUDE_MODELS: "claudeModels" };

test("native mirror: identical lists → ok", () => {
  const server = src("CLAUDE_MODELS", ["opus", "opus[1m]", "haiku"]);
  const native = swift("claudeModels", ["opus", "opus[1m]", "haiku"]);
  expect(compareNativeMirror(server, native, ONLY_CLAUDE_NATIVE)).toEqual({ ok: true, deltas: [] });
});

test("native mirror: server-only model (the #2450 drift) → onlyInServer names it", () => {
  const server = src("CLAUDE_MODELS", ["opus", "claude-opus-5-5", "haiku"]);
  const native = swift("claudeModels", ["opus", "haiku"]);
  const { ok, deltas } = compareNativeMirror(server, native, ONLY_CLAUDE_NATIVE);
  expect(ok).toBe(false);
  expect(deltas[0]!.onlyInServer).toEqual(["claude-opus-5-5"]);
  expect(deltas[0]!.onlyInNative).toEqual([]);
});

test("native mirror: native-only model and reorder are both reported", () => {
  const server = `${src("CLAUDE_MODELS", ["opus"])}${src("EFFORTS", ["low", "high"])}`;
  const native = `${swift("claudeModels", ["opus", "haiku"])}${swift("efforts", ["high", "low"])}`;
  const { deltas } = compareNativeMirror(server, native, {
    CLAUDE_MODELS: "claudeModels",
    EFFORTS: "efforts",
  });
  expect(deltas.map((d) => d.constant)).toEqual(["CLAUDE_MODELS", "EFFORTS"]);
  expect(deltas[0]!.onlyInNative).toEqual(["haiku"]);
  expect(deltas[1]!.orderMismatch).toBe(true);
});

test("native mirror: unparseable Swift side fails closed with missingIn native", () => {
  const server = src("CLAUDE_MODELS", ["opus"]);
  const { ok, deltas } = compareNativeMirror(server, swift("other", ["opus"]), ONLY_CLAUDE_NATIVE);
  expect(ok).toBe(false);
  expect(deltas[0]!.missingIn).toEqual(["native"]);
});

// ── Kotlin Android mirror ────────────────────────────────────────────────────

test("extractKotlinListLiteral keeps brackets inside elements; absent, unterminated, empty → null", () => {
  const elements = ["opus[1m]", "odd)", "haiku"];
  expect(extractKotlinListLiteral(kotlin("claudeModels", elements), "claudeModels")).toEqual(
    elements,
  );
  expect(extractKotlinListLiteral(kotlin("claudeModelsExtra", ["x"]), "claudeModels")).toBeNull();
  expect(extractKotlinListLiteral(`val efforts = listOf("low",\n`, "efforts")).toBeNull();
  expect(extractKotlinListLiteral(`val efforts = listOf()\n`, "efforts")).toBeNull();
});

test("android mirror: missing, extra and reordered models are reported", () => {
  const server = `${src("CLAUDE_MODELS", ["opus", "haiku"])}${src("EFFORTS", ["low", "high"])}`;
  const app = `${kotlin("claudeModels", ["opus", "o3"])}${kotlin("efforts", ["high", "low"])}`;
  const names = { CLAUDE_MODELS: "claudeModels", EFFORTS: "efforts" };
  const { ok, deltas } = compareAndroidMirror(server, app, names);
  expect(ok).toBe(false);
  expect(deltas[0]).toMatchObject({ onlyInServer: ["haiku"], onlyInAndroid: ["o3"] });
  expect(deltas[1]!.orderMismatch).toBe(true);
  expect(compareAndroidMirror(server, "", names).deltas[0]!.missingIn).toEqual(["android"]);
});

// ── the CLI entry point ──────────────────────────────────────────────────────
//
// Both cases below exercise the main guard, whose two failure modes are
// indistinguishable from success by exit code alone: if the guard is wrong the CLI
// block never runs and the process exits 0 having compared NOTHING. So each case
// plants DIVERGENT halves and asserts exit 1 — only a CLI that genuinely ran can
// produce that. `realpathSync(mkdtempSync(...))` keeps the temp root free of symlink
// components so each case isolates the one thing it names (macOS `os.tmpdir()` is
// `/var/folders/…` → `/private/var/folders/…`, which would otherwise make the
// spaced-path case fail for the *symlink* reason and read as the wrong bug).

/** Build a throwaway checkout at `dir` with a copy of the gate + divergent halves. */
function fakeCheckout(dir: string): string {
  const nativeDir = join("native", "Sources", "ShepherdAppCore", "Compose");
  const androidDir = join("android/app/src/main/kotlin/run/shepherd/android/task");
  for (const d of ["scripts", "src", join("ui", "src", "lib"), nativeDir, androidDir]) {
    mkdirSync(join(dir, d), { recursive: true });
  }
  const script = join(dir, "scripts", "check-model-mirror.mjs");
  copyFileSync(join(ROOT, "scripts", "check-model-mirror.mjs"), script);
  const halves = (claude: string[]) =>
    src("CLAUDE_MODELS", claude) + src("CODEX_MODELS", ["gpt-5"]) + src("EFFORTS", ["low"]);
  writeFileSync(join(dir, "src", "types.ts"), halves(["opus"]));
  writeFileSync(join(dir, "ui", "src", "lib", "types.ts"), halves(["opus", "haiku"]));
  writeFileSync(
    join(dir, nativeDir, "ComposeRunConfig.swift"),
    swift("claudeModels", ["opus"]) + swift("codexModels", ["gpt-5"]) + swift("efforts", ["low"]),
  );
  writeFileSync(
    join(dir, androidDir, "RunConfig.kt"),
    kotlin("claudeModels", ["opus"]) +
      kotlin("codexModels", ["gpt-5"]) +
      kotlin("efforts", ["low"]),
  );
  return script;
}

/** Run the copied gate and assert it really executed and reported the divergence. */
function expectGateFailed(script: string) {
  const r = spawnSync("node", [script], { encoding: "utf8" });
  expect(r.status).toBe(1); // 0 would mean the CLI block never ran
  expect(`${r.stdout}${r.stderr}`).toContain("haiku");
}

test("the CLI runs (and fails) from a checkout path containing a space", () => {
  // Guards the percent-encoding trap: import.meta.url encodes the space as %20, so a
  // `file://` + argv[1] concat comparison is false and the CLI is skipped.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "shepherd model mirror ")));
  expect(dir).toContain(" "); // the whole point of the case
  try {
    expectGateFailed(fakeCheckout(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the CLI runs (and fails) when reached through a SYMLINKED path component", () => {
  // Guards the realpath trap: Node realpath-resolves the entry module behind
  // import.meta.url but leaves argv[1] merely path.resolve'd, so without
  // realpathSync(argv[1]) the comparison is false and the CLI is skipped.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "shepherd-mm-symlink-")));
  try {
    const real = join(root, "real");
    mkdirSync(real, { recursive: true });
    const script = fakeCheckout(real);
    const link = join(root, "link");
    symlinkSync(real, link);
    // Same file, reached via the symlink — argv[1] keeps "link", import.meta.url "real".
    expect(realpathSync(join(link, "scripts", "check-model-mirror.mjs"))).toBe(script);
    expectGateFailed(join(link, "scripts", "check-model-mirror.mjs"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── the live tree ────────────────────────────────────────────────────────────

test("the real src/types.ts and ui/src/lib/types.ts are in sync", () => {
  const server = readFileSync(join(ROOT, "src", "types.ts"), "utf8");
  const ui = readFileSync(join(ROOT, "ui", "src", "lib", "types.ts"), "utf8");
  expect(compareMirror(server, ui)).toEqual({ ok: true, deltas: [] });
});

test("every mirrored constant actually parses out of both real files", () => {
  // Guards against the parser silently under-matching after a future reformat —
  // without this, `compareMirror` above could pass on two nulls it never saw.
  const server = readFileSync(join(ROOT, "src", "types.ts"), "utf8");
  const ui = readFileSync(join(ROOT, "ui", "src", "lib", "types.ts"), "utf8");
  expect(MIRRORED_CONSTANTS).toEqual(["CLAUDE_MODELS", "CODEX_MODELS", "EFFORTS"]);
  for (const constant of MIRRORED_CONSTANTS) {
    expect(extractArrayLiteral(server, constant)?.length).toBeGreaterThan(0);
    expect(extractArrayLiteral(ui, constant)?.length).toBeGreaterThan(0);
  }
});

test("the real src/types.ts and native ComposeRunConfig.swift are in sync", () => {
  const server = readFileSync(join(ROOT, "src", "types.ts"), "utf8");
  const native = readFileSync(
    join(ROOT, "native", "Sources", "ShepherdAppCore", "Compose", "ComposeRunConfig.swift"),
    "utf8",
  );
  expect(Object.keys(NATIVE_MIRRORED)).toEqual(MIRRORED_CONSTANTS);
  for (const name of Object.values(NATIVE_MIRRORED)) {
    expect(extractSwiftArrayLiteral(native, name)?.length).toBeGreaterThan(0);
  }
  expect(compareNativeMirror(server, native)).toEqual({ ok: true, deltas: [] });
});

test("the real src/types.ts and Android RunConfig.kt are in sync", () => {
  const server = readFileSync(join(ROOT, "src", "types.ts"), "utf8");
  const app = readFileSync(
    join(ROOT, "android/app/src/main/kotlin/run/shepherd/android/task/RunConfig.kt"),
    "utf8",
  );
  expect(compareAndroidMirror(server, app)).toEqual({ ok: true, deltas: [] });
});
