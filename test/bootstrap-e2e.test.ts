/**
 * #3112 end to end: an empty New Project walks every bootstrap phase through the real server,
 * store and greenfield scan — P1+P2 merge → P3 merge → P4 epic approve → exit — and the drain gate
 * falls. Sessions and merges are simulated at the store; everything else is the production path.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bootstrapMissing } from "../src/bootstrap";
import { config } from "../src/config";
import { EventHub } from "../src/events";
import type { ForgeRun, GitForge } from "../src/forge/types";
import { GreenfieldService } from "../src/greenfield";
import { PYTHON_PRE_PUSH_STEPS, PYTHON_VERIFY_STEPS } from "../src/readiness";
import { makeApp, type AppDeps } from "../src/server";
import { SessionStore } from "../src/store";

const name = `bootstrap-e2e-${process.pid}-${Date.now()}`;
const dir = join(config.repoRoot, name);
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fakeForge(): GitForge {
  let next = 100;
  return {
    kind: "github",
    createIssue: async ({ title }: { title: string }) => ({
      number: next,
      url: `https://example.test/issues/${next++}`,
      title,
    }),
    listSubIssues: async () => [],
    listBlockedBy: async () => [],
    addSubIssue: async () => {},
    addBlockedBy: async () => {},
  } as unknown as GitForge;
}

/** The P1+P2 PR's content: pinned stack, scaffold, hooks, CI, dead-code audit (forge-free). */
function landScaffold() {
  const write = (rel: string, body: string) => {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), body);
  };
  write(
    "package.json",
    JSON.stringify({
      name,
      packageManager: "bun@1.3.0",
      devDependencies: { husky: "9", fallow: "2" },
    }),
  );
  write("CLAUDE.md", "# Rules\n\n## Pinned stack\n\n- svelte 5\n");
  write(".husky/pre-push", "bun run test");
  write(".github/workflows/ci.yml", "on: push");
}

test("an empty project runs every bootstrap phase and the drain gate falls", async () => {
  const store = new SessionStore(":memory:");
  const events = new EventHub();
  const greenfield = new GreenfieldService({
    store,
    resolveForge: () => null,
    pull: async () => null,
  });
  const advances: number[] = [];
  const deps = {
    store,
    events,
    service: { reply: () => true },
    resolveForge: () => fakeForge(),
    greenfield,
    onBootstrapAdvance: (_: string, phase: number) => advances.push(phase),
    drain: {
      buildEpic: async (repoPath: string, run: { parentIssueNumber: number }) => ({
        repoPath,
        parentIssueNumber: run.parentIssueNumber,
        children: [],
        run,
      }),
      tick: async () => {},
    },
  } as unknown as AppDeps;
  const app = makeApp(deps);
  const req = (method: string, path: string, body?: BodyInit, json = true) =>
    app.fetch(
      new Request(`http://x${path}`, {
        method,
        headers: json ? { "content-type": "application/json" } : {},
        body,
      }),
    );
  const view = async () =>
    (await (await req("GET", `/api/repo-bootstrap?repo=${encodeURIComponent(dir)}`)).json()) as {
      state: string;
      phase: number;
      next: { kind: string; phase: number } | null;
    };
  const session = (extra: Record<string, unknown>) =>
    store.create({
      name: "s",
      prompt: "p",
      repoPath: dir,
      baseBranch: "main",
      branch: "b",
      worktreePath: dir,
      isolated: false,
      herdrSession: "h",
      herdrAgentId: `a-${Math.random()}`,
      ...extra,
    });
  const merge = async (phase: 1 | 3) => {
    const s = session({ bootstrapPhase: phase });
    store.archive(s.id, "merged");
    await greenfield.onMerged(dir, phase);
  };

  // New Project with the bootstrap kickoff: the PRD lands in the initial commit, the repo is P1.
  const fd = new FormData();
  fd.append("project", JSON.stringify({ name, idea: "", createRemote: false }));
  fd.append("prd", new File(["# PRD"], "prd.md"));
  expect((await req("POST", "/api/projects", fd, false)).status).toBe(201);
  expect(await view()).toMatchObject({ state: "active", phase: 1, next: { kind: "bootstrap" } });

  // P1+P2: the bootstrap session's PR merges with the scaffold.
  landScaffold();
  await merge(1);
  expect(await view()).toMatchObject({ phase: 3, next: { kind: "bootstrap", phase: 3 } });

  // P3: the gap-sweep PR merges.
  await merge(3);
  expect(await view()).toMatchObject({ phase: 4, next: { kind: "epic" } });
  expect(bootstrapMissing(store.getRepoBootstrap(dir), greenfield.mustHavesMissing(dir))).toEqual([
    "P4",
  ]);

  // P4: the backlog epic is approved — its issues are created.
  const epic = session({ epicAuthoring: true });
  const draft = {
    parent: { title: "M0", body: "b", acceptanceCriteria: [], nonGoals: [] },
    children: [{ key: "c1", title: "Shell", body: "", acceptanceCriteria: [], blockedBy: [] }],
  };
  expect(
    (await req("PUT", `/api/sessions/${epic.id}/epic-draft`, JSON.stringify(draft))).status,
  ).toBe(200);
  expect(
    (
      await req(
        "POST",
        `/api/sessions/${epic.id}/epic-draft/approve`,
        JSON.stringify({ revision: 1 }),
      )
    ).status,
  ).toBe(200);
  expect(advances).toEqual([5]);

  // Exit: the re-scan finds every must-have green → done, the drain hold is gone.
  await greenfield.refresh(dir);
  expect(store.getRepoBootstrap(dir).state).toBe("done");
  expect(
    bootstrapMissing(store.getRepoBootstrap(dir), greenfield.mustHavesMissing(dir)),
  ).toBeNull();
  expect((await view()).next).toBeNull();
});

