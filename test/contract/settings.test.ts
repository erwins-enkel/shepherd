import { configForge } from "../helpers/repo-config-forge";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import {
  bearer,
  collectEvents,
  coverage,
  login,
  mintToken,
  restoreAuth,
  startContractServer,
  validateEvent,
  validateResponse,
  withAuth,
  type ContractServer,
} from "./harness";
import { operationsForStream, eventsForStream } from "./stream-blocks";
import { config } from "../../src/config";
import { configRepo, git as configGit } from "../helpers/repo-config-git";
import { instanceIdentity } from "../../src/remote-instances/identity";
import { invalidateRepoConfigFile } from "../../src/repo-config-file";
import { DiagnosticsAcceptError } from "../../src/diagnostics";
import { firstRun } from "../../src/first-run";
import { diagnostic } from "./settings-fixtures";
import { generateKeyPairSync } from "node:crypto";
import { PushService, pushDeviceId } from "../../src/push";
import { ApnsSender, apnsEndpoint } from "../../src/apns";
import { ApnsSettings } from "../../src/apns-settings";
import { JudgeSettings } from "../../src/judge-settings";
import type { TypeSafeProbeResult } from "../../src/judge-typesafe";
import type { Judge } from "../../src/judge";
import { EntireConnection } from "../../src/entire-connection";
import { execGit } from "../../src/safe-git";
import { FAKE_SECRET, FAKE_SECRET_CREATED_AT, FakeEntire } from "../forge/fake-entire";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { AgentSecretStore } from "../../src/agent-secrets";
let s: ContractServer, token: string, cookie: string;
const OPS = operationsForStream("settings"),
  EVENTS = eventsForStream("settings");
