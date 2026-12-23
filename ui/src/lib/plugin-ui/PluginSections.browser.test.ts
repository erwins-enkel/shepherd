// `section` tabs and `form` scopes, mounted through PluginUIRoot as the Settings page does.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import "../../app.css";
import PluginUIRoot from "./PluginUIRoot.svelte";
import type { PluginUINode } from "#lib/types.js";

let bodies: unknown[] = [];
let reply: () => Response = () => new Response("");

beforeEach(() => {
  bodies = [];
  reply = () => new Response("");
  globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(init?.body as string));
    return reply();
  }) as unknown as typeof fetch;
});

const form = (name: string, value: unknown, extra: Record<string, unknown> = {}): PluginUINode => ({
  type: "form",
  children: [
    { type: typeof value === "number" ? "number" : "text-input", props: { name, value, ...extra } },
    {
      type: "action-button",
      props: { label: `Save ${name}`, submit: true, route: { method: "POST", path: name } },
    },
  ],
});
const section = (id: string, children: PluginUINode[], count?: number): PluginUINode => ({
  type: "section",
  props: { id, label: id.toUpperCase(), ...(count === undefined ? {} : { count }) },
  children,
});
const root = (...children: PluginUINode[]): PluginUINode => ({ type: "stack", children });

const button = (c: HTMLElement, label: string) =>
  [...c.querySelectorAll<HTMLButtonElement>(".pui-action")].find(
    (b) => b.textContent?.trim() === label,
  )!;
const tab = (c: HTMLElement, label: string) =>
  [...c.querySelectorAll<HTMLButtonElement>("[role=tab]")].find((b) =>
    b.textContent?.includes(label),
  )!;
function type(c: HTMLElement, index: number, value: string) {
  const el = c.querySelectorAll<HTMLInputElement>(".pui-input")[index]!;
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
}
const valueOf = (c: HTMLElement, index: number) =>
  c.querySelectorAll<HTMLInputElement>(".pui-input")[index]!.value;

describe("sections", () => {
  it("shows one panel at a time and keeps an edit across a tab switch", async () => {
    const node = root(section("one", [form("a", "x")]), section("two", [form("b", "y")], 3));
    const { container } = await render(PluginUIRoot, { pluginId: "p", node });
    const panels = () => [...container.querySelectorAll<HTMLElement>("[role=tabpanel]")];
    expect(panels().map((p) => p.hidden)).toEqual([false, true]);
    expect(tab(container, "TWO").textContent).toContain("3");

    type(container, 0, "edited");
    tab(container, "TWO").click();
    await vi.waitFor(() => expect(panels().map((p) => p.hidden)).toEqual([true, false]));
    tab(container, "ONE").click();
    await vi.waitFor(() => expect(panels()[0]!.hidden).toBe(false));
    expect(valueOf(container, 0)).toBe("edited");
  });

  it("arrow keys move between tabs", async () => {
    const node = root(section("one", []), section("two", []));
    const { container } = await render(PluginUIRoot, { pluginId: "p", node });
    tab(container, "ONE").focus();
    tab(container, "ONE").dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
    );
    await vi.waitFor(() =>
      expect(tab(container, "TWO").getAttribute("aria-selected")).toBe("true"),
    );
    expect(document.activeElement).toBe(tab(container, "TWO"));
  });

  it("a single section is a headed block, not a lone tab", async () => {
    const { container } = await render(PluginUIRoot, {
      pluginId: "p",
      node: root(section("only", [])),
    });
    expect(container.querySelector("[role=tab]")).toBeNull();
    expect(container.querySelector("h4")?.textContent).toBe("ONLY");
  });

  it("a nested section renders as a headed block, not a tab", async () => {
    const node = root({ type: "stack", children: [section("deep", [])] });
    const { container } = await render(PluginUIRoot, { pluginId: "p", node });
    expect(container.querySelector("[role=tab]")).toBeNull();
    expect(container.querySelector("h4")?.textContent).toBe("DEEP");
  });
});

describe("forms", () => {
  it("Save is live only while something changed, and sends only its own fields", async () => {
    const node = root(form("a", "x"), form("b", "y"));
    const { container } = await render(PluginUIRoot, { pluginId: "p", node });
    expect(button(container, "Save a").disabled).toBe(true);
    type(container, 0, "new");
    await vi.waitFor(() => expect(button(container, "Save a").disabled).toBe(false));
    expect(button(container, "Save b").disabled).toBe(true);
    expect(container.textContent).toContain("Unsaved changes");

    type(container, 0, "x");
    await vi.waitFor(() => expect(button(container, "Save a").disabled).toBe(true));

    type(container, 0, "new");
    await vi.waitFor(() => expect(button(container, "Save a").disabled).toBe(false));
    button(container, "Save a").click();
    await vi.waitFor(() => expect(bodies).toEqual([{ a: "new" }]));
  });

  it("the publish after a save shows the stored value, even when it did not change", async () => {
    const node = () => root(form("poll", 5), form("token", "", { secret: true }));
    const r = await render(PluginUIRoot, { pluginId: "p", node: node() });
    type(r.container, 0, "0");
    type(r.container, 1, "s3cret");
    // A timer republish must not touch what is being typed.
    await r.rerender({ pluginId: "p", node: node() });
    expect(valueOf(r.container, 0)).toBe("0");

    button(r.container, "Save poll").click();
    button(r.container, "Save token").click();
    await vi.waitFor(() => expect(bodies).toHaveLength(2));
    await r.rerender({ pluginId: "p", node: node() });
    await vi.waitFor(() => expect(valueOf(r.container, 0)).toBe("5"));
    expect(valueOf(r.container, 1)).toBe("");
    await vi.waitFor(() => expect(button(r.container, "Save poll").disabled).toBe(true));
  });

  it("a failed save keeps the edit through the next publish", async () => {
    reply = () => new Response("Bad value.", { status: 400 });
    const node = () => root(form("a", "x"));
    const r = await render(PluginUIRoot, { pluginId: "p", node: node() });
    type(r.container, 0, "bad");
    await vi.waitFor(() => expect(button(r.container, "Save a").disabled).toBe(false));
    button(r.container, "Save a").click();
    await vi.waitFor(() => expect(bodies).toHaveLength(1));
    await vi.waitFor(() => expect(button(r.container, "Save a").disabled).toBe(false));
    await r.rerender({ pluginId: "p", node: node() });
    expect(valueOf(r.container, 0)).toBe("bad");
    expect(button(r.container, "Save a").disabled).toBe(false);
  });
});
