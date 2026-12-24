import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../../app.css";
import { m } from "#lib/paraglide/messages.js";
import { buildWrappedDemo } from "#lib/demo/seed-wrapped.js";
import { toasts } from "#lib/toasts.svelte.js";
import WrappedOffer from "./WrappedOffer.svelte";

const december = new Date(2025, 11, 5);
const full = buildWrappedDemo(2025);

function serve(body: unknown, status = 200) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
const offer = () => page.getByRole("dialog", { name: m.wrapped_title({ year: "2025" }) });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.innerHTML = "";
});

describe("WrappedOffer", () => {
  it("links to the ending year in December and stays dismissed on this device", async () => {
    const fetchMock = serve(full);
    render(WrappedOffer, { props: { now: december } });
    await expect
      .element(page.getByRole("link", { name: m.wrapped_offer_open() }))
      .toHaveAttribute("href", "/wrapped?year=2025");
    await page.getByRole("button", { name: m.wrapped_offer_dismiss() }).click();
    await expect.element(offer()).not.toBeInTheDocument();
    expect(toasts.items.map((t) => t.text)).toEqual([m.wrapped_offer_dismissed()]);

    render(WrappedOffer, { props: { now: new Date(2026, 0, 5) } });
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("asks for nothing out of season", async () => {
    const fetchMock = serve(full);
    render(WrappedOffer, { props: { now: new Date(2025, 10, 30) } });
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("offers nothing when there is no card to show or the read fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const empty = Object.fromEntries(Object.keys(full).map((k) => [k, null]));
    const read = serve(empty);
    render(WrappedOffer, { props: { now: december } });
    await expect.poll(() => read.mock.calls.length).toBe(1);
    expect(warn).not.toHaveBeenCalled();
    serve({ error: "boom" }, 500);
    render(WrappedOffer, { props: { now: december } });
    await expect.poll(() => warn.mock.calls.length).toBe(1);
    expect(offer().elements()).toHaveLength(0);
  });
});
