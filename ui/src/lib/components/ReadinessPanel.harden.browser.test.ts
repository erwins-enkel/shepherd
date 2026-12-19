import { describe, it, expect, vi, beforeEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../app.css";
import ReadinessPanel from "./ReadinessPanel.svelte";
import { m } from "#lib/paraglide/messages.js";
import { toasts } from "#lib/toasts.svelte.js";

const getHardenPrompt = vi.fn<(repo: string) => Promise<{ prompt: string }>>();
const pending = vi.hoisted(() => () => new Promise<never>(() => {}));
vi.mock("#lib/api.js", async (orig) => ({
  ...((await orig()) as object),
  // The scorecard fails to load: the footer (with the harden button) still shows.
  getReadiness: () => Promise.reject(new Error("offline")),
  getForgeReadiness: pending,
  getFrameworkDrift: pending,
  getRepoAgentConfig: pending,
  getRepoBootstrap: pending,
  getHardenPrompt: (repo: string) => getHardenPrompt(repo),
}));

beforeEach(() => {
  getHardenPrompt.mockReset();
});

describe("ReadinessPanel — Harden for unattended (#4597)", () => {
  it("seeds an attended session with the server's directive", async () => {
    getHardenPrompt.mockResolvedValue({ prompt: "<harden-directive>x</harden-directive>" });
    const onadopt = vi.fn();
    render(ReadinessPanel, { repoPath: "/r", onadopt });
    await page.getByRole("button", { name: m.readiness_harden_button() }).click();
    await vi.waitFor(() =>
      expect(onadopt).toHaveBeenCalledWith("/r", "<harden-directive>x</harden-directive>", {
        attended: true,
      }),
    );
    expect(getHardenPrompt).toHaveBeenCalledWith("/r");
  });

  it("toasts and starts nothing when the directive can't be composed", async () => {
    getHardenPrompt.mockRejectedValue(new Error("500"));
    const info = vi.spyOn(toasts, "info");
    const onadopt = vi.fn();
    render(ReadinessPanel, { repoPath: "/r", onadopt });
    await page.getByRole("button", { name: m.readiness_harden_button() }).click();
    await vi.waitFor(() =>
      expect(info).toHaveBeenCalledWith(m.readiness_harden_error(), expect.anything()),
    );
    expect(onadopt).not.toHaveBeenCalled();
  });
});
