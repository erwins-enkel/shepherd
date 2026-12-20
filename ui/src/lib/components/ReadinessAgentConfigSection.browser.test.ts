import { describe, it, expect, vi, beforeEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../app.css";
import ReadinessAgentConfigSection from "./ReadinessAgentConfigSection.svelte";
import type { RepoAgentConfig } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";

const getRepoAgentConfig = vi.fn<(repo: string) => Promise<RepoAgentConfig>>();
vi.mock("#lib/api.js", async (orig) => ({
  ...((await orig()) as object),
  getRepoAgentConfig: (repo: string) => getRepoAgentConfig(repo),
}));

beforeEach(() => {
  getRepoAgentConfig.mockReset();
});

describe("ReadinessAgentConfigSection", () => {
  it("scans on mount and lists the repo's MCP servers", async () => {
    getRepoAgentConfig.mockResolvedValue({
      tier: "trusted",
      files: [
        {
          path: ".mcp.json",
          status: "ok",
          hooks: [],
          allow: [],
          sandbox: [],
          mcpServers: [{ name: "db", transport: "stdio", detail: "npx db-mcp" }],
          mcpSettings: null,
          malformed: [],
          truncated: false,
        },
      ],
    });
    render(ReadinessAgentConfigSection, { repoPath: "/r" });
    await expect.element(page.getByText("npx db-mcp")).toBeVisible();
    await expect.element(page.getByText(m.repoagentcfg_trusted_warning())).toBeVisible();
    expect(getRepoAgentConfig).toHaveBeenCalledWith("/r");
  });

  it("says so when the repo defines nothing", async () => {
    getRepoAgentConfig.mockResolvedValue({ tier: "standard", files: [] });
    render(ReadinessAgentConfigSection, { repoPath: "/r" });
    await expect.element(page.getByText(m.repoagentcfg_none())).toBeVisible();
  });

  it("shows a load error", async () => {
    getRepoAgentConfig.mockImplementation(async () => {
      throw new Error("x");
    });
    render(ReadinessAgentConfigSection, { repoPath: "/r" });
    await expect.element(page.getByText(m.repoagentcfg_scan_error())).toBeVisible();
  });
});
