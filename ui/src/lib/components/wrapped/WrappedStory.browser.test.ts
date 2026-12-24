import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import "../../../app.css";
import "./wrapped.css";
import { m } from "#lib/paraglide/messages.js";
import { buildWrappedDemo } from "#lib/demo/seed-wrapped.js";
import type { Wrapped } from "#lib/types.js";
import WrappedStory from "./WrappedStory.svelte";

const goto = vi.hoisted(() => vi.fn());
vi.mock("$app/navigation", () => ({ goto }));

const full = buildWrappedDemo(2025);
const heading = () => document.querySelector("h1")?.textContent;
const segments = () => document.querySelectorAll(".progress span").length;
const next = () => page.getByRole("button", { name: m.wrapped_next() });

function mount(wrapped: Wrapped = full) {
  // The story fills its stage, so it needs one with a size.
  const stage = document.createElement("div");
  stage.className = "wrapped";
  stage.style.cssText = "position: fixed; inset: 0";
  document.body.append(stage);
  render(WrappedStory, { props: { wrapped }, target: stage });
}

beforeEach(() => goto.mockReset());
afterEach(() => {
  document.body.innerHTML = "";
});

describe("WrappedStory", () => {
  it("walks all cards with one button that keeps the focus, then starts over", async () => {
    mount();
    expect(segments()).toBe(11);
    expect(document.activeElement?.tagName).toBe("H1");
    await page.getByRole("button", { name: m.wrapped_start() }).click();
    for (let n = 2; n < 11; n++) {
      await expect
        .element(page.getByText(`${m.wrapped_position({ n, total: 11 })}:`))
        .toBeInTheDocument();
      await expect.element(next()).toHaveFocus();
      await next().click();
    }
    const again = page.getByRole("button", { name: m.wrapped_again() });
    await expect.element(again).toHaveFocus();
    await again.click();
    await expect.poll(heading).toBe(m.wrapped_cover_name());
    await expect
      .element(page.getByRole("link", { name: m.wrapped_close() }))
      .toHaveAttribute("href", "/");
  });

  it("moves with the arrow keys, stops at the ends and leaves on Escape", async () => {
    mount();
    const cover = heading();
    await userEvent.keyboard("{ArrowLeft}");
    expect(heading()).toBe(cover);
    await userEvent.keyboard("{ArrowRight}{ArrowRight}");
    await expect.poll(heading).toBe(m.wrapped_tokens_title());
    await userEvent.keyboard("{ArrowLeft}");
    await expect.poll(heading).toBe(m.wrapped_tasks_title());
    expect(goto).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    expect(goto).toHaveBeenCalledWith("/");
  });

  it("puts the focus on the button when Back disappears on the first card", async () => {
    mount();
    await userEvent.keyboard("{ArrowRight}");
    await page.getByRole("button", { name: m.wrapped_back() }).click();
    await expect.element(page.getByRole("button", { name: m.wrapped_start() })).toHaveFocus();
  });

  it("drops cards without data from the progress bar", () => {
    mount({ ...full, reviews: null, speed: null, bleat: null, blackSheep: null });
    expect(segments()).toBe(7);
  });

  it.each([3, 17, 131])("draws exactly %i sheep for the stampede", async (sessions) => {
    mount({ ...full, busiest: { ...full.busiest!, sessions } });
    await userEvent.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}");
    const herd = page.getByRole("img", {
      name: m.wrapped_busiest_chart({ count: String(sessions) }),
    });
    await expect.element(herd).toBeInTheDocument();
    expect(herd.element().querySelectorAll("[data-sheep]")).toHaveLength(sessions);
  });

  it("describes its charts in words", async () => {
    mount();
    await userEvent.keyboard("{ArrowRight}");
    await expect
      .element(
        page.getByRole("img", { name: m.wrapped_tasks_chart({ month: "October", count: "82" }) }),
      )
      .toBeInTheDocument();
  });
});
