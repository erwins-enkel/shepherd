// Bootstrap task kind (#3109): pins from the resolver only, plan gate + autopilot off,
// autonomous downgraded, resume/relaunch keep the directive.
import { test, expect } from "bun:test";
import { SessionStore } from "../src/store";
import { SessionService, composeSystemPrompt } from "../src/service";
import { bootstrapDirective, bootstrapP3Directive } from "../src/bootstrap-directive";
import { ciTemplateCommands } from "../src/ci-template";
import { HouseStackUnresolvedError, type HouseStackResolution } from "../src/house-stack";
import { POSTGRES_APP_CONTRACT } from "../src/postgres-contract";

const RESOLVED: HouseStackResolution = {
  ok: true,
  resolvedAt: "2026-10-15T08:00:00.000Z",
  npm: [
    { name: "svelte", version: "9.4.2" },
    { name: "bun", version: "7.1.3" },
  ],
  crates: [],
  rustToolchain: "1.99.0",
  swift: [],
  swiftToolchain: null,
  pypi: [],
  pythonToolchain: null,
};

function deps(
  store: SessionStore,
  captured: { argv?: string[]; worktrees: number },
  resolution: HouseStackResolution = RESOLVED,
) {
  return {
    store,
    namer: async () => "boot",
    houseStackResolver: { resolve: async () => resolution },
    worktree: {
      ensureBaseRef: async () => {},
      branchExists: () => false,
      create: () => {
        captured.worktrees++;
        return { worktreePath: "/wt/boot", branch: "shepherd/boot", isolated: true };
      },
      remove: () => {},
      gitCommonDir: () => "/wt/boot/.git",
    } as any,
    herdr: {
      start: async (_n: string, _c: string, argv: string[]) => {
        captured.argv = argv;
        return { terminalId: "t1" };
      },
      listAsync: async () => [],
      stop: async () => {},
      send: () => {},
    } as any,
    detectBackend: () => "bwrap" as const,
    detectEgressBackend: () => "slirp4netns" as const,
  };
}

function sysPrompt(argv: string[]): string {
  return argv[argv.indexOf("--append-system-prompt") + 1]!;
}

const input = {
  repoPath: "/repo",
  baseBranch: "main",
  prompt: "bootstrap the app",
  model: null,
  images: [],
  bootstrap: true,
};

function repoWith(store: SessionStore, over: Record<string, unknown>) {
  store.setRepoConfig("/repo", { ...store.getRepoConfig("/repo"), ...over });
}

test("bootstrap spawn: directive carries the resolved pins, no plan gate/autopilot, keeps single-PR", async () => {
  const store = new SessionStore(":memory:");
  repoWith(store, { planGateEnabled: true, autopilotEnabled: true });
  const captured = { worktrees: 0 } as { argv?: string[]; worktrees: number };
  const svc = new SessionService(deps(store, captured) as any);
  const s = await svc.create({ ...input, autopilotEnabled: true });
  const sp = sysPrompt(captured.argv!);
  expect(sp).toContain("<bootstrap-directive>");
  expect(sp).toContain("`svelte@9`");
  expect(sp).toContain('"packageManager": "bun@7.1.3"');
  expect(sp).toContain('channel = "1.99.0"');
  expect(sp).not.toContain("<plan-gate-directive>");
  expect(sp).not.toContain("<autopilot-directive>");
  expect(s.planPhase).toBeNull();
  const row = store.get(s.id)!;
  expect(row.bootstrap).toBe(true);
  expect(row.autopilotEnabled).toBe(false);
  expect(store.getBootstrapStack(s.id)).toEqual(RESOLVED as any);
});

test("bootstrap spawn: an unresolved House Stack refuses the start before any worktree", async () => {
  const store = new SessionStore(":memory:");
  const captured = { worktrees: 0 } as { argv?: string[]; worktrees: number };
  const svc = new SessionService(
    deps(store, captured, {
      ok: false,
      errors: [{ ecosystem: "npm", name: "svelte", reason: "timed out" }],
    }) as any,
  );
  await expect(svc.create(input)).rejects.toBeInstanceOf(HouseStackUnresolvedError);
  expect(captured.worktrees).toBe(0);
  expect(captured.argv).toBeUndefined();
  expect(store.list()).toHaveLength(0);
});

test("bootstrap under an autonomous repo default is downgraded to standard", async () => {
  const store = new SessionStore(":memory:");
  repoWith(store, { sandboxProfile: "autonomous" });
  const captured = { worktrees: 0 } as { argv?: string[]; worktrees: number };
  const svc = new SessionService(deps(store, captured) as any);
  const s = await svc.create(input);
  expect(s.sandboxApplied).toBe("standard");
});

