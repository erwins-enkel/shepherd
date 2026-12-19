import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../app.css";
import { m } from "#lib/paraglide/messages.js";

vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return { ...actual, getLastingConstraints: vi.fn(), removeLastingConstraint: vi.fn() };
});

const { default: LastingConstraints } = await import("./LastingConstraints.svelte");
const { getLastingConstraints, removeLastingConstraint } = await import("#lib/api.js");
const mockList = vi.mocked(getLastingConstraints);
const mockRemove = vi.mocked(removeLastingConstraint);

const row = (id: string, text: string, sessionId = "s1") => ({
  id,
  sessionId,
  text,
  createdAt: 1,
});

beforeEach(() => {
  mockList.mockReset();
  mockRemove.mockReset();
});
afterEach(() => {
  document.body.innerHTML = "";
});

describe("LastingConstraints (#4590)", () => {
  it("renders nothing for a session without lasting steers", async () => {
    mockList.mockResolvedValue([]);
    render(LastingConstraints, { sessionId: "empty" });
    await expect.poll(() => mockList).toHaveBeenCalledWith("empty");
    expect(document.querySelector(".lasting")).toBeNull();
  });

  it("lists them behind a toggle and removes one", async () => {
    mockList.mockResolvedValue([row("a", "never touch src/a.ts"), row("b", "German copy only")]);
    mockRemove.mockResolvedValue();
    render(LastingConstraints, { sessionId: "s1" });
    const head = page.getByRole("button", { name: new RegExp(m.lasting_constraints_title()) });
    await expect.element(head).toBeVisible();
    await head.click();
    await expect.element(page.getByText("never touch src/a.ts")).toBeVisible();
    await page.getByRole("button", { name: m.lasting_constraints_remove_aria() }).first().click();
    expect(mockRemove).toHaveBeenCalledWith("s1", "a");
    await expect.poll(() => document.querySelectorAll(".lasting li").length).toBe(1);
    expect(document.querySelector(".lasting li .text")?.textContent).toBe("German copy only");
  });
});
