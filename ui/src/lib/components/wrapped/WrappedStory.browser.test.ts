import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tick } from "svelte";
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

const frame = () => document.querySelector<HTMLElement>(".frame")!;
/** Drag a finger from the middle of the card by dx/dy, then lift it (or have it cancelled). */
function drag(dx: number, dy = 0, end: "touchend" | "touchcancel" = "touchend") {
  const target = document.querySelector("h1")!;
  const fire = (type: string, x = 200, y = 300) => {
    const lifted = type === end;
    const touch = new Touch({ identifier: 1, target, clientX: x, clientY: y });
    target.dispatchEvent(
      new TouchEvent(type, { bubbles: true, cancelable: true, touches: lifted ? [] : [touch] }),
    );
  };
  fire("touchstart");
  fire("touchmove", 200 + dx / 2, 300 + dy / 2);
  fire("touchmove", 200 + dx, 300 + dy);
  return () => fire(end);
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

  it("pages with a sideways swipe, following the finger", async () => {
    mount();
    const lift = drag(-120);
    await expect.poll(() => frame().style.transform).toBe("translateX(-120px)");
    lift();
    await expect.poll(heading).toBe(m.wrapped_tasks_title());
    expect(frame().style.transform).toBe("");
    await expect.element(next()).toHaveFocus();
    drag(120)();
    await expect.poll(heading).toBe(m.wrapped_cover_name());
  });

  it("stays put on a vertical drag, a cancelled swipe and past both ends", async () => {
    mount();
    drag(120)();
    await tick();
    expect(heading()).toBe(m.wrapped_cover_name());
    drag(-120, 200)();
    await tick();
    expect(heading()).toBe(m.wrapped_cover_name());
    drag(-120, 0, "touchcancel")();
    await tick();
    expect(heading()).toBe(m.wrapped_cover_name());
    await userEvent.keyboard("{ArrowRight>10/}");
    const end = page.getByText(`${m.wrapped_position({ n: 11, total: 11 })}:`);
    await expect.element(end).toBeInTheDocument();
    drag(-120)();
    await tick();
    await expect.element(end).toBeInTheDocument();
    expect(frame().style.transform).toBe("");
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
