import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../app.css";
import { m } from "#lib/paraglide/messages.js";
import { buildWrappedDemo } from "#lib/demo/seed-wrapped.js";
import Page from "./+page.svelte";

vi.mock("$app/state", () => ({ page: { url: new URL("http://localhost/wrapped?year=2025") } }));
vi.mock("$app/navigation", () => ({ goto: vi.fn() }));

const full = buildWrappedDemo(2025);

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("/wrapped", () => {
  it("shows a load failure as an error, and recovers on retry", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(`{"error":"disk on fire"}`, { status: 500 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(full)));
    vi.stubGlobal("fetch", fetchMock);
    render(Page);
    await expect.element(page.getByText(/disk on fire/)).toBeInTheDocument();
    await page.getByRole("button", { name: m.wrapped_error_retry() }).click();
    await expect.element(page.getByText(m.wrapped_cover_body()).first()).toBeInTheDocument();
    expect(fetchMock).toHaveBeenLastCalledWith("/api/wrapped?year=2025");
  });

  it("says so when there is not enough data", async () => {
    const empty = Object.fromEntries(Object.keys(full).map((k) => [k, null]));
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ ...empty, year: 2025 })));
    render(Page);
    await expect
      .element(page.getByRole("heading", { name: m.wrapped_empty_title() }))
      .toBeInTheDocument();
  });
});