test("non-bootstrap spawn never consults the resolver", async () => {
  const store = new SessionStore(":memory:");
  const captured = { worktrees: 0 } as { argv?: string[]; worktrees: number };
  let calls = 0;
  const d = deps(store, captured);
  d.houseStackResolver = {
    resolve: async () => {
      calls++;
      return RESOLVED;
    },
  };
  const svc = new SessionService(d as any);
  const s = await svc.create({ ...input, bootstrap: false });
  expect(calls).toBe(0);
  expect(store.get(s.id)?.bootstrap).toBe(false);
  expect(sysPrompt(captured.argv!)).not.toContain("<bootstrap-directive>");
});

test("resume of a bootstrap session re-renders the persisted pins", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create({
    name: "x",
    prompt: "x",
    repoPath: "/r",
    baseBranch: "main",
    branch: "shepherd/x",
    worktreePath: "/wt/x",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_old",
    claudeSessionId: "abc-123",
    bootstrapStack: RESOLVED as Extract<HouseStackResolution, { ok: true }>,
  });
  store.update(s.id, { status: "done", lastState: "done" });
  const captured = { worktrees: 0 } as { argv?: string[]; worktrees: number };
  const svc = new SessionService({ ...deps(store, captured), transcriptExists: () => true } as any);
  await svc.resume(s.id);
  expect(captured.argv).toContain("--resume");
  const sp = sysPrompt(captured.argv!);
  expect(sp).toContain("<bootstrap-directive>");
  expect(sp).toContain("`svelte@9`");
});

test("relaunch keeps the bootstrap flag and re-resolves", async () => {
  const store = new SessionStore(":memory:");
  const captured = { worktrees: 0 } as { argv?: string[]; worktrees: number };
  let calls = 0;
  const d = deps(store, captured);
  d.houseStackResolver = {
    resolve: async () => {
      calls++;
      return RESOLVED;
    },
  };
  const svc = new SessionService(d as any);
  const s = await svc.create(input);
  const again = await svc.relaunch(s.id);
  expect(calls).toBe(2);
  expect(store.get(again.id)?.bootstrap).toBe(true);
});

test("bootstrap spawn on a repo at P3 runs the gap sweep without resolving (#3110)", async () => {
  const store = new SessionStore(":memory:");
  store.setRepoBootstrap("/repo", { state: "active", phase: 3 });
  const captured = { worktrees: 0 } as { argv?: string[]; worktrees: number };
  let calls = 0;
  const d = deps(store, captured);
  d.houseStackResolver = {
    resolve: async () => {
      calls++;
      return RESOLVED;
    },
  };
  const svc = new SessionService(d as any);
  const s = await svc.create(input);
  const sp = sysPrompt(captured.argv!);
  expect(sp).toContain("<bootstrap-directive>");
  expect(sp).toContain("phase P3");
  expect(sp).not.toContain("`svelte@9`");
  expect(calls).toBe(0);
  expect(store.get(s.id)?.bootstrap).toBe(true);
  expect(store.getBootstrapPhase(s.id)).toBe(3);
  expect(store.getBootstrapStack(s.id)).toBeNull();
});

test("bootstrap spawn on a repo before P3 stays P1+P2", async () => {
  const store = new SessionStore(":memory:");
  store.setRepoBootstrap("/repo", { state: "active", phase: 2 });
  const captured = { worktrees: 0 } as { argv?: string[]; worktrees: number };
  const svc = new SessionService(deps(store, captured) as any);
  const s = await svc.create(input);
  expect(sysPrompt(captured.argv!)).toContain("`svelte@9`");
  expect(store.getBootstrapPhase(s.id)).toBe(1);
});

test("resume of a P3 session re-renders the gap sweep", async () => {
  const store = new SessionStore(":memory:");
  const s = store.create({
    name: "x",
    prompt: "x",
    repoPath: "/r",
    baseBranch: "main",
    branch: "shepherd/x",
    worktreePath: "/wt/x",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "term_old",
    claudeSessionId: "abc-123",
    bootstrapPhase: 3,
  });
  store.update(s.id, { status: "done", lastState: "done" });
  const captured = { worktrees: 0 } as { argv?: string[]; worktrees: number };
  const svc = new SessionService({ ...deps(store, captured), transcriptExists: () => true } as any);
  await svc.resume(s.id);
  expect(sysPrompt(captured.argv!)).toContain("phase P3");
});

