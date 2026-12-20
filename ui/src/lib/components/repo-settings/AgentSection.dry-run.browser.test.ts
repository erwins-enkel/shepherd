import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../../app.css";
import { getAutonomyProbe, startAutonomyProbe } from "#lib/api.js";
import { m } from "#lib/paraglide/messages.js";
import { repoConfig } from "#lib/reviews.svelte.js";
import type { Settings } from "#lib/types.js";

vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return {
    ...actual,
    getAutonomyProbe: vi.fn(),
    startAutonomyProbe: vi.fn(),
  };
});

const { default: AgentSection } = await import("./AgentSection.svelte");
const mockStart = vi.mocked(startAutonomyProbe);
const mockProbe = vi.mocked(getAutonomyProbe);

// #4598: picking Autonomous offers a dry run first; skipping it is allowed.
let n = 0;
let repo = "";
let save: ReturnType<typeof vi.spyOn>;

const sandboxSelect = () =>
  page.getByRole("combobox", { name: m.automation_sandbox_profile_label() });

beforeEach(() => {
  repo = `/repo/dry-run-${++n}`;
  repoConfig.sandboxProfile = { ...repoConfig.sandboxProfile, [repo]: "standard" };
  mockStart.mockReset();
  mockProbe.mockReset();
  mockProbe.mockResolvedValue(null);
  mockStart.mockResolvedValue({ sessionId: "s1" });
  save = vi.spyOn(repoConfig, "setSandboxProfile").mockResolvedValue(undefined);
});

afterEach(() => {
  save.mockRestore();
  document.body.innerHTML = "";
});

function show() {
  render(AgentSection, { repoPath: repo, globals: {} as Settings });
}

describe("AgentSection dry-run offer (#4598)", () => {
  it("picking Autonomous offers the dry run and writes nothing yet", async () => {
    show();
    await sandboxSelect().selectOptions("autonomous");
    await expect
      .element(page.getByRole("button", { name: m.autonomy_probe_dry_run_first() }))
      .toBeVisible();
    expect(save).not.toHaveBeenCalled();
  });

  it("Dry run first starts the probe without switching the profile", async () => {
    show();
    await sandboxSelect().selectOptions("autonomous");
    await page.getByRole("button", { name: m.autonomy_probe_dry_run_first() }).click();
    expect(mockStart).toHaveBeenCalledWith(repo);
    expect(save).not.toHaveBeenCalled();
    await expect
      .element(page.getByRole("button", { name: m.autonomy_probe_dry_run_first() }))
      .not.toBeInTheDocument();
  });

  it("Switch without dry run writes the profile", async () => {
    show();
    await sandboxSelect().selectOptions("autonomous");
    await page.getByRole("button", { name: m.autonomy_probe_skip() }).click();
    expect(save).toHaveBeenCalledWith(repo, "autonomous");
    expect(mockStart).not.toHaveBeenCalled();
  });

  it("any other pick writes straight through", async () => {
    show();
    await sandboxSelect().selectOptions("trusted");
    expect(save).toHaveBeenCalledWith(repo, "trusted");
    expect(
      page.getByRole("button", { name: m.autonomy_probe_dry_run_first() }).elements(),
    ).toHaveLength(0);
  });
});
