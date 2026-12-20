import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../../app.css";
import { getAutonomyProbe, getRepoConfig, putRepoConfig } from "#lib/api.js";
import { m } from "#lib/paraglide/messages.js";
import type { AutonomyProbe } from "#lib/types.js";

vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return {
    ...actual,
    getAutonomyProbe: vi.fn(),
    getRepoConfig: vi.fn(),
    putRepoConfig: vi.fn(),
  };
});

const { default: AutonomyProbeReport } = await import("./AutonomyProbeReport.svelte");
const mockProbe = vi.mocked(getAutonomyProbe);
const mockConfig = vi.mocked(getRepoConfig);
const mockPut = vi.mocked(putRepoConfig);

// repoConfig is a module singleton, so every test uses its own repo.
let n = 0;
let repo = "";

const reported = (over: Partial<AutonomyProbe> = {}): AutonomyProbe => ({
  sessionId: "s1",
  startedAt: 1,
  reportedAt: 2,
  status: "reported",
  sandboxApplied: "autonomous",
  egressApplied: true,
  report: {
    install: { command: "bun install", exitCode: 0, summary: "" },
    check: { command: "bash scripts/check.sh", exitCode: 1, summary: "2 tests failed" },
    missingEnv: [{ test: "billing › charge", vars: ["STRIPE_KEY"], evidence: "STRIPE_KEY unset" }],
  },
  facts: { commitsAhead: 0, dirtyPaths: [] },
  published: { branchOnRemote: false, pr: null },
  blocked: [
    { host: "registry.npmjs.org", allowed: false },
    { host: "corp.example.com", allowed: true },
  ],
  ...over,
});

const allowBtn = (host: string) =>
  page.getByRole("button", { name: m.egress_blocked_allow_host({ host }) });

beforeEach(() => {
  repo = `/repo/probe-${++n}`;
  mockProbe.mockReset();
  mockPut.mockReset();
  mockConfig.mockReset();
  mockConfig.mockResolvedValue({ egressExtraHosts: ["corp.example.com"] } as never);
  mockPut.mockImplementation(async (_repo, patch) => ({ ...patch }) as never);
});

afterEach(() => {
  document.body.innerHTML = "";
});

const props = () => ({ repoPath: repo, onrunagain: vi.fn(), onswitch: vi.fn() });

describe("AutonomyProbeReport", () => {
  it("renders nothing before the repo's first probe", async () => {
    mockProbe.mockResolvedValue(null);
    render(AutonomyProbeReport, props());
    await expect.poll(() => mockProbe.mock.calls.length).toBeGreaterThan(0);
    expect(document.querySelector('[data-testid="autonomy-probe-report"]')).toBeNull();
  });

  it("shows install/check results and missing env vars, and writes nothing on render", async () => {
    mockProbe.mockResolvedValue(reported());
    render(AutonomyProbeReport, props());
    await expect.element(page.getByText("bash scripts/check.sh")).toBeVisible();
    await expect.element(page.getByText(m.autonomy_probe_exit({ code: 1 }))).toBeVisible();
    await expect.element(page.getByText("STRIPE_KEY", { exact: true })).toBeVisible();
    await expect.element(allowBtn("registry.npmjs.org")).toBeEnabled();
    expect(
      page
        .getByRole("button", { name: m.egress_blocked_allow_host({ host: "corp.example.com" }) })
        .elements(),
    ).toHaveLength(0);
    expect(mockPut).not.toHaveBeenCalled();
  });

  it("adds a blocked host to the extra hosts only on the operator's click", async () => {
    mockProbe.mockResolvedValue(reported());
    render(AutonomyProbeReport, props());
    await allowBtn("registry.npmjs.org").click();
    expect(mockPut).toHaveBeenCalledTimes(1);
    expect(mockPut).toHaveBeenCalledWith(repo, {
      egressExtraHosts: ["corp.example.com", "registry.npmjs.org"],
    });
  });

  it("warns when the probe published something or left changes behind", async () => {
    mockProbe.mockResolvedValue(
      reported({
        published: { branchOnRemote: true, pr: { number: 9, url: "https://x/pr/9" } },
        facts: { commitsAhead: 1, dirtyPaths: ["a.ts"] },
      }),
    );
    render(AutonomyProbeReport, props());
    await expect.element(page.getByText(m.autonomy_probe_published())).toBeVisible();
    await expect.element(page.getByText("PR #9")).toBeVisible();
    await expect
      .element(page.getByText(m.autonomy_probe_changed({ commits: 1, files: 1 })))
      .toBeVisible();
  });

  it("offers Switch and Run again once done", async () => {
    mockProbe.mockResolvedValue(reported());
    const p = props();
    render(AutonomyProbeReport, p);
    await page.getByRole("button", { name: m.autonomy_probe_switch() }).click();
    expect(p.onswitch).toHaveBeenCalled();
    await page.getByRole("button", { name: m.autonomy_probe_run_again() }).click();
    expect(p.onrunagain).toHaveBeenCalled();
  });
});