test("composeSystemPrompt: bootstrap outranks plan gate + autopilot but keeps the PR blocks", () => {
  const sp = composeSystemPrompt(true, {
    bootstrap: "BOOT",
    planGate: "interactive",
    toolGuard: false,
    agentSkills: false,
  });
  expect(sp).toContain("<bootstrap-directive>\nBOOT\n</bootstrap-directive>");
  expect(sp).not.toContain("<plan-gate-directive>");
  expect(sp).not.toContain("<autopilot-directive>");
  expect(sp).toContain("<single-pr-invariant>");
});

test("bootstrapDirective: every version comes from the resolution", () => {
  const text = bootstrapDirective({
    stack: RESOLVED as Extract<HouseStackResolution, { ok: true }>,
    agentProvider: "claude",
  });
  // Only the resolved versions (and their pinned majors) appear — nothing from memory.
  const versions = text.match(/\b\d+\.\d+\.\d+\b/g) ?? [];
  expect(new Set(versions)).toEqual(new Set(["9.4.2", "7.1.3", "1.99.0"]));
  expect(text).toContain("AskUserQuestion");
  expect(text).toContain("$ bun add -d husky");
  expect(text).toContain("rustup component add clippy");
  expect(text).toContain("## What the guardrails can't catch");
  expect(text).toContain("docs/decisions/0001-foundation.md");
});

test("bootstrapDirective: workflows are actionlinted and CI must really run (#3410)", () => {
  const text = bootstrapDirective({
    stack: RESOLVED as Extract<HouseStackResolution, { ok: true }>,
    agentProvider: "claude",
  });
  expect(text).toContain(
    "actionlint on `.github/workflows/` in the `quality` job AND the pre-push",
  );
  expect(text).toContain("end-to-end suites run in CI, never in the hook");
  expect(text).toContain("fix every finding before you push");
  expect(text).toContain("A run with 0 jobs");
  expect(text).toContain('"workflow file issue"');
  expect(text).toContain("is NOT green");
  expect(text).toContain("`self_status` shows no checks for your pushed head");
});

test("bootstrapDirective: CI is copied from the template, for every stack, never written", () => {
  const RESOLVED_STACK = RESOLVED as Extract<HouseStackResolution, { ok: true }>;
  const text = bootstrapDirective({
    stack: {
      ...RESOLVED_STACK,
      swift: [{ name: "apple/swift-nio", version: "2.70.1" }],
      swiftToolchain: "6.4.2",
      pypi: [{ name: "pytest", version: "9.0.2" }],
      pythonToolchain: "3.14.2",
    },
    agentProvider: "codex",
  });
  // The printed commands are the ones test/ci-template.test.ts runs.
  const block = ciTemplateCommands({ db: true })
    .map((c) => `    ${c}`)
    .join("\n");
  expect(text.split(block)).toHaveLength(2);
  expect(text).toContain(
    `    ${ciTemplateCommands({ db: false }).find((c) => c.startsWith("sed "))}`,
  );
  // No checklist entry asks for a second, hand-written version of a copied file.
  expect(text).not.toContain("Create `.github/workflows/");
  expect(text).not.toContain("osv-scanner-reusable");
  const fills = text.match(/is the copied template\. Fill its static steps.*/g) ?? [];
  expect(fills).toHaveLength(4);
  for (const command of ["type check", "`cargo test`", "`swift test`", "`uv run pytest`"])
    expect(fills.some((f) => f.includes(command))).toBe(true);
});

test("bootstrapDirective: the template follows the session's base branch", () => {
  const at = (baseBranch?: string) =>
    bootstrapDirective({
      stack: RESOLVED as Extract<HouseStackResolution, { ok: true }>,
      agentProvider: "claude",
      baseBranch,
    });
  expect(at("trunk")).toContain(ciTemplateCommands({ db: true, branch: "trunk" })[4]!);
  expect(at("main")).toBe(at());
});

test("bootstrapDirective: web-UI scaffolds ship head metadata, not as a must-have", () => {
  const text = bootstrapDirective({
    stack: RESOLVED as Extract<HouseStackResolution, { ok: true }>,
    agentProvider: "claude",
  });
  expect(text).toContain("When the PRD describes a web UI: a favicon set from the logo/mark");
  expect(text).toContain("never invented; if the design has no mark, use AskUserQuestion");
  expect(text).toContain("`favicon.svg`, a PNG fallback and `apple-touch-icon`");
  expect(text).toContain("`theme-color` for light AND dark");
  expect(text).toContain("it must not survive into the scaffold");
  expect(text).toContain(
    "ONE default Open Graph/Twitter card (og:title, og:description, og:image)",
  );
  expect(text).toContain("og:image must be an absolute URL");
  expect(text).toContain("public-origin variable (e.g. `PUBLIC_ORIGIN`) to the env schema");
  const mustHaves = text.split("\n").find((l) => l.includes("Readiness greenfield must-haves"));
  expect(mustHaves).toBeDefined();
  expect(mustHaves).not.toMatch(/favicon|og:|Open Graph|theme-color/i);
  const codex = bootstrapDirective({
    stack: RESOLVED as Extract<HouseStackResolution, { ok: true }>,
    agentProvider: "codex",
  });
  expect(codex).toContain("if the design has no mark, use the interactive question instructions");
});

