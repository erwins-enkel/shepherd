import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../../app.css";
import { m } from "#lib/paraglide/messages.js";
import { dismissWrapped } from "#lib/wrapped.js";
import WrappedMenuRow from "./WrappedMenuRow.svelte";

const goto = vi.hoisted(() => vi.fn());
vi.mock("$app/navigation", () => ({ goto }));

beforeEach(() => goto.mockReset());
afterEach(() => localStorage.clear());

const row = () => page.getByRole("button", { name: m.wrapped_title({ year: "2025" }) });

describe("WrappedMenuRow", () => {
  it.each([new Date(2025, 11, 1), new Date(2026, 0, 31)])(
    "opens the recap in season (%s), also after the offer was dismissed",
    async (now) => {
      dismissWrapped(2025);
      const closeMenu = vi.fn();
      render(WrappedMenuRow, { props: { nowMs: now.getTime(), closeMenu } });
      await row().click();
      expect(closeMenu).toHaveBeenCalledOnce();
      expect(goto).toHaveBeenCalledWith("/wrapped?year=2025");
    },
  );

  it.each([new Date(2025, 10, 30), new Date(2026, 1, 1)])("is absent out of season (%s)", (now) => {
    render(WrappedMenuRow, { props: { nowMs: now.getTime(), closeMenu: vi.fn() } });
    expect(page.getByRole("button").elements()).toHaveLength(0);
  });
});
