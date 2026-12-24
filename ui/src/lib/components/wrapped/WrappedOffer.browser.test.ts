import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../../app.css";
import { m } from "#lib/paraglide/messages.js";
import { buildWrappedDemo } from "#lib/demo/seed-wrapped.js";
import { offerText } from "#lib/stats-import.js";
import { toasts } from "#lib/toasts.svelte.js";
import WrappedOffer from "./WrappedOffer.svelte";

const december = new Date(2025, 11, 5);
const full = buildWrappedDemo(2025);

const noImport = { offer: null, running: null, last: null };
const olderDays = { certain: true, backupsFrom: "2025-03-31", statsFrom: "2025-07-01" };

function serve(body: unknown, status = 200, statsImport: unknown = noImport) {
  const fetchMock = vi.fn(async (url: string) =>
    url === "/api/stats-import"
      ? new Response(JSON.stringify(statsImport), { status: statsImport ? 200 : 500 })
      : new Response(JSON.stringify(body), { status }),
  );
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
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/wrapped?year=2025",
      "/api/stats-import",
    ]);
  });

  it("adds a line when backups may hold older days, gone with the prompt", async () => {
    serve(full, 200, { ...noImport, offer: olderDays });
    render(WrappedOffer, { props: { now: december } });
    await expect.element(page.getByText(offerText(olderDays))).toBeInTheDocument();
    await page.getByRole("button", { name: m.wrapped_offer_dismiss() }).click();
    await expect.element(page.getByText(offerText(olderDays))).not.toBeInTheDocument();
  });

  it("keeps the recap offer when the backups can't be checked", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    serve(full, 200, null);
    render(WrappedOffer, { props: { now: december } });
    await expect.poll(() => warn.mock.calls.length).toBe(1);
    await expect.element(offer()).toBeInTheDocument();
    expect(page.getByRole("button", { name: m.statsimport_open() }).elements()).toHaveLength(0);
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