test("bootstrapDirective: codex uses the interactive question instructions; a missing stack fails closed", () => {
  const codex = bootstrapDirective({
    stack: RESOLVED as Extract<HouseStackResolution, { ok: true }>,
    agentProvider: "codex",
  });
  expect(codex).not.toContain("AskUserQuestion");
  const none = bootstrapDirective({ stack: null, agentProvider: "claude" });
  expect(none).toContain("relaunch the task");
  expect(none).not.toMatch(/\d+\.\d+\.\d+/);
});

test("relaunch rejects a merged kind conflict, allows an explicit switch", async () => {
  const store = new SessionStore(":memory:");
  const captured = { worktrees: 0 } as { argv?: string[]; worktrees: number };
  const svc = new SessionService(deps(store, captured) as any);
  const boot = await svc.create(input);
  await expect(svc.relaunch(boot.id, undefined, { plain: true })).rejects.toThrow(
    /bootstrap cannot be combined/,
  );
  const research = await svc.create({ ...input, bootstrap: false, research: true });
  await expect(svc.relaunch(research.id, undefined, { bootstrap: true })).rejects.toThrow(
    /bootstrap cannot be combined/,
  );
  const switched = await svc.relaunch(research.id, undefined, { bootstrap: true, research: false });
  expect(store.get(switched.id)?.bootstrap).toBe(true);
  expect(store.get(switched.id)?.research).toBe(false);
});

test("bootstrapP3Directive: gap sweep, one numbered grill, no orphans, design optional", () => {
  const text = bootstrapP3Directive({ agentProvider: "claude" });
  expect(text).toContain("phase P3");
  expect(text).toContain("ONE numbered list");
  expect(text).toContain("Screens without a story, stories without a screen");
  expect(text).toContain("docs/decisions/0002-product-decisions.md");
  expect(text).toContain("## M0 candidates");
  expect(text).toContain("No orphans");
  expect(text).toContain("do NOT abort");
  expect(text).toContain("never ask one of those again");
  expect(text).toContain(
    "- Sharing/SEO: which pages are public, link previews (per-page or generated og images), " +
      "robots/indexing, sitemap.",
  );
  expect(text).not.toMatch(/\d+\.\d+\.\d+/);
  expect(bootstrapP3Directive({ agentProvider: "codex" })).not.toContain("ONE numbered list");
  expect(bootstrapP3Directive({ agentProvider: "codex" })).toContain(
    "use the interactive question instructions",
  );
});

test("bootstrapDirective: a Python stack carries pins, .python-version and the pytest gate", () => {
  const text = bootstrapDirective({
    stack: {
      ...(RESOLVED as Extract<HouseStackResolution, { ok: true }>),
      pypi: [
        { name: "pytest", version: "9.0.2" },
        { name: "ruff", version: "0.14.5" },
      ],
      pythonToolchain: "3.14.2",
    },
    agentProvider: "claude",
  });
  expect(text).toContain("Use PyPI package `pytest>=9.0.2,<10`");
  expect(text).toContain("Use CPython `3.14.2`");
  expect(text).toContain("and write `.python-version`:\n    3.14.2");
  expect(text).toContain('`requires-python = ">=3.14"`');
  expect(text).toContain("https://pypi.org/pypi/<pkg>/json");
  expect(text).toContain("Python (only when the project uses Python):");
  expect(text).toContain("$ uv add --dev pytest");
  // The explicit verify chain, in order, conditional on Python.
  const chain = [
    "uv sync --locked",
    "uv run ruff check",
    "uv run ruff format --check",
    "uv run ty check",
    "uv run pytest",
    "uv run vulture",
  ].map((c) => text.indexOf(`    $ ${c}`));
  expect(chain.every((i, n) => i > 0 && (n === 0 || i > chain[n - 1]!))).toBe(true);
  expect(text).toContain("When the project uses Python, a uv project");
  expect(text).toContain("exit 5 is red");
  expect(text).toContain("Apply only the pins for the ecosystems the PRD needs.");
});