async function request(
  method: string,
  template: string,
  status: number,
  body?: unknown,
  path = template,
  headers: Record<string, string> = bearer(token),
) {
  const res = await fetch(s.baseUrl + path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  expect(res.status, `${method} ${path}`).toBe(status);
  return await validateResponse(method, template, res);
}
beforeAll(async () => {
  await withAuth();
  s = startContractServer();
  cookie = await login(s);
  ({ token } = await mintToken(s, cookie, "settings contract"));
});
afterAll(() => {
  try {
    s?.stop();
  } finally {
    restoreAuth();
  }
});
test("slug repository settings contract covers local reads, writes, refresh and target failures", async () => {
  const r = configRepo(s.tmpRoot);
  const previousRoot = config.repoRoot;
  const previousResolver = s.deps.resolveForge;
  const self = instanceIdentity(s.deps.store).instanceId;
  const other = "11111111-1111-4111-8111-111111111111";
  const slug = "acme/contract-repo";
  const project = "/api/repo-config/project";
  const machine = "/api/repo-config/machine";
  const refresh = "/api/repo-config/refresh";
  const query = `?remoteSlug=${slug}&instanceId=${self}`;
  config.repoRoot = r.dir;
  s.deps.resolveForge = ((dir: string) =>
    dir === r.b ? { slug, isFork: false } : null) as typeof s.deps.resolveForge;
  try {
    const view = (await request("GET", project, 200, undefined, project + query)) as any;
    expect(view.referenceInstanceId).toBe(self);
    const inherited = view.machines.find((machine: any) => machine.instanceId === self).config
      .inheritedRunDefaults;
    const effort = inherited.effort === "low" ? "high" : "low";
    await request("GET", project, 400);
    await request("GET", project, 404, undefined, project + "?remoteSlug=unknown/repo");
    const roles = "/api/repo-config/roles";
    await request("GET", roles, 200, undefined, roles + query);
    await request("GET", roles, 400);
    await request("GET", roles, 404, undefined, roles + query.replace(self, other));
    await request("PUT", roles, 200, { reviewer: null, merger: null }, roles + query);
    await request("PUT", roles, 400, {}, roles + query);
    await request(
      "PUT",
      roles,
      404,
      { reviewer: null, merger: null },
      roles + query.replace(self, other),
    );
    await request("GET", machine, 200, undefined, machine + query);
    await request("GET", machine, 400);
    await request("GET", machine, 404, undefined, machine + query.replace(self, other));
    await request("PUT", machine, 200, { maxAuto: 4 }, machine + query);
    await request("PUT", machine, 400, { criticAllPrs: true }, machine + query);
    await request("PUT", machine, 404, { maxAuto: 4 }, machine + query.replace(self, other));
    const written = (await request(
      "PUT",
      project,
      200,
      { rules: { criticAllPrs: true, defaultEffort: effort }, leitrechner: self },
      project + query,
    )) as any;
    expect(written.leitrechner).toBe(self);
    const machineDefaults = (await request("GET", machine, 200, undefined, machine + query)) as any;
    expect(machineDefaults.resolvedRunDefaults.effort).toBe(effort);
    expect(machineDefaults.inheritedRunDefaults).toEqual(inherited);
    for (const [path, at] of [
      [project, project + query],
      ["/api/repo-config", `/api/repo-config?repo=${encodeURIComponent(r.b)}`],
    ]) {
      for (const leitrechner of [self, null]) {
        const leaderOnly = (await request("PUT", path!, 200, { leitrechner }, at)) as any;
        expect(leaderOnly.leitrechner).toBe(leitrechner);
      }
    }

    await request("PUT", project, 400, { rules: { sandboxProfile: "trusted" } }, project + query);
    await request(
      "PUT",
      project,
      404,
      { rules: { criticAllPrs: true } },
      project + query.replace(self, other),
    );
    await request(
      "PUT",
      project,
      422,
      { rules: { defaultModel: "claude-mythos-5-2" } },
      project + query,
    );
    await request("POST", refresh, 200, {}, refresh + query);
    await request("POST", refresh, 400, {});
    await request("POST", refresh, 404, {}, refresh + "?remoteSlug=unknown/repo");
    configGit(r.b, "remote", "set-url", "origin", `${r.dir}/missing.git`);
    await request("POST", refresh, 502, {}, refresh + query);
    await request("PUT", project, 502, { rules: { criticAllPrs: false } }, project + query);
    s.deps.store.insertRemoteInstance({
      instanceId: other,
      url: "http://127.0.0.1:9",
      token: "unreachable-test-token",
      label: null,
      reportedName: "Offline",
      createdAt: Date.now(),
    });
    await request("GET", machine, 502, undefined, machine + query.replace(self, other));
    await request("PUT", machine, 502, { maxAuto: 4 }, machine + query.replace(self, other));
    await request("GET", roles, 502, undefined, roles + query.replace(self, other));
    await request(
      "PUT",
      roles,
      502,
      { reviewer: null, merger: null },
      roles + query.replace(self, other),
    );
    for (const [method, path, body] of [
      ["GET", roles, undefined],
      ["PUT", roles, { reviewer: null, merger: null }],
      ["GET", project, undefined],
      ["PUT", project, { rules: {} }],
      ["GET", machine, undefined],
      ["PUT", machine, { maxAuto: 4 }],
      ["POST", refresh, {}],
    ] as const) {
      await request(method, path, 401, body, path + query, {});
    }
  } finally {
    s.deps.store.deleteRemoteInstance(other);
    s.deps.resolveForge = previousResolver;
    config.repoRoot = previousRoot;
    r.close();
  }
});

test("repo config reports per-field sources and committed SHA, and sanitizes refused mixed writes", async () => {
  const r = configRepo(s.tmpRoot);
  const path = "/api/repo-config",
    at = `${path}?repo=${encodeURIComponent(r.b)}`;
  const resolver = s.deps.resolveForge;
  s.deps.resolveForge = () => configForge().forge;
  try {
    const local = (await request("GET", path, 200, undefined, at)) as any;
    expect(local.repoConfigCommit).toBeNull();
    expect(Object.values(local.fieldSources)).toEqual(
      Object.keys(s.deps.store.getRepoConfig(r.b)).map(() => "rechner"),
    );
    const commit = r.commit('{"defaultModel":"inherit","autoDrainEnabled":true}');
    configGit(r.b, "fetch", "origin");
    invalidateRepoConfigFile(r.b);
    const shared = (await request("GET", path, 200, undefined, at)) as any;
    expect(shared.repoConfigCommit).toBe(commit);
    expect(shared.fieldSources).toMatchObject({
      defaultModel: "repo",
      defaultEffort: "repo",
      criticEnabled: "repo",
      sandboxProfile: "rechner",
      maxAuto: "rechner",
    });
    expect(shared.defaultModel).toBe("inherit");
    const changed = (await request(
      "PUT",
      path,
      200,
      { planGateEnabled: true, maxAuto: 4 },
      at,
    )) as any;
    expect(changed.repoConfigCommit).toBe(configGit(r.origin, "rev-parse", "main"));
    expect(changed.fieldSources).toEqual(shared.fieldSources);
    const beforeCli = configGit(r.origin, "rev-parse", "main");
    await request("PUT", path, 200, { agentProvider: "codex" }, at);
    expect(configGit(r.origin, "rev-parse", "main")).toBe(beforeCli);
    writeFileSync(
      join(r.origin, "hooks/pre-receive"),
      "#!/bin/sh\necho secret-token >&2\nexit 1\n",
      { mode: 0o755 },
    );
    const refused = (await request(
      "PUT",
      path,
      502,
      { criticAllPrs: true, maxAuto: 8, automationConfirmed: true },
      at,
    )) as any;
    expect(refused.code).toBe("repo_config_write_failed");
    expect(JSON.stringify(refused)).not.toContain("secret-token");
    const after = (await request("GET", path, 200, undefined, at)) as any;
    expect(after.maxAuto).toBe(4);
    expect(after.automationConfirmed).toBe(false);
    expect(after.repoConfigCommit).toBe(changed.repoConfigCommit);
    writeFileSync(
      join(r.origin, "hooks/pre-receive"),
      '#!/bin/sh\nwhile read old new ref; do\n if [ "$ref" = "refs/heads/main" ]; then exit 1; fi\ndone\n',
      { mode: 0o755 },
    );
    const f = configForge();
    s.deps.resolveForge = () => f.forge;
    const pending = (await request("PUT", path, 200, { criticAllPrs: true }, at)) as any;
    expect(pending).toMatchObject({
      criticAllPrs: false,
      pendingRepoConfig: { number: 41, url: "https://host/pr/41", changes: { criticAllPrs: true } },
    });
  } finally {
    s.deps.resolveForge = resolver;
    r.close();
  }
});

test("repo config, role no-op, push refusal and collaborator fallback", async () => {
  const query = `?repo=${encodeURIComponent(s.validRepo)}`;
  for (const path of ["/api/repo-config", "/api/repo-roles", "/api/repo-collaborators"]) {
    await request("GET", path, 200, undefined, path + query);
    await request("GET", path, 400, undefined, path + "?repo=/outside");
  }
  const cfg = (await request(
    "PUT",
    "/api/repo-config",
    200,
    { hidden: true, priorityLabels: [" ci-gate-rot ", "ci-gate-rot"] },
    "/api/repo-config" + query,
  )) as { hidden: boolean; automationConfirmed: boolean; priorityLabels: string[] };
  expect(cfg.hidden).toBe(true);
  expect(cfg.priorityLabels).toEqual(["ci-gate-rot"]);
  expect(typeof cfg.automationConfirmed).toBe("boolean");
  await request("PUT", "/api/repo-config", 400, { maxAuto: "many" }, "/api/repo-config" + query);
  // #3780: allowlists round-trip as a list and clear back to null.
  const allow = (await request(
    "PUT",
    "/api/repo-config",
    200,
    { pluginAllowlist: ["context7@c"], skillAllowlist: null },
    "/api/repo-config" + query,
  )) as { pluginAllowlist: string[] | null; skillAllowlist: string[] | null };
  expect(allow.pluginAllowlist).toEqual(["context7@c"]);
  expect(allow.skillAllowlist).toBeNull();
  await request(
    "PUT",
    "/api/repo-config",
    400,
    { pluginAllowlist: "x" },
    "/api/repo-config" + query,
  );
  // #3441: the repo's coding CLI round-trips; junk is a 400.
  const cli = (await request(
    "PUT",
    "/api/repo-config",
    200,
    { agentProvider: "codex" },
    "/api/repo-config" + query,
  )) as { agentProvider: string };
  expect(cli.agentProvider).toBe("codex");
  // #3447: the repo pinned to Codex shows in the list of repos with their own values.
  const own = (await request("GET", "/api/repo-run-defaults", 200)) as {
    repos: { name: string; agentProvider: string }[];
  };
  expect(own.repos).toContainEqual(
    expect.objectContaining({ name: "repo", agentProvider: "codex" }),
  );
  // #4232: a repo with Postgres on request shows in Settings › Resources › Postgres's list.
  await request(
    "PUT",
    "/api/repo-config",
    200,
    { postgresMode: "on-request" },
    "/api/repo-config" + query,
  );
  const postgres = (await request("GET", "/api/postgres/repos", 200)) as {
    repos: { name: string }[];
  };
  expect(postgres.repos).toContainEqual(expect.objectContaining({ name: "repo" }));
  // #4586: an explicit-trusted repo shows in the move-to-standard nudge where bwrap works.
  await request(
    "PUT",
    "/api/repo-config",
    200,
    { sandboxProfile: "trusted" },
    "/api/repo-config" + query,
  );
  const savedWorks = s.deps.sandboxBackendWorks;
  s.deps.sandboxBackendWorks = () => true;
  try {
    const nudge = (await request("GET", "/api/sandbox/trusted-repos", 200)) as {
      available: boolean;
      repos: { name: string; repoPath: string }[];
    };
    expect(nudge.available).toBe(true);
    const listed = nudge.repos.find((r) => r.name === "repo")!;
    expect(listed).toBeDefined();
    const dismiss = "/api/sandbox/trusted-repos/dismiss";
    await request("POST", dismiss, 400, { repoPath: "/nowhere" });
    expect(await request("POST", dismiss, 200, { repoPath: listed.repoPath })).toEqual({
      ok: true,
    });
  } finally {
    s.deps.sandboxBackendWorks = savedWorks;
  }
  await request(
    "PUT",
    "/api/repo-config",
    400,
    { agentProvider: "gemini" },
    "/api/repo-config" + query,
  );
  s.deps.agentExtensions = async () => ({
    plugins: [{ name: "context7@c", clis: ["claude"] }],
    skills: [{ name: "tdd", clis: ["claude", "codex"] }],
  });
  expect(await request("GET", "/api/agent-extensions", 200)).toEqual({
    plugins: [{ name: "context7@c", clis: ["claude"] }],
    skills: [{ name: "tdd", clis: ["claude", "codex"] }],
  });
  await request(
    "PUT",
    "/api/repo-roles",
    200,
    { reviewer: null, merger: null },
    "/api/repo-roles" + query,
  );
  await request("PUT", "/api/repo-roles", 400, null, "/api/repo-roles" + query);
  const saved = s.stubs.resolveForge.forge;
  try {
    s.stubs.resolveForge.forge = null;
    const failed = (await request(
      "PUT",
      "/api/repo-roles",
      502,
      { reviewer: "operator", merger: null },
      "/api/repo-roles" + query,
    )) as { pushError: string };
    expect(failed.pushError).toBe("push rejected");
  } finally {
    s.stubs.resolveForge.forge = saved;
  }
});
test("repo roles: a pending roles PR, merge settings and turning auto-merge on", async () => {
  // A repo carrying the roles-PR marker ref, so GET finds the open PR again (`pending`).
  const repo = join(config.repoRoot, "roles-pending");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args]);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  mkdirSync(join(repo, ".shepherd"));
  writeFileSync(join(repo, ".shepherd/roles.json"), '{"reviewer":"operator","merger":null}\n');
  git("add", ".shepherd/roles.json");
  git("-c", "user.name=Fixture", "-c", "user.email=f@example.com", "commit", "-q", "-m", "roles");
  git("update-ref", "refs/remotes/origin/shepherd/repo-roles", "HEAD");
  const settings = { requiresPr: true, autoMergeAllowed: false, canAdminister: true };
  const forge = {
    mergeMethod: "squash",
    currentUser: async () => "operator",
    defaultBranch: async () => "main",
    prStatus: async () => ({ state: "open", number: 9, url: "https://host/pr/9", checks: "none" }),
    repoMergeSettings: async () => ({ ...settings }),
    enableRepoAutoMerge: async () => {
      settings.autoMergeAllowed = true;
    },
    enableAutoMerge: async () => {},
  };
  const q = `?repo=${encodeURIComponent(repo)}`;
  const saved = s.stubs.resolveForge.forge;
  try {
    s.stubs.resolveForge.forge = forge;
    const read = (await request(
      "GET",
      "/api/repo-roles",
      200,
      undefined,
      "/api/repo-roles" + q,
    )) as {
      pending: unknown;
      mergeSettings: unknown;
    };
    expect(read.pending).toEqual({
      number: 9,
      url: "https://host/pr/9",
      roles: { reviewer: "operator", merger: null },
    });
    expect(read.mergeSettings).toEqual({ ...settings });

    const path = "/api/repo-roles/auto-merge";
    const enabled = (await request("POST", path, 200, undefined, path + q)) as {
      pending: { autoMerge: string };
      mergeSettings: { autoMergeAllowed: boolean };
    };
    expect(enabled.pending.autoMerge).toBe("enabled");
    expect(enabled.mergeSettings.autoMergeAllowed).toBe(true);

    s.stubs.resolveForge.forge = {
      ...forge,
      enableRepoAutoMerge: async () => {
        throw new Error("HTTP 403");
      },
    };
    const refused = (await request("POST", path, 502, undefined, path + q)) as { error: string };
    expect(refused.error).toBe("auto_merge_enable_failed");
    s.stubs.resolveForge.forge = null;
    const unsupported = (await request("POST", path, 409, undefined, path + q)) as {
      error: string;
    };
    expect(unsupported.error).toBe("unsupported");
    await request("POST", path, 400, undefined, path + "?repo=/outside");
  } finally {
    s.stubs.resolveForge.forge = saved;
    rmSync(repo, { recursive: true, force: true });
  }
});
test("repo browser open: refusals, launch failure and success", async () => {
  const path = "/api/repo-browser/open";
  const repo = s.validRepo;
  const saved = s.deps.sharedBrowser;
  const savedCfg = s.deps.store.getRepoConfig(repo);
  try {
    await request("POST", path, 400, { repo: "/outside" });
    await request("POST", path, 409, { repo });
    s.deps.store.setRepoConfig(repo, { ...savedCfg, sharedBrowserEnabled: true });
    s.deps.sharedBrowser = undefined;
    const failed = (await request("POST", path, 503, { repo })) as { error: string };
    expect(failed.error).toBe("launch-failed");
    const opened: string[] = [];
    s.deps.sharedBrowser = {
      attach: () => Promise.reject(new Error("unused")),
      open: async (_repo: string, url: string) => {
        opened.push(url);
        return "T1";
      },
      sessionTab: () => null,
      stop: () => {},
    };
    await request("POST", path, 404, { repo, sessionId: "missing" });
    const ok = (await request("POST", path, 200, { repo })) as { url: string };
    expect(ok.url).toBe("about:blank");
    expect(opened).toEqual(["about:blank"]);
  } finally {
    s.deps.sharedBrowser = saved;
    s.deps.store.setRepoConfig(repo, savedCfg);
  }
});
test("diagnostics current, refresh, fix and all refusal statuses", async () => {
  const saved = s.deps.diagnostics;
  let currentCalls = 0,
    checkCalls = 0;
  try {
    s.deps.diagnostics = {
      current: async () => {
        currentCalls++;
        return diagnostic;
      },
      check: async () => {
        checkCalls++;
        return diagnostic;
      },
      fix: async (id: string) => {
        if (id === "unknown") throw new Error("unknown check unknown");
        if (id === "broken") throw new Error("fixture failure");
        return diagnostic;
      },
    } as never;
    expect(await request("GET", "/api/diagnostics", 200)).toEqual(diagnostic);
    await request("GET", "/api/diagnostics", 200, undefined, "/api/diagnostics?refresh=1");
    expect(currentCalls).toBe(1);
    expect(checkCalls).toBe(1);
    const frames = await collectEvents(s, token, async () => {
      await request("POST", "/api/diagnostics/fix", 200, { checkId: "bun" });
    });
    const frame = frames.find((f) => f.event === "diagnostics:status");
    expect(frame).toBeDefined();
    validateEvent("diagnostics:status", frame!.data);
    expect(frame!.data).toEqual(diagnostic);
    await request("POST", "/api/diagnostics/fix", 400, {});
    await request("POST", "/api/diagnostics/fix", 409, { checkId: "unknown" });
    await request("POST", "/api/diagnostics/fix", 502, { checkId: "broken" });
    s.deps.diagnostics = undefined;
    await request("POST", "/api/diagnostics/fix", 503, { checkId: "bun" });
  } finally {
    s.deps.diagnostics = saved;
  }
});
test("diagnostics accept/unaccept and refusal statuses", async () => {
  const saved = s.deps.diagnostics;
  const accepted = {
    ...diagnostic,
    checks: diagnostic.checks.map((c) => ({ ...c, accepted: true as const })),
  };
  try {
    const answer = async (id: string) => {
      if (id === "unknown") throw new DiagnosticsAcceptError("unknown");
      if (id === "fine") throw new DiagnosticsAcceptError("not-acceptable");
      return accepted;
    };
    s.deps.diagnostics = {
      current: async () => diagnostic,
      check: async () => diagnostic,
      fix: async () => diagnostic,
      accept: answer,
      unaccept: answer,
    } as never;
    const frames = await collectEvents(s, token, async () => {
      expect(await request("POST", "/api/diagnostics/accept", 200, { checkId: "bun" })).toEqual(
        accepted,
      );
    });
    const frame = frames.find((f) => f.event === "diagnostics:status");
    expect(frame).toBeDefined();
    validateEvent("diagnostics:status", frame!.data);
    await request("POST", "/api/diagnostics/unaccept", 200, { checkId: "bun" });
    await request("POST", "/api/diagnostics/accept", 400, {});
    await request("POST", "/api/diagnostics/accept", 404, { checkId: "unknown" });
    await request("POST", "/api/diagnostics/accept", 409, { checkId: "fine" });
    await request("POST", "/api/diagnostics/unaccept", 400, {});
    s.deps.diagnostics = undefined;
    await request("POST", "/api/diagnostics/accept", 503, { checkId: "bun" });
    await request("POST", "/api/diagnostics/unaccept", 503, { checkId: "bun" });
  } finally {
    s.deps.diagnostics = saved;
  }
});
test("verify-key is transient work and has no 400 branch", async () => {
  const saved = s.deps.verifyKey,
    pending = firstRun.pending;
  try {
    firstRun.pending = false;
    s.deps.verifyKey = async () => ({ ok: true });
    expect(await request("POST", "/api/settings/verify-key", 200)).toEqual({ ok: true });
    s.deps.verifyKey = undefined;
    await request("POST", "/api/settings/verify-key", 503);
    firstRun.pending = true;
    await request("POST", "/api/settings/verify-key", 409);
  } finally {
    s.deps.verifyKey = saved;
    firstRun.pending = pending;
  }
});
test("directory traversal is clamped rather than 400", async () => {
  const dirs = (await request(
    "GET",
    "/api/fs/dirs",
    200,
    undefined,
    "/api/fs/dirs?path=/outside",
  )) as { path: string; parent: string | null };
  expect(dirs.path).toBe(s.tmpRoot);
  expect(dirs.parent).toBeNull();
});
test("pull uses a temporary local bare remote, never the operator checkout", async () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
  const remote = join(s.tmpRoot, "remote.git");
  git(s.tmpRoot, "init", "--bare", remote);
  git(s.validRepo, "init", "-b", "main");
  git(
    s.validRepo,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "--allow-empty",
    "-m",
    "seed",
  );
  git(s.validRepo, "remote", "add", "origin", remote);
  git(s.validRepo, "push", "-u", "origin", "main");
  const p = "/api/repos/pull";
  const body = { repo: s.validRepo, branch: "main" };
  const ok = (await request("POST", p, 200, body)) as { ok: boolean; updated: boolean };
  expect(ok.ok).toBe(true);
  expect(ok.updated).toBe(false);
  git(s.validRepo, "checkout", "-b", "feature");
  const refused = (await request("POST", p, 409, body)) as { reason: string };
  expect(refused.reason).toBe("wrong_branch");
  git(s.validRepo, "checkout", "main");
  git(s.validRepo, "remote", "set-url", "origin", join(s.tmpRoot, "missing.git"));
  const failed = (await request("POST", p, 502, body)) as { ok: boolean };
  expect(failed.ok).toBe(false);
  await request("POST", p, 400, { repo: "/outside" });
});
test("fork reports 201, rejects targets, existing directories and runner failures", async () => {
  const saved = s.deps.newProjectGhRunner,
    pending = firstRun.pending;
  try {
    firstRun.pending = false;
    const calls: string[][] = [];
    s.deps.newProjectGhRunner = async (args) => {
      calls.push(args);
    };
    const r = (await request("POST", "/api/repos/fork", 201, { target: "fixture/new-repo" })) as {
      name: string;
    };
    expect(r.name).toBe("new-repo");
    expect(calls[1]?.slice(0, 2)).toEqual(["repo", "fork"]);
    await request("POST", "/api/repos/fork", 400, { target: "invalid" });
    await request("POST", "/api/repos/fork", 409, { target: "fixture/repo" });
    s.deps.newProjectGhRunner = async () => {
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    };
    await request("POST", "/api/repos/fork", 422, { target: "fixture/new-repo" });
    s.deps.newProjectGhRunner = async (args) => {
      if (args[0] === "repo") throw Object.assign(new Error("timeout"), { code: "_timeout" });
    };
    await request("POST", "/api/repos/fork", 504, { target: "fixture/new-repo" });
    firstRun.pending = true;
    await request("POST", "/api/repos/fork", 409, { target: "fixture/new-repo" });
  } finally {
    s.deps.newProjectGhRunner = saved;
    firstRun.pending = pending;
  }
});
test("create project answers every declared status (#4416)", async () => {
  const saved = s.deps.newProjectGhRunner,
    pending = firstRun.pending,
    p = "/api/projects",
    stamp = `${process.pid}-${Date.now()}`;
  const multipart = async (status: number, fd: FormData) => {
    const res = await fetch(s.baseUrl + p, { method: "POST", headers: bearer(token), body: fd });
    expect(res.status, `multipart ${status}`).toBe(status);
    return (await validateResponse("POST", p, res)) as { warning?: string };
  };
  const form = (name: string, files: [string, string][] = []) => {
    const fd = new FormData();
    fd.append("project", JSON.stringify({ name, createRemote: true }));
    for (const [area, path] of files) fd.append(area, new File(["x"], "f"), path);
    return fd;
  };
  try {
    firstRun.pending = false;
    s.deps.newProjectGhRunner = async () => {
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    };
    const local = `contract-project-${stamp}`;
    await request("POST", p, 201, { name: local, idea: "fixture", createRemote: false });
    const warned = await multipart(201, form(`contract-docs-${stamp}`, [["prd", "a/b.md"]]));
    expect(warned.warning).toBe("newproject_failed_gh_missing");
    await request("POST", p, 400, { name: "Bad Name" });
    await request("POST", p, 409, { name: local });
    const many = Array.from({ length: 501 }, (_, i): [string, string] => ["design", `f${i}`]);
    await multipart(413, form(`contract-many-${stamp}`, many));
    const bare = await fetch(s.baseUrl + p, { method: "POST", headers: bearer(token), body: "x" });
    expect(bare.status).toBe(415);
    await validateResponse("POST", p, bare);
    await multipart(
      422,
      form(`contract-clash-${stamp}`, [
        ["design", "a"],
        ["design", "a/b"],
      ]),
    );
    firstRun.pending = true;
    await request("POST", p, 409, { name: `contract-first-${stamp}` });
  } finally {
    s.deps.newProjectGhRunner = saved;
    firstRun.pending = pending;
  }
});
test("sync-fork errors differ from best-effort local pull", async () => {
  const saved = s.stubs.resolveForge.forge;
  const p = "/api/repos/sync-fork",
    body = { repo: s.validRepo };
  try {
    s.stubs.resolveForge.forge = null;
    await request("POST", p, 400, body);
    s.stubs.resolveForge.forge = {
      isFork: true,
      syncFork: async () => {},
      defaultBranch: async () => "main",
    };
    expect(await request("POST", p, 200, body)).toEqual({ ok: true, branch: "main" });
    s.stubs.resolveForge.forge = {
      isFork: true,
      syncFork: async () => {
        throw new Error("diverged");
      },
    };
    await request("POST", p, 409, body);
    s.stubs.resolveForge.forge = {
      isFork: true,
      syncFork: async () => {
        throw new Error("authentication");
      },
    };
    await request("POST", p, 502, body);
  } finally {
    s.stubs.resolveForge.forge = saved;
  }
});
test("approved core PATCH exception writes one field, preserves GET and refuses batches", async () => {
  const saved = config.reducedPushMode;
  try {
    const result = await request("PATCH", "/api/settings", 200, { reducedPushMode: !saved });
    expect(result).toEqual({ reducedPushMode: !saved });
    const settings = (await request("GET", "/api/settings", 200)) as {
      reducedPushMode: boolean;
      hasApiKey: boolean;
    };
    expect(settings.reducedPushMode).toBe(!saved);
    expect(typeof settings.hasApiKey).toBe("boolean");
    expect(settings).not.toHaveProperty("anthropicApiKey");
    // #2494: the CLI's generated type keeps only schema'd fields, so these must be in the contract.
    expect(settings).toHaveProperty("providerFailover");
    // Telemetry was removed: no fields in GET, and the setting is unknown to PATCH.
    for (const key of ["telemetryConsent", "telemetryAvailable", "telemetryHealth"])
      expect(settings).not.toHaveProperty(key);
    await request("PATCH", "/api/settings", 400, { telemetryConsent: "granted" });
    await request("PATCH", "/api/settings", 400, { reducedPushMode: "yes" });
    await request("PATCH", "/api/settings", 400, {
      reducedPushMode: true,
      autoReviveEnabled: true,
    });
    await request("PATCH", "/api/settings", 400, { repoRoot: s.tmpRoot });
    await request("PATCH", "/api/settings", 401, { reducedPushMode: true }, undefined, {});
  } finally {
    config.reducedPushMode = saved;
  }
});
test("PATCH assistantPermissions merges a partial set, GET and the assistant state report it", async () => {
  const saved = config.assistantPermissions;
  try {
    const result = (await request("PATCH", "/api/settings", 200, {
      assistantPermissions: { steer: "allow" },
    })) as { assistantPermissions: { steer: string; shell: string } };
    expect(result.assistantPermissions).toEqual({ ...saved, steer: "allow" });
    const settings = (await request("GET", "/api/settings", 200)) as {
      assistantPermissions: unknown;
    };
    expect(settings.assistantPermissions).toEqual({ ...saved, steer: "allow" });
    await request("PATCH", "/api/settings", 400, { assistantPermissions: { steer: "read" } });
    await request("PATCH", "/api/settings", 400, { assistantPermissions: { files: "allow" } });
  } finally {
    config.assistantPermissions = saved;
  }
});
test("PATCH issueFilter merges a partial filter, GET reports it and settings:issue-filter fires", async () => {
  try {
    const frames = await collectEvents(s, token, async () => {
      const result = (await request("PATCH", "/api/settings", 200, {
        issueFilter: { forks: "own", hiddenLabels: [" wip ", "WIP"] },
      })) as { issueFilter: { forks: string; hiddenLabels: string[]; scope: string } };
      expect(result.issueFilter).toMatchObject({
        scope: "mine_unassigned",
        forks: "own",
        hiddenLabels: ["wip"],
      });
    });
    const frame = frames.find((f) => f.event === "settings:issue-filter");
    expect(frame).toBeDefined();
    validateEvent("settings:issue-filter", frame!.data);
    const settings = (await request("GET", "/api/settings", 200)) as {
      issueFilter: { forks: string };
    };
    expect(settings.issueFilter.forks).toBe("own");
    await request("PATCH", "/api/settings", 400, { issueFilter: { scope: "everyone" } });
    await request("PATCH", "/api/settings", 400, { issueFilter: { colour: "red" } });
  } finally {
    await request("PATCH", "/api/settings", 200, {
      issueFilter: { scope: "mine_unassigned", forks: "all", hiddenLabels: [] },
    });
  }
});
test("PATCH upnextQuickStarts merges per CLI, GET reports it, bad presets 400", async () => {
  try {
    const codex = { enabled: true, model: "gpt-6.1-sol", effort: "medium" };
    const first = (await request("PATCH", "/api/settings", 200, {
      upnextQuickStarts: { codex },
    })) as { upnextQuickStarts: unknown };
    expect(first.upnextQuickStarts).toEqual({ codex });
    const second = (await request("PATCH", "/api/settings", 200, {
      upnextQuickStarts: { claude: { enabled: false } },
    })) as { upnextQuickStarts: unknown };
    const claude = { enabled: false, model: null, effort: null };
    expect(second.upnextQuickStarts).toEqual({ claude, codex });
    const settings = (await request("GET", "/api/settings", 200)) as {
      upnextQuickStarts: unknown;
    };
    expect(settings.upnextQuickStarts).toEqual({ claude, codex });
    await request("PATCH", "/api/settings", 400, {
      upnextQuickStarts: { claude: { enabled: true, effort: "ultra" } },
    });
    await request("PATCH", "/api/settings", 400, { upnextQuickStarts: {} });
  } finally {
    s.deps.store.deleteSetting("upnextQuickStarts");
  }
});
test("native iOS registration: 503 without an APNs key, 400 on a bad token, 200 once configured", async () => {
  const device = { token: "ab".repeat(32), environment: "production", locale: "de" };
  const saved = s.deps.push;
  try {
    s.deps.push = undefined;
    await request("POST", "/api/push/apns", 503, device);
    await request("POST", "/api/push/apns", 400, { token: "nope", environment: "production" });
    const key = generateKeyPairSync("ec", { namedCurve: "P-256" })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    s.deps.push = new PushService(
      s.deps.store,
      async () => ({}),
      () => ({ publicKey: "PUB", privateKey: "PRIV" }),
      undefined,
      undefined,
      new ApnsSender(
        { key, keyId: "KEY1234567", teamId: "TEAM123456", topic: "run.shepherd.ios" },
        async () => ({ status: 200 }),
      ),
    );
    const ok = (await request("POST", "/api/push/apns", 200, device)) as { endpoint: string };
    expect(ok.endpoint).toBe(`apns:production:${device.token}`);
    // The relay fields of #3058: a device registered with another server too.
    const covered = { ...device, coveredInstances: ["0b6f2c1e-7c1d-4e53-9d1a-3c1f2e4b5a6d"] };
    await request("POST", "/api/push/apns", 200, { ...covered, relayRemote: true });
    await request("POST", "/api/push/apns", 400, { ...device, coveredInstances: [""] });
  } finally {
    s.deps.push = saved;
  }
});
test("Web Push registration by access token, as the Android app does it", async () => {
  const saved = { push: s.deps.push, lookup: s.deps.pushLookup };
  const endpoint = "https://push.example/android";
  const keys = { p256dh: "p", auth: "a" };
  const prefs = `/api/push/prefs?endpoint=${encodeURIComponent(endpoint)}`;
  const muted = { agent: true, reviews: false, ci: true };
  // Other tests leave iOS devices behind.
  const devices = async () =>
    (
      (await request("GET", "/api/push/devices", 200, undefined, undefined, { cookie })) as {
        devices: { kind: string; platform?: string }[];
      }
    ).devices.filter((d) => d.kind === "web");
  try {
    s.deps.pushLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    s.deps.push = undefined;
    expect(await request("GET", "/api/push/vapid", 200)).toEqual({ publicKey: null });
    s.deps.push = new PushService(
      s.deps.store,
      async () => ({ statusCode: 201 }),
      () => ({ publicKey: "PUB", privateKey: "PRIV" }),
    );
    await request("GET", "/api/push/vapid", 200);

    await request("POST", "/api/push/subscribe", 400, { endpoint });
    await request("POST", "/api/push/subscribe", 400, { endpoint: "http://push.example/e", keys });
    const app = { ...bearer(token), "user-agent": "ShepherdAndroid/0.1.0 (Pixel 9; Android 16)" };
    const body = { endpoint, keys, locale: "de" };
    await request("POST", "/api/push/subscribe", 200, body, undefined, app);
    expect(await devices()).toMatchObject([{ kind: "web", platform: "android", locale: "de" }]);

    await request("GET", "/api/push/prefs", 400);
    await request("POST", "/api/push/prefs", 400, { endpoint });
    await request("POST", "/api/push/prefs", 404, {
      endpoint: "https://x.example",
      categories: muted,
    });
    await request("POST", "/api/push/prefs", 200, { endpoint, categories: muted });
    // Registering again must not undo the choice.
    await request("POST", "/api/push/subscribe", 200, body, undefined, app);
    expect(await request("GET", "/api/push/prefs", 200, undefined, prefs)).toEqual({
      categories: muted,
    });

    await request("POST", "/api/push/subscribe", 200, body, undefined, {
      ...bearer(token),
      "user-agent": "Mozilla/5.0 (Linux; Android 16) Chrome/140",
    });
    expect((await devices())[0]).not.toHaveProperty("platform");

    await request("POST", "/api/push/unsubscribe", 400, {});
    await request("POST", "/api/push/unsubscribe", 200, { endpoint });
    expect(await devices()).toEqual([]);
  } finally {
    s.deps.push = saved.push;
    s.deps.pushLookup = saved.lookup;
    s.deps.store.deletePushSub(endpoint);
  }
});
test("push administration is cookie-admin only and never returns the key", async () => {
  const admin = { cookie };
  const p256 = () =>
    generateKeyPairSync("ec", { namedCurve: "P-256" })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
  const noEnv = { key: null, keyId: null, teamId: null, topic: null };
  const dir = mkdtempSync(join(tmpdir(), "contract-apns-"));
  const sender = new ApnsSender({ key: null, keyId: null, teamId: null, topic: "" }, async () => ({
    status: 400,
    reason: "BadDeviceToken",
  }));
  const settings = new ApnsSettings(join(dir, "apns.json"), noEnv, sender);
  settings.load();
  const savedPush = s.deps.push,
    savedSettings = s.deps.apnsSettings;
  const ios = apnsEndpoint("production", "ef".repeat(32));
  const devicePath = `/api/push/devices/${pushDeviceId(ios)}`;
  try {
    s.deps.apnsSettings = undefined;
    s.deps.push = undefined;
    await request("GET", "/api/push/apns/config", 503, undefined, undefined, admin);
    await request("PUT", "/api/push/apns/config", 503, {}, undefined, admin);
    await request("DELETE", "/api/push/apns/config", 503, undefined, undefined, admin);
    s.deps.store.putPushSub({ endpoint: ios, keys: { p256dh: "", auth: "" }, locale: "de" }, "iOS");
    await request(
      "POST",
      "/api/push/devices/{id}/test",
      503,
      undefined,
      devicePath + "/test",
      admin,
    );

    s.deps.apnsSettings = settings;
    s.deps.push = new PushService(
      s.deps.store,
      async () => ({ statusCode: 201 }),
      () => ({ publicKey: "PUB", privateKey: "PRIV" }),
      undefined,
      undefined,
      sender,
    );
    const key = p256();
    for (const [method, body] of [
      ["GET", undefined],
      ["PUT", { keyId: "KEY1234567" }],
      ["DELETE", undefined],
    ] as const) {
      await request(method, "/api/push/apns/config", 403, body);
    }
    await request("PUT", "/api/push/apns/config", 400, { keyId: 1 }, undefined, admin);
    await request("PUT", "/api/push/apns/config", 422, { key: "x" }, undefined, admin);
    const saved = (await request(
      "PUT",
      "/api/push/apns/config",
      200,
      { key, keyId: "KEY1234567", teamId: "TEAM123456" },
      undefined,
      admin,
    )) as { state: string };
    expect(saved.state).toBe("configured");
    const res = await fetch(s.baseUrl + "/api/push/apns/config", { headers: admin });
    expect(await res.text()).not.toContain(key.split("\n")[1]!);
    await request("GET", "/api/push/apns/config", 200, undefined, undefined, admin);

    s.deps.apnsSettings = new ApnsSettings(join(dir, "env.json"), { ...noEnv, key }, sender);
    await request("PUT", "/api/push/apns/config", 409, { key }, undefined, admin);
    s.deps.apnsSettings = settings;

    await request("GET", "/api/push/devices", 403);
    const list = (await request("GET", "/api/push/devices", 200, undefined, undefined, admin)) as {
      devices: { kind: string }[];
    };
    expect(list.devices.some((d) => d.kind === "ios")).toBe(true);
    const cats = { categories: { agent: true, reviews: false, ci: true } };
    await request("PATCH", "/api/push/devices/{id}", 403, cats, devicePath);
    await request("PATCH", "/api/push/devices/{id}", 400, {}, devicePath, admin);
    await request("PATCH", "/api/push/devices/{id}", 200, cats, devicePath, admin);
    await request("PATCH", "/api/push/devices/{id}", 404, cats, "/api/push/devices/none", admin);
    await request("POST", "/api/push/devices/{id}/test", 403, undefined, devicePath + "/test");
    const tested = (await request(
      "POST",
      "/api/push/devices/{id}/test",
      200,
      undefined,
      devicePath + "/test",
      admin,
    )) as { delivered: boolean; reason: string };
    expect(tested).toMatchObject({ delivered: false, reason: "BadDeviceToken" });
    await request("DELETE", "/api/push/devices/{id}", 403, undefined, devicePath);
    await request("DELETE", "/api/push/devices/{id}", 200, undefined, devicePath, admin);
    await request("DELETE", "/api/push/devices/{id}", 404, undefined, devicePath, admin);
    await request(
      "POST",
      "/api/push/devices/{id}/test",
      404,
      undefined,
      devicePath + "/test",
      admin,
    );
    await request("DELETE", "/api/push/apns/config", 200, undefined, undefined, admin);
  } finally {
    s.deps.push = savedPush;
    s.deps.apnsSettings = savedSettings;
    s.deps.store.deletePushSub(ios);
  }
});
test("repo bootstrap state, phase and logged override (#3105)", async () => {
  const q = `?repo=${encodeURIComponent(s.validRepo)}`;
  const base = "/api/repo-bootstrap",
    ovr = "/api/repo-bootstrap/override";
  await request("GET", base, 200, undefined, base + q);
  await request("GET", base, 400, undefined, base + "?repo=/outside");
  await request("PUT", base, 409, { phase: 2 }, base + q);
  await request("POST", ovr, 409, { on: true }, ovr + q);
  await request("PUT", base, 400, { state: "done" }, base + q);
  const frames = await collectEvents(s, token, async () => {
    const view = (await request("PUT", base, 200, { state: "active" }, base + q)) as {
      next: unknown;
    };
    expect(view.next).toEqual({ kind: "bootstrap", phase: 1, sessionId: null });
  });
  const frame = frames.find((f) => f.event === "repo-bootstrap:update");
  expect(frame).toBeDefined();
  validateEvent("repo-bootstrap:update", frame!.data);
  await request("POST", ovr, 400, { on: "yes" }, ovr + q);
  await request("POST", ovr, 200, { on: false }, ovr + q);
  await request("PUT", base, 200, { state: "off" }, base + q);
});
test("schedules CRUD, run now and runs (#3469)", async () => {
  const base = "/api/schedules";
  const one = "/api/schedules/{id}";
  const input = {
    repoPath: s.validRepo,
    name: "Triage",
    usageLimit: { kind: "from", startPct: 80, startWindow: "week", stopPct: 95, pauseAtStop: true },
    prompt: "/triage-feedback",
    days: 0b0011111,
    times: ["09:00", "18:00"],
  };
  await request("POST", base, 400, { ...input, days: 0 });
  let created: { id: string } | undefined;
  const frames = await collectEvents(s, token, async () => {
    created = (await request("POST", base, 201, input)) as { id: string };
  });
  const frame = frames.find((f) => f.event === "schedules:changed");
  expect(frame).toBeDefined();
  validateEvent("schedules:changed", frame!.data);
  const id = created!.id;
  const at = (suffix = "") => `/api/schedules/${id}${suffix}`;
  await request("GET", base, 200, undefined, `${base}?repo=${encodeURIComponent(s.validRepo)}`);
  await request("PATCH", one, 200, { enabled: false }, at());
  await request("PATCH", one, 400, { times: [] }, at());
  await request(
    "PATCH",
    one,
    200,
    { times: [], interval: { everyMinutes: 15, from: "08:00", until: "18:00" } },
    at(),
  );
  await request("GET", base, 200);
  await request(
    "PATCH",
    one,
    200,
    { interval: { everyMinutes: 5, from: null, until: null } },
    at(),
  );
  await request(
    "PATCH",
    one,
    400,
    { interval: { everyMinutes: 7, from: null, until: null } },
    at(),
  );
  await request("PATCH", one, 200, { times: ["09:00"], interval: null }, at());
  await request("PATCH", one, 404, { name: "x" }, "/api/schedules/nope");
  await request("PATCH", one, 200, { tokenBudget: 2_000_000 }, at());
  await request("PATCH", one, 400, { tokenBudget: 99_999 }, at());
  await request("PATCH", one, 400, { launch: { agentProvider: "codex" } }, at());
  await request("GET", base, 200);
  await request("PATCH", one, 200, { tokenBudget: null }, at());
  for (const onMismatch of ["skip", "wait", "otherProvider"]) {
    await request("PATCH", one, 200, { usageLimit: { ...input.usageLimit, onMismatch } }, at());
  }
  s.deps.store.claimScheduleRun(id, "limit-test", Date.now());
  s.deps.store.settleScheduleRun(id, "limit-test", "skipped:limit", {
    reason: "stop-reached",
    usage: { provider: "codex", window: "max", usedPct: 95, thresholdPct: 95 },
  });
  await request("GET", "/api/schedules/{id}/runs", 200, undefined, at("/runs"));
  for (const outcome of [
    "stopped:budget",
    "waiting:limit",
    "skipped:limit-expired",
    "spawned:failover",
    "paused",
  ] as const) {
    for (const usage of [
      null,
      { provider: "codex", window: "max", usedPct: 85, thresholdPct: 95 },
    ] as const) {
      s.deps.store.settleScheduleRun(id, "limit-test", outcome, { usage });
      await request("GET", "/api/schedules/{id}/runs", 200, undefined, at("/runs"));
    }
  }
  s.deps.store.settleScheduleRun(id, "limit-test", "noop", { reason: "nothing to do" });
  await request("GET", "/api/schedules/{id}/runs", 200, undefined, at("/runs"));
  const saved = s.deps.schedules;
  s.deps.schedules = {
    runNow: async (rid) =>
      s.deps.store.getSchedule(rid)
        ? {
            id: 1,
            scheduleId: rid,
            slotKey: "manual:x",
            outcome: "skipped:overlap",
            sessionId: null,
            reason: "previous run still open",
            usage: null,
            at: 1,
          }
        : null,
  };
  try {
    await request("POST", "/api/schedules/{id}/run", 200, undefined, at("/run"));
    await request("POST", "/api/schedules/{id}/run", 404, undefined, "/api/schedules/nope/run");
  } finally {
    s.deps.schedules = saved;
  }
  await request("GET", "/api/schedules/{id}/runs", 200, undefined, at("/runs"));
  await request("GET", "/api/schedules/{id}/runs", 404, undefined, "/api/schedules/nope/runs");
  await request("DELETE", one, 200, undefined, at());
  await request("DELETE", one, 404, undefined, at());
});
test("existing token contract is cookie-admin only", async () => {
  const admin = { cookie };
  await request("GET", "/api/access-tokens", 200, undefined, undefined, admin);
  await request("GET", "/api/access-tokens", 403);
  await request("GET", "/api/access-tokens", 401, undefined, undefined, {});
  await request("POST", "/api/access-tokens", 400, { name: "" }, undefined, admin);
  await request("POST", "/api/access-tokens", 403, { name: "forbidden" });
  await request("POST", "/api/access-tokens", 401, { name: "missing" }, undefined, {});
  const minted = (await request(
    "POST",
    "/api/access-tokens",
    201,
    { name: "fixture", scope: "read", expiresInDays: 30 },
    undefined,
    admin,
  )) as { token: string; entry: { id: string; scope: string } };
  expect(minted.token.startsWith("shp_")).toBe(true);
  expect(minted.entry.scope).toBe("read");
  const path = `/api/access-tokens/${minted.entry.id}`;
  await request("DELETE", "/api/access-tokens/{id}", 403, undefined, path);
  await request("DELETE", "/api/access-tokens/{id}", 401, undefined, path, {});
  await request("DELETE", "/api/access-tokens/{id}", 200, undefined, path, admin);
  await request("DELETE", "/api/access-tokens/{id}", 404, undefined, path, admin);
});
test("runner update contract uses existing backend actions and all event payloads", async () => {
  const herdr = {
    current: "0.8.2",
    latest: "0.9.3",
    updateAvailable: true,
    notes: null,
    checkedAt: 1,
    phase: "idle" as const,
    revision: 1,
    currentUnsupported: true,
    downgradeTarget: "0.8.1",
    sandboxIdleRegressed: true,
    sandboxDowngradeTarget: "0.6.9",
  };
  const codex = {
    current: "0.160.1",
    latest: "0.162.1",
    updateAvailable: true,
    notes: null,
    checkedAt: 1,
  };
  const saved = { herdr: s.deps.herdrUpdates, codex: s.deps.codexUpdates };
  let started = true;
  const calls: string[] = [];
  s.deps.herdrUpdates = {
    current: () => herdr,
    status: async () => herdr,
    apply: () => {
      calls.push("herdr");
      return { started };
    },
    downgrade: (target) => {
      calls.push(target ?? "supported");
      return { started };
    },
    restartServer: async (runtime) => {
      expect(runtime).toEqual({ installedVersion: "0.9.3", serverVersion: "0.8.2" });
      calls.push("restart");
      return started ? { started } : { started, error: "runtime_changed" };
    },
  };
  s.deps.codexUpdates = {
    current: () => codex,
    apply: () => {
      calls.push("codex");
      return { started };
    },
    releaseNotes: async () => ({
      current: codex.current,
      latest: codex.latest,
      notes: [{ version: "0.162.1", body: "fixture notes" }],
      complete: false,
    }),
  };
  const actions = [
    "/api/herdr-update",
    "/api/herdr-update/downgrade",
    "/api/herdr-update/downgrade/sandbox",
    "/api/herdr-update/restart",
    "/api/codex-update",
  ];
  const restart = { confirmed: true, installedVersion: "0.9.3", serverVersion: "0.8.2" };
  const body = (path: string) => (path.endsWith("/restart") ? restart : undefined);
  try {
    await request("GET", "/api/herdr-update", 200);
    await request("GET", "/api/codex-update", 200);
    await request("GET", "/api/codex-update/notes", 200);
    await request("POST", "/api/herdr-update/restart", 400, {});
    for (const path of actions) await request("POST", path, 202, body(path));
    expect(calls).toEqual(["herdr", "supported", "0.6.9", "restart", "codex"]);
    started = false;
    for (const path of actions) await request("POST", path, 409, body(path));
    herdr.updateAvailable = false;
    codex.updateAvailable = false;
    await request("POST", "/api/herdr-update", 409);
    await request("POST", "/api/codex-update", 409);
    herdr.currentUnsupported = false;
    herdr.sandboxIdleRegressed = false;
    await request("POST", "/api/herdr-update/downgrade", 409);
    await request("POST", "/api/herdr-update/downgrade/sandbox", 409);
    const readToken = (await request(
      "POST",
      "/api/access-tokens",
      201,
      { name: "runner-read", scope: "read", expiresInDays: 30 },
      undefined,
      { cookie },
    )) as { token: string };
    const denied = [
      ...actions.map((path) => ["POST", path]),
      ...["/api/herdr-update", "/api/codex-update", "/api/codex-update/notes"].map((path) => [
        "GET",
        path,
      ]),
    ];
    for (const [method, path] of denied)
      await request(
        method!,
        path!,
        403,
        method === "POST" ? body(path!) : undefined,
        undefined,
        bearer(readToken.token),
      );
    const payloads = {
      "herdr-update:status": herdr,
      "codex-update:status": codex,
      "herdr-update:log": { line: "herdr fixture" },
      "codex-update:log": { line: "codex fixture" },
      "herdr-update:done": {
        ok: false,
        from: "0.8.2",
        to: "0.9.3",
        errorCode: "restart_required",
        error: "restart required",
      },
      "codex-update:done": {
        ok: false,
        from: "0.160.1",
        to: "0.160.1",
        onPathBinary: "/fixture/codex",
        error: "no progress",
      },
    };
    const frames = await collectEvents(s, token, async () => {
      for (const [event, data] of Object.entries(payloads)) s.deps.events.emit(event, data);
    });
    for (const event of Object.keys(payloads)) {
      const frame = frames.find((frame) => frame.event === event);
      expect(frame).toBeDefined();
      validateEvent(event, frame!.data);
    }
    s.deps.herdrUpdates = undefined;
    s.deps.codexUpdates = undefined;
    for (const path of actions) await request("POST", path, 503, body(path));
    for (const path of ["/api/herdr-update", "/api/codex-update", "/api/codex-update/notes"])
      await request("GET", path, 200);
  } finally {
    s.deps.herdrUpdates = saved.herdr;
    s.deps.codexUpdates = saved.codex;
  }
});

