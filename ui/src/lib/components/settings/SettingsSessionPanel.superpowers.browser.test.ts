import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../../app.css";
import { putAttendedSuperpowers } from "#lib/api.js";
import { m } from "#lib/paraglide/messages.js";
import { toasts } from "#lib/toasts.svelte.js";

vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return { ...actual, putAttendedSuperpowers: vi.fn() };
});

const { default: SettingsSessionPanel } = await import("./SettingsSessionPanel.svelte");

const toggle = () => page.getByRole("switch", { name: m.settings_attended_superpowers_label() });

afterEach(() => {
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("SettingsSessionPanel: superpowers in attended sessions", () => {
  it("is off by default and shows the saved state after a toggle", async () => {
    vi.mocked(putAttendedSuperpowers).mockResolvedValue({ attendedSuperpowers: true });
    render(SettingsSessionPanel, { payload: null });
    await expect.element(toggle()).toHaveAttribute("aria-checked", "false");
    await toggle().click();
    expect(putAttendedSuperpowers).toHaveBeenCalledWith(true);
    await expect.element(toggle()).toHaveAttribute("aria-checked", "true");
  });

  it("keeps the old state and says so when the save fails", async () => {
    const info = vi.spyOn(toasts, "info");
    vi.mocked(putAttendedSuperpowers).mockRejectedValue(new Error("500"));
    render(SettingsSessionPanel, { payload: null });
    await toggle().click();
    await vi.waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        m.settings_attended_superpowers_save_failed(),
        expect.objectContaining({ alert: true }),
      ),
    );
    await expect.element(toggle()).toHaveAttribute("aria-checked", "false");
  });
});