test("bootstrapDirective: without Python in the stack there is no pytest duty", () => {
  const text = bootstrapDirective({
    stack: RESOLVED as Extract<HouseStackResolution, { ok: true }>,
    agentProvider: "claude",
  });
  expect(text).not.toContain("pytest");
  expect(text).not.toContain(".python-version");
  expect(text).not.toContain("uv run");
});

test("bootstrapDirective: a Swift stack carries its pins, .swift-version and checklist", () => {
  const text = bootstrapDirective({
    stack: {
      ...(RESOLVED as Extract<HouseStackResolution, { ok: true }>),
      swift: [{ name: "apple/swift-nio", version: "2.70.1" }],
      swiftToolchain: "6.4.2",
    },
    agentProvider: "claude",
  });
  expect(text).toContain("Use Swift package `apple/swift-nio`");
  expect(text).toContain("Use Swift toolchain `6.4.2`");
  expect(text).toContain("write `.swift-version`:\n    6.4.2");
  expect(text).toContain("Swift:\n    - A pre-push hook with CI's static checks");
  expect(text).toContain("git ls-remote --tags --refs");
});

test("bootstrapDirective: no Swift stack, no Swift checklist", () => {
  const text = bootstrapDirective({
    stack: RESOLVED as Extract<HouseStackResolution, { ok: true }>,
    agentProvider: "claude",
  });
  expect(text).not.toContain("Swift:\n");
  expect(text).not.toContain(".swift-version");
});

// #4232 follow-up: the Postgres app contract + the repo's availability, so P1/P3 never ask.
const STACK = RESOLVED as Extract<HouseStackResolution, { ok: true }>;
const PG_ON = { tool: true, globalEnabled: true, repoOn: true };

test("bootstrapDirective: Postgres access is decided and the contract goes into CLAUDE.md", () => {
  const text = bootstrapDirective({ stack: STACK, agentProvider: "claude", postgres: PG_ON });
  expect(text).toContain("Do not ask how the app reaches its database");
  expect(text).toContain("## Database (only when the project needs Postgres)");
  expect(text).toContain("VERBATIM into the project's CLAUDE.md under `## Database`");
  expect(text).toContain(POSTGRES_APP_CONTRACT.replace(/^/gm, "    "));
  expect(text).toContain("follow `<postgres-notice>`");
  expect(text).toContain("Run the migrations against it once to prove the seam.");
});

test("bootstrapDirective: Postgres status names the switch that is off", () => {
  const globalOff = bootstrapDirective({
    stack: STACK,
    agentProvider: "claude",
    postgres: { tool: false, globalEnabled: false, repoOn: true },
  });
  expect(globalOff).toContain("Postgres is OFF for this repo");
  expect(globalOff).toContain("Settings → Resources → Postgres → Run Postgres on demand");
  expect(globalOff).not.toContain("Repo settings → Agent → Postgres on request");
  expect(globalOff).not.toContain("<postgres-notice>");
  expect(globalOff).not.toContain("prove the seam");

  const repoOff = bootstrapDirective({
    stack: STACK,
    agentProvider: "claude",
    postgres: { tool: false, globalEnabled: true, repoOn: false },
  });
  expect(repoOff).toContain("Repo settings → Agent → Postgres on request");
  expect(repoOff).not.toContain("Run Postgres on demand");

  // No availability passed ⇒ fail-safe OFF wording naming both switches.
  const unknown = bootstrapDirective({ stack: STACK, agentProvider: "claude" });
  expect(unknown).toContain(
    "**Settings → Resources → Postgres → Run Postgres on demand** and " +
      "**Repo settings → Agent → Postgres on request**",
  );

  const noTool = bootstrapDirective({
    stack: STACK,
    agentProvider: "codex",
    postgres: { tool: false, globalEnabled: true, repoOn: true },
  });
  expect(noTool).toContain("this session has no `postgres_request` tool");
  expect(noTool).not.toContain("is OFF");
});

test("bootstrapP3Directive: Postgres access is never asked; a missing ## Database is added", () => {
  const text = bootstrapP3Directive({ agentProvider: "claude", postgres: PG_ON });
  expect(text).toContain("never ask how the app reaches its database");
  expect(text).toContain("If CLAUDE.md has no `## Database` section, add this one VERBATIM:");
  expect(text).toContain(POSTGRES_APP_CONTRACT.replace(/^/gm, "    "));
  expect(text).toContain("- CLAUDE.md `## Database`, when you added it above.");
  expect(text).toContain("follow `<postgres-notice>`");
  expect(bootstrapP3Directive({ agentProvider: "claude" })).toContain("Postgres is OFF");
});
