import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../../app.css";
import { putPromptExperiment } from "#lib/api.js";
import { m } from "#lib/paraglide/messages.js";
import type { Settings } from "#lib/types.js";

vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return { ...actual, putPromptExperiment: vi.fn() };
});

const { default: SettingsPromptExperimentsBlock } =
  await import("./SettingsPromptExperimentsBlock.svelte");

const payload = {
  promptExperiments: [
    { id: "superpowers-off-attended", enabled: false },
    { id: "unknown-to-this-ui", enabled: true },
  ],
} as Settings;

afterEach(() => {
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("SettingsPromptExperimentsBlock", () => {
  it("turns an experiment on through the API and shows the saved state", async () => {
    vi.mocked(putPromptExperiment).mockResolvedValue({
      promptExperiments: [{ id: "superpowers-off-attended", enabled: true }],
    });
    render(SettingsPromptExperimentsBlock, { payload });
    const sw = page.getByRole("switch", { name: m.settings_prompt_experiment_superpowers_label() });
    await expect.element(sw).toHaveAttribute("aria-checked", "false");
    await sw.click();
    expect(putPromptExperiment).toHaveBeenCalledWith("superpowers-off-attended", true);
    await expect.element(sw).toHaveAttribute("aria-checked", "true");
  });

  it("keeps the old state when the save fails", async () => {
    vi.mocked(putPromptExperiment).mockRejectedValue(new Error("500"));
    render(SettingsPromptExperimentsBlock, { payload });
    const sw = page.getByRole("switch", { name: m.settings_prompt_experiment_superpowers_label() });
    await sw.click();
    expect(putPromptExperiment).toHaveBeenCalledOnce();
    await expect.element(sw).toHaveAttribute("aria-checked", "false");
  });

  it("shows only experiments it has copy for", async () => {
    render(SettingsPromptExperimentsBlock, { payload });
    await expect.element(page.getByRole("switch")).toBeVisible();
    expect(page.getByRole("switch").elements()).toHaveLength(1);
  });
});