/** #4415: the P1+P2 PR of a Python project — uv/ruff/ty/pytest/vulture/prek scaffold, no package.json. */
function landPythonScaffold() {
  const write = (rel: string, body: string) => {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), body);
  };
  const steps = PYTHON_VERIFY_STEPS;
  write("pyproject.toml", `[project]\nname = "app"\nrequires-python = ">=3.14"\n`);
  write(".python-version", "3.14.2\n");
  write("CLAUDE.md", "# Rules\n\n## Pinned stack\n\n- Use CPython `3.14.2`\n");
  write(
    ".pre-commit-config.yaml",
    `default_install_hook_types: [pre-commit, pre-push]\nrepos:\n  - repo: local\n    hooks:\n${PYTHON_PRE_PUSH_STEPS.map((c, i) => `      - id: s${i}\n        entry: ${c}\n        stages: [pre-push]`).join("\n")}\n`,
  );
  write(
    ".github/workflows/ci.yml",
    `jobs:\n  quality:\n    steps:\n${steps.map((c) => `      - run: ${c}`).join("\n")}\n`,
  );
  write("tests/test_app.py", "def test_ok():\n    assert True\n");
}

test("a Python scaffold satisfies the greenfield must-haves; P1+P2 advances only on green CI", async () => {
  const store = new SessionStore(":memory:");
  const run = (headSha: string, conclusion: string): ForgeRun => ({
    id: Math.random(),
    workflowName: "ci",
    workflowFile: "ci.yml",
    event: "push",
    status: "completed",
    conclusion,
    attempt: 1,
    headSha,
    createdAt: Date.now(),
    url: "u",
  });
  let runs: ForgeRun[] = [];
  const forge = {
    ...fakeForge(),
    isFork: false,
    mergeMethod: "squash",
    repoForgeSettings: async () => {
      throw new Error("not under test");
    },
    listDefaultBranchRuns: async () => runs,
  } as unknown as GitForge;
  const greenfield = new GreenfieldService({
    store,
    resolveForge: () => forge,
    pull: async () => "head1",
  });
  const app = makeApp({
    store,
    events: new EventHub(),
    service: { reply: () => true },
    resolveForge: () => forge,
    greenfield,
  } as unknown as AppDeps);
  const fd = new FormData();
  fd.append("project", JSON.stringify({ name, idea: "", createRemote: false }));
  fd.append("prd", new File(["# PRD — a Python CLI"], "prd.md"));
  expect(
    (await app.fetch(new Request("http://x/api/projects", { method: "POST", body: fd }))).status,
  ).toBe(201);
  expect(store.getRepoBootstrap(dir)).toMatchObject({ state: "active", phase: 1 });

  // P1+P2: the Python scaffold merges; the advance waits for the merged head's CI.
  landPythonScaffold();
  const s = store.create({
    name: "s",
    prompt: "p",
    repoPath: dir,
    baseBranch: "main",
    branch: "b",
    worktreePath: dir,
    isolated: false,
    herdrSession: "h",
    herdrAgentId: "a-py",
    bootstrapPhase: 1,
  });
  store.archive(s.id, "merged");
  await greenfield.onMerged(dir, 1, s.id);
  expect(store.getRepoBootstrap(dir).phase).toBe(1);
  expect(greenfield.ciHold(dir)).toBe("waiting");

  // Red CI on the merged head: still P1, scaffold_builds red.
  runs = [run("head1", "failure")];
  let report = await greenfield.refresh(dir);
  expect(store.getRepoBootstrap(dir).phase).toBe(1);
  expect(greenfield.ciHold(dir)).toBe("failed");
  expect(report.mustHavesMissing).toContain("scaffold_builds");

  // Green CI: the advance lands and every scaffold-derived must-have is green for python.
  runs = [run("head1", "success")];
  report = await greenfield.refresh(dir);
  expect(store.getRepoBootstrap(dir).phase).toBe(3);
  expect(report.ecosystem).toBe("python");
  const green = report.items.filter((i) => i.present).map((i) => i.id);
  for (const id of [
    "stack_pinned",
    "scaffold_builds",
    "ci_on_main",
    "hooks_pre_push",
    "dead_code_audit",
  ] as const)
    expect(green).toContain(id);
  expect(report.items.find((i) => i.id === "stack_pinned")?.evidence).toContain(".python-version");
  // Forge settings are the operator's (Readiness tab) — still held, so the gate stays closed.
  expect(report.mustHavesMissing).toEqual(["forge_settings"]);
});