// #2987: the native client's view of this Shepherd's own self-update — status, start (plain and
// discard), the deploy log and the dirty-tree snapshot — through the production handlers.
test("self-update status, apply, log and dirty snapshot answer every declared status", async () => {
  const saved = { updates: s.deps.updates, peer: s.deps.peerSessionId };
  const status = {
    behind: 2,
    current: "aaaaaaa",
    latest: "bbbbbbb",
    commits: [
      { sha: "bbbbbbb", subject: "fix: newer" },
      { sha: "ccccccc", subject: "feat: older" },
    ],
    checkedAt: 1,
  };
  const dirty = {
    dirty: true,
    dirtyFiles: [" M src/a.ts"],
    dirtyCount: 1,
    sig: "sig-1",
    pathspecAll: Buffer.from("src/a.ts\0"),
    pathspecWorktree: Buffer.from("src/a.ts\0"),
  };
  let result: { started: boolean; error?: string; code?: "already_running" } = { started: true };
  const launches: { discard?: boolean; dir?: string }[] = [];
  s.deps.peerSessionId = async () => null;
  try {
    s.deps.updates = undefined;
    await request("GET", "/api/update", 200);
    expect(await request("GET", "/api/update/log", 200)).toMatchObject({ phase: "idle" });
    await request("POST", "/api/update", 503, {});
    await request("GET", "/api/update/dirty", 503);

    s.deps.updates = {
      current: () => status,
      apply: (opts) => {
        launches.push({ discard: opts?.discard, dir: opts?.dir });
        return result;
      },
      applyState: () => ({
        phase: "failed",
        exitCode: 1,
        log: "needs a clean tree",
        reason: "dirty",
      }),
      dirtyStatus: async () => dirty,
    };
    expect(await request("GET", "/api/update", 200)).toEqual(status);
    expect(await request("GET", "/api/update/log", 200)).toMatchObject({ reason: "dirty" });
    expect(await request("GET", "/api/update/dirty", 200)).toEqual({
      dirty: true,
      dirtyFiles: [" M src/a.ts"],
      dirtyCount: 1,
      sig: "sig-1",
    });
    await request("POST", "/api/update", 400, { discard: "yes" });
    expect(await request("POST", "/api/update", 202, {})).toEqual({ ok: true });
    expect(await request("POST", "/api/update", 202, { discard: true, sig: "sig-1" })).toEqual({
      ok: true,
    });
    const stale = await request("POST", "/api/update", 409, { discard: true, sig: "old" });
    expect(stale).toMatchObject({ error: "stale", dirty: { sig: "sig-1", dirtyCount: 1 } });
    result = { started: false, error: "an update is already running", code: "already_running" };
    expect(await request("POST", "/api/update", 409, {})).toEqual({
      error: "an update is already running",
    });
    expect(launches.map((l) => l.discard === true)).toEqual([false, true, false]);

    const reader = (await request(
      "POST",
      "/api/access-tokens",
      201,
      { name: "update-read", scope: "read", expiresInDays: 30 },
      undefined,
      { cookie },
    )) as { token: string };
    for (const path of ["/api/update", "/api/update/log", "/api/update/dirty"])
      await request("GET", path, 403, undefined, undefined, bearer(reader.token));
    await request("POST", "/api/update", 403, {}, undefined, bearer(reader.token));
  } finally {
    s.deps.updates = saved.updates;
    s.deps.peerSessionId = saved.peer;
    // A started discard leaves its pathspec dir for update.sh's trap; no script runs here.
    for (const { dir } of launches) if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

test("the decision-model connection is cookie-admin only and never returns the key", async () => {
  const admin = { cookie };
  const KEY = "jev_contract_0123456789abcdef";
  const noEnv = { key: null, model: null, baseUrl: null, timeoutMs: null };
  const dir = mkdtempSync(join(tmpdir(), "contract-judge-"));
  let probe: TypeSafeProbeResult = { ok: true, models: ["jev-1.13.0"] };
  const deps = { probe: async () => probe, createJudge: () => ({}) as Judge };
  const settings = new JudgeSettings(join(dir, "judge.json"), noEnv, deps);
  settings.load();
  const saved = s.deps.judgeSettings;
  const path = "/api/judge/connection";
  const verify = "/api/judge/connection/verify";
  try {
    s.deps.judgeSettings = undefined;
    await request("GET", path, 503, undefined, undefined, admin);
    await request("PUT", path, 503, {}, undefined, admin);
    await request("DELETE", path, 503, undefined, undefined, admin);
    await request("POST", verify, 503, undefined, undefined, admin);

    s.deps.judgeSettings = settings;
    for (const [method, route, body] of [
      ["GET", path, undefined],
      ["PUT", path, { model: "jev-1.14.0" }],
      ["DELETE", path, undefined],
      ["POST", verify, undefined],
    ] as const) {
      await request(method, route, 403, body);
    }
    await request("POST", verify, 409, undefined, undefined, admin);
    await request("PUT", path, 400, { timeoutMs: "slow" }, undefined, admin);
    await request("PUT", path, 422, { model: "two words" }, undefined, admin);

    probe = { ok: false, kind: "rejected", status: 401 };
    const rejected = (await request("PUT", path, 422, { key: KEY }, undefined, admin)) as {
      error: string;
    };
    expect(rejected.error).toBe("key_rejected");
    probe = { ok: false, kind: "unreachable", status: null };
    await request("PUT", path, 502, { key: KEY }, undefined, admin);

    probe = { ok: true, models: ["jev-1.13.0"] };
    const stored = (await request("PUT", path, 200, { key: KEY }, undefined, admin)) as {
      keySource: string;
      keyLast4: string;
    };
    expect(stored).toMatchObject({ keySource: "stored", keyLast4: "cdef" });
    const moved = (await request(
      "PUT",
      path,
      422,
      { baseUrl: "https://elsewhere.example" },
      undefined,
      admin,
    )) as { error: string };
    expect(moved.error).toBe("key_required");
    await request("POST", verify, 200, undefined, undefined, admin);
    await request("GET", path, 200, undefined, undefined, admin);
    for (const [method, route] of [
      ["GET", path],
      ["POST", verify],
    ] as const) {
      const res = await fetch(s.baseUrl + route, { method, headers: admin });
      expect(await res.text()).not.toContain(KEY);
    }

    s.deps.judgeSettings = new JudgeSettings(join(dir, "env.json"), { ...noEnv, key: KEY }, deps);
    await request("PUT", path, 409, { baseUrl: "https://elsewhere.example" }, undefined, admin);
    s.deps.judgeSettings = settings;

    const removed = (await request("DELETE", path, 200, undefined, undefined, admin)) as {
      keySource: string;
    };
    expect(removed.keySource).toBe("none");
  } finally {
    s.deps.judgeSettings = saved;
  }
});

test("Entire hosts are cookie-admin only and never return the secret", async () => {
  const admin = { cookie };
  const dir = mkdtempSync(join(tmpdir(), "contract-entire-"));
  const forgesPath = join(dir, "forges.json");
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, "gitconfig") };
  const fake = new FakeEntire();
  fake.now = FAKE_SECRET_CREATED_AT;
  const make = (path: string) =>
    new EntireConnection({
      forgesPath: path,
      running: {},
      gitDir: join(dir, "entire-git"),
      forget: async () => {},
      fetchFn: fake.fetch,
      git: ((args: readonly string[]) => execGit(args, { env })) as typeof execGit,
      now: () => fake.now,
    });
  const saved = s.deps.entireConnection;
  const path = "/api/entire/connections";
  const probe = `${path}/test`;
  const include = "/api/entire/git-include";
  const host = "test-region.entire.io";
  const input = { host, secret: FAKE_SECRET, validDays: 90 };
  const one = `${path}/{host}`;
  const routes = [
    ["GET", path, undefined],
    ["PUT", path, input],
    ["POST", probe, input],
    ["DELETE", one, undefined],
    ["POST", include, undefined],
  ] as const;
  const call = (method: string, route: string, status: number, body?: unknown, headers = admin) =>
    request(method, route, status, body, route.replace("{host}", host), headers);
  try {
    s.deps.entireConnection = undefined;
    for (const [method, route, body] of routes) await call(method, route, 503, body);
    s.deps.entireConnection = make(forgesPath);
    for (const [method, route, body] of routes)
      await request(method, route, 403, body, route.replace("{host}", host));
    expect(readdirSync(dir)).not.toContain("forges.json");

    await call("PUT", path, 400, { host, secret: FAKE_SECRET });
    await call("POST", probe, 400, { host });
    await call("PUT", path, 422, { ...input, validDays: 0 });
    fake.override("POST", "/oauth/token", {
      status: 400,
      body: { error_description: "service account not found" },
    });
    expect(await call("POST", probe, 422, input)).toEqual({
      error: "login_refused",
      reason: "service account not found",
    });
    fake.override("POST", "/oauth/token", { status: 503 });
    await call("POST", probe, 502, input);
    fake.override("GET", "/api/v1/repos", { status: 500 });
    await call("PUT", path, 502, input);

    const answers = [
      await call("POST", probe, 200, input),
      await call("PUT", path, 200, input),
      await call("GET", path, 200),
      await call("POST", include, 200),
      await call("DELETE", one, 200),
    ];
    expect(JSON.stringify(answers)).not.toContain("ent_svc_");
    expect(answers[0]).toMatchObject({ repos: [{ slug: "et/acme/web", host }] });
    expect(answers[4]).toMatchObject({ hosts: [], cleanup: { token: "done" } });
    await call("DELETE", one, 404);

    writeFileSync(env.GIT_CONFIG_GLOBAL, "[broken\n");
    await call("POST", include, 500);
    writeFileSync(forgesPath, "{ nope");
    for (const [method, route, body] of routes)
      if (route !== probe) await call(method, route, 409, body);

    // A directory where the temporary file goes: the entry is read, but can't be written back.
    const blocked = join(dir, "blocked.json");
    writeFileSync(blocked, JSON.stringify({ [host]: { type: "entire" } }));
    mkdirSync(`${blocked}.tmp`);
    s.deps.entireConnection = make(blocked);
    await call("DELETE", one, 500);
    await call("PUT", path, 500, input);
  } finally {
    s.deps.entireConnection = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("leitrechner PUT commits selection and emits the same status as GET without metadata becoming a rule", async () => {
  const r = configRepo(s.tmpRoot);
  const at = `/api/repo-config?repo=${encodeURIComponent(r.b)}`;
  const resolver = s.deps.resolveForge;
  s.deps.resolveForge = () => configForge().forge;
  try {
    const before = configGit(r.origin, "rev-parse", "main");
    const frames = await collectEvents(s, token, async () => {
      const view = (await request(
        "PUT",
        "/api/repo-config",
        200,
        { leitrechner: "ffffffff-ffff-4fff-8fff-ffffffffffff", criticAllPrs: true },
        at,
      )) as any;
      expect(view.leitrechner).toBe("ffffffff-ffff-4fff-8fff-ffffffffffff");
      expect(view.leitrechnerStatus).toMatchObject({
        instanceId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
        role: "unknown",
        allowed: true,
        reachable: null,
      });
      expect(view.fieldSources.leitrechner).toBe("repo");
      expect(view.fieldSources.leitrechnerStatus).toBeUndefined();
    });
    expect(configGit(r.origin, "rev-list", "--count", `${before}..main`)).toBe("1");
    const frame = frames.find((f) => f.event === "repo:leitrechner");
    expect(frame).toBeDefined();
    validateEvent("repo:leitrechner", frame!.data);
    const read = (await request("GET", "/api/repo-config", 200, undefined, at)) as any;
    expect((frame!.data as any).leitrechnerStatus).toEqual(read.leitrechnerStatus);
    await request("PUT", "/api/repo-config", 400, { leitrechner: " id " }, at);
    await request("PUT", "/api/repo-config", 400, { leitrechner: 8 }, at);
    const clear = (await request("PUT", "/api/repo-config", 200, { leitrechner: null }, at)) as any;
    expect(clear.leitrechnerStatus).toMatchObject({ role: "unassigned", allowed: true });
  } finally {
    s.deps.resolveForge = resolver;
    r.close();
  }
});

test("Codex speed settings contract exposes availability and a preference for full tokens only", async () => {
  const options = "/api/settings/codex-speed";
  const settings = "/api/settings";
  const saved = config.defaultCodexSpeed;
  const { token: reader } = await mintToken(s, cookie, "Codex speed reader", "read");
  const original = s.deps.service.codexFastAvailability;
  s.deps.service.codexFastAvailability = async () => ({ reason: "model" });
  try {
    expect(await request("GET", options, 200)).toEqual({
      fastUnavailable: "model",
    });
    await request("GET", options, 403, undefined, options, bearer(reader));
    await request("PATCH", settings, 403, { defaultCodexSpeed: "fast" }, settings, bearer(reader));
    await request("PATCH", settings, 409, { defaultCodexSpeed: "fast" });
    expect(await request("PATCH", settings, 200, { defaultCodexSpeed: "codex" })).toMatchObject({
      defaultCodexSpeed: "codex",
    });
  } finally {
    config.defaultCodexSpeed = saved;
    s.deps.service.codexFastAvailability = original;
  }
});

test("repo secrets contract lists, saves and deletes without ever returning a value", async () => {
  const path = "/api/repo-secrets";
  const at = `${path}?repo=${encodeURIComponent(s.validRepo)}`;
  const del = (name: string) => `${at}&name=${name}`;
  const saved = s.deps.agentSecrets;
  try {
    s.deps.agentSecrets = undefined;
    await request("GET", path, 503, undefined, at);
    await request("PUT", path, 503, { name: "TOKEN", value: "x" }, at);
    await request("DELETE", path, 503, undefined, del("TOKEN"));
    s.deps.agentSecrets = new AgentSecretStore(join(s.tmpRoot, "agent-secrets.json"));
    await s.deps.agentSecrets.load();
    expect(await request("PUT", path, 200, { name: "TOKEN", value: "hunter2\n" }, at)).toEqual({
      name: "TOKEN",
      updatedAt: expect.any(Number),
    });
    const list = (await request("GET", path, 200, undefined, at)) as any;
    expect(list.secrets).toEqual([
      { name: "TOKEN", updatedAt: expect.any(Number), lastInjectedAt: null },
    ]);
    expect(JSON.stringify(list)).not.toContain("hunter2");
    await request("GET", path, 400, undefined, `${path}?repo=`);
    await request("PUT", path, 400, { name: "1BAD", value: "x" }, at);
    await request("DELETE", path, 400, undefined, del("bad-name"));
    expect(await request("DELETE", path, 200, undefined, del("TOKEN"))).toEqual({ deleted: true });
  } finally {
    s.deps.agentSecrets = saved;
  }
});

test("settings owns a full unauthenticated sweep and its exception coverage", async () => {
  for (const op of OPS.filter((o) => o.endsWith(" 401"))) {
    const [method, path] = op.split(" ") as [string, string];
    await request(method, path, 401, method === "GET" ? undefined : {}, undefined, {});
  }
  expect(OPS.length).toBeGreaterThan(35);
  expect(EVENTS).toContain("diagnostics:status");
  expect(EVENTS).toContain("repo-bootstrap:update");
  expect(EVENTS.filter((event) => event.includes("-update:"))).toHaveLength(6);
  const seen = coverage();
  expect(OPS.filter((o) => !seen.operations.has(o))).toEqual([]);
  expect(EVENTS.filter((e) => !seen.events.has(e))).toEqual([]);
  for (const status of [200, 400, 401])
    expect(seen.operations.has(`PATCH /api/settings ${status}`)).toBe(true);
});

test("resource settings contract round-trips partial changes and rejects invalid thresholds", async () => {
  const listPath = config.heavyListPath;
  const shimDir = config.slotShimDir;
  config.heavyListPath = join(s.tmpRoot, "heavy-list", "list.json");
  config.slotShimDir = join(s.tmpRoot, "slot-shims");
  try {
    const result = await request("PATCH", "/api/settings", 200, {
      heavySlot: {
        enabled: false,
        slots: 2,
        waitMinutes: 5,
        heavyList: { custom: [{ command: "mycheck", subcommands: [] }], disabled: ["cargo"] },
      },
    });
    expect(result).toMatchObject({ heavySlot: { enabled: false, slots: 2, waitMinutes: 5 } });
    await request("PATCH", "/api/settings", 400, { heavySlot: { brake: { psiFullMax: 101 } } });
    const view = await request("GET", "/api/settings", 200);
    expect(view).toMatchObject({ heavySlot: { slots: 2, heavyList: { disabled: ["cargo"] } } });
  } finally {
    config.heavyListPath = listPath;
    config.slotShimDir = shimDir;
  }
});
