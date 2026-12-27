import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../../app.css";
import ActionBar from "#lib/components/ActionBar.svelte";
import { buildWrappedDemo } from "#lib/demo/seed-wrapped.js";
import { m } from "#lib/paraglide/messages.js";
import CornerPrompt from "./CornerPrompt.svelte";

const PROMPTS = [
  { name: "Wrapped offer", shouldPrompt: false, label: () => m.wrapped_title({ year: "2025" }) },
  { name: "star prompt", shouldPrompt: true, label: () => m.star_prompt_title() },
];

/** The action bar where the shell puts it: at the viewport bottom, inside the shell's padding. */
function renderBar(mobile: boolean): DOMRect {
  const shell = document.createElement("div");
  shell.style.cssText = "position:fixed;left:22px;right:22px;bottom:22px";
  document.body.append(shell);
  render(ActionBar, {
    target: shell,
    props: { mobile, onnew: () => {}, onbacklog: () => {}, onflow: () => {}, onmenu: () => {} },
  });
  return shell.querySelector(".rank")!.parentElement!.getBoundingClientRect();
}

async function renderPrompt({ shouldPrompt, label }: (typeof PROMPTS)[number]): Promise<DOMRect> {
  render(CornerPrompt, { props: { star: { shouldPrompt, starred: false }, onresolve: () => {} } });
  const prompt = page.getByRole("dialog", { name: label() });
  await expect.element(prompt).toBeInTheDocument();
  const el = prompt.element();
  // The star prompt slides in; measure where it rests.
  await Promise.all(el.getAnimations().map((a) => a.finished));
  return el.getBoundingClientRect();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2025, 11, 5) });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      Response.json(
        url === "/api/stats-import"
          ? { offer: null, running: null, last: null }
          : buildWrappedDemo(2025),
      ),
    ),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.innerHTML = "";
});

describe.each(PROMPTS)("CornerPrompt: $name", (prompt) => {
  it("sits above the desktop action bar, on its left edge", async () => {
    await page.viewport(1280, 900);
    const bar = renderBar(false);
    const rect = await renderPrompt(prompt);
    expect(rect.bottom).toBeLessThanOrEqual(bar.top);
    expect(rect.left).toBeCloseTo(bar.left, 0);
  });

  it("sits above the phone action bar", async () => {
    await page.viewport(390, 844);
    const bar = renderBar(true);
    const rect = await renderPrompt(prompt);
    expect(rect.bottom).toBeLessThanOrEqual(bar.top);
    expect(rect.left).toBeCloseTo(16, 0);
  });

  it("keeps to the corner when there is no action bar", async () => {
    await page.viewport(1280, 900);
    const rect = await renderPrompt(prompt);
    expect(rect.left).toBeCloseTo(16, 0);
    expect(innerHeight - rect.bottom).toBeCloseTo(16, 0);
  });
});
