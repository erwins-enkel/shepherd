import { describe, it, expect, vi, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import "../../../app.css";
import type { Session } from "#lib/types.js";

const openRepoBrowser = vi.fn().mockResolvedValue({ ok: true, url: "about:blank" });
const resolveLoginRequest = vi.fn().mockResolvedValue(undefined);
vi.mock("#lib/api.js", async (orig) => ({
  ...(await orig<typeof import("#lib/api.js")>()),
  openRepoBrowser: (...a: unknown[]) => openRepoBrowser(...a),
  resolveLoginRequest: (...a: unknown[]) => resolveLoginRequest(...a),
}));

const { default: BrowserPanel } = await import("./BrowserPanel.svelte");

// A real (tiny) JPEG, so the <img> load — which triggers the ack — actually fires.
function jpeg(): string {
  const c = document.createElement("canvas");
  c.width = c.height = 4;
  return c.toDataURL("image/jpeg").split(",")[1]!;
}

class FakeWs {
  static last: FakeWs;
  readyState = 1;
  sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  constructor(public path: string) {
    FakeWs.last = this;
  }
  send(t: string) {
    this.sent.push(JSON.parse(t));
  }
  close() {}
  push(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  sentOf(type: string) {
    return this.sent.filter((m) => m.type === type);
  }
}

const session = { id: "s1", repoPath: "/r/a" } as Session;
const makeWs = (p: string) => new FakeWs(p) as unknown as WebSocket;
const targets = (selected: string | null = "T1") => ({
  type: "targets",
  targets: [
    { id: "T1", title: "App", url: "http://localhost:5173/" },
    { id: "T2", title: "", url: "https://login.example/" },
  ],
  selected,
});

afterEach(() => {
  document.body.innerHTML = "";
  openRepoBrowser.mockClear();
  resolveLoginRequest.mockClear();
});

describe("BrowserPanel", () => {
  it("connects to the session's view socket and shows connecting until tabs arrive", async () => {
    render(BrowserPanel, { session, makeWs });
    expect(FakeWs.last.path).toBe("/browser-view/s1");
    await expect.element(page.getByText(/connecting/i)).toBeVisible();
  });

  it("holds the ack while the window is hidden, then resumes with a fresh frame (#3035)", async () => {
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    try {
      render(BrowserPanel, { session, makeWs });
      const ws = FakeWs.last;
      ws.push(targets());
      visibility = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      ws.push({ type: "frame", data: jpeg(), width: 1280, height: 720 });
      await vi.waitFor(() => expect(document.querySelector("img.bv-frame")).not.toBeNull());
      await new Promise((r) => setTimeout(r, 50));
      expect(ws.sentOf("frameAck")).toHaveLength(0); // screencast paused at the source
      ws.sent.length = 0;
      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      expect(ws.sent).toEqual([{ type: "frameAck" }, { type: "select", targetId: "T1" }]);
      document.dispatchEvent(new Event("visibilitychange")); // nothing held: no extra traffic
      expect(ws.sent).toHaveLength(2);
    } finally {
      delete (document as { visibilityState?: unknown }).visibilityState;
    }
  });

  it("draws frames and acks each once painted", async () => {
    render(BrowserPanel, { session, makeWs });
    const ws = FakeWs.last;
    ws.push(targets());
    ws.push({ type: "frame", data: jpeg(), width: 1280, height: 720 });
    await vi.waitFor(() => expect(ws.sentOf("frameAck")).toHaveLength(1));
    expect(document.querySelector("img.bv-frame")).not.toBeNull();
    await expect
      .element(page.getByRole("textbox", { name: /address/i }))
      .toHaveValue("http://localhost:5173/");
  });

  it("acks an identical repeat frame and an undecodable one, so the stream never stalls", async () => {
    render(BrowserPanel, { session, makeWs });
    const ws = FakeWs.last;
    ws.push(targets());
    const data = jpeg();
    ws.push({ type: "frame", data, width: 1280, height: 720 });
    await vi.waitFor(() => expect(ws.sentOf("frameAck")).toHaveLength(1));
    ws.push({ type: "frame", data, width: 1280, height: 720 });
    await vi.waitFor(() => expect(ws.sentOf("frameAck")).toHaveLength(2));
    ws.push({ type: "frame", data: "bm90LWEtanBlZw==", width: 1280, height: 720 });
    await vi.waitFor(() => expect(ws.sentOf("frameAck")).toHaveLength(3));
  });

  it("sends pasted text and clears the field", async () => {
    render(BrowserPanel, { session, makeWs });
    const ws = FakeWs.last;
    ws.push(targets());
    const field = page.getByLabelText(/^paste$/i);
    await expect.element(field).toHaveAttribute("data-1p-ignore");
    await expect.element(field).toHaveAttribute("autocomplete", "new-password");
    await field.fill("hunter2");
    await page.getByRole("button", { name: /send/i }).click();
    expect(ws.sentOf("text")).toEqual([{ type: "text", text: "hunter2" }]);
    await expect.element(field).toHaveValue("");
  });

  it("keys typed into the view go to the page, not the HUD's shortcuts", async () => {
    render(BrowserPanel, { session, makeWs });
    const ws = FakeWs.last;
    ws.push(targets());
    const onWindowKey = vi.fn();
    window.addEventListener("keydown", onWindowKey);
    try {
      const surface = page.getByRole("application");
      await surface.click();
      await userEvent.keyboard("n");
      expect(ws.sentOf("key")).toEqual(
        expect.arrayContaining([expect.objectContaining({ action: "down", key: "n", text: "n" })]),
      );
      expect(onWindowKey).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", onWindowKey);
    }
  });

  it("switches tabs from the picker", async () => {
    render(BrowserPanel, { session, makeWs });
    const ws = FakeWs.last;
    ws.push(targets());
    await page.getByRole("combobox", { name: /browser tab/i }).selectOptions("T2");
    expect(ws.sentOf("select")).toEqual([{ type: "select", targetId: "T2" }]);
  });

  it("navigates to http(s) only", async () => {
    render(BrowserPanel, { session, makeWs });
    const ws = FakeWs.last;
    ws.push(targets());
    const address = page.getByRole("textbox", { name: /address/i });
    await address.fill("file:///etc/passwd");
    await page.getByRole("button", { name: /^go$/i }).click();
    expect(ws.sentOf("navigate")).toHaveLength(0);
    await expect.element(page.getByText(/only http\(s\)/i)).toBeVisible();
    await address.fill("localhost:3000/login");
    await page.getByRole("button", { name: /^go$/i }).click();
    expect(ws.sentOf("navigate")).toEqual([
      { type: "navigate", url: "http://localhost:3000/login" },
    ]);
  });

  it("no tab: offers Open tab for this session", async () => {
    render(BrowserPanel, { session, makeWs });
    FakeWs.last.push({ type: "targets", targets: [], selected: null });
    await expect.element(page.getByText(/no tab is open/i)).toBeVisible();
    await page
      .getByRole("button", { name: /open tab/i })
      .last()
      .click();
    expect(openRepoBrowser).toHaveBeenCalledWith("/r/a", "s1");
  });

  it("closed: explains the cap and reconnects on demand", async () => {
    render(BrowserPanel, { session, makeWs });
    const first = FakeWs.last;
    first.push(targets());
    first.onclose?.({ code: 1013, reason: "cap" });
    await expect.element(page.getByText(/too many shared browsers/i)).toBeVisible();
    await page.getByRole("button", { name: /reconnect/i }).click();
    expect(FakeWs.last).not.toBe(first);
    await expect.element(page.getByText(/connecting/i)).toBeVisible();
  });

  it("taken over by a newer view: says so and View here reconnects (#2896)", async () => {
    render(BrowserPanel, { session, makeWs });
    const first = FakeWs.last;
    first.push(targets());
    first.onclose?.({ code: 4000, reason: "taken over" });
    await expect.element(page.getByText(/open in another tab or window/i)).toBeVisible();
    await page.getByRole("button", { name: /view here/i }).click();
    expect(FakeWs.last).not.toBe(first);
    expect(FakeWs.last.path).toBe("/browser-view/s1");
  });

  it("Pop out opens the session's pop-out page in a new tab without an opener (#2896)", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    try {
      render(BrowserPanel, { session, makeWs });
      FakeWs.last.push(targets());
      await page.getByRole("button", { name: /pop out/i }).click();
      expect(open).toHaveBeenCalledWith("/browser/s1", "_blank", "noopener,noreferrer");
    } finally {
      open.mockRestore();
    }
  });

  it("as the pop-out page itself, hides Pop out (#2896)", async () => {
    render(BrowserPanel, { session, makeWs, popout: true });
    FakeWs.last.push(targets());
    await expect.element(page.getByRole("button", { name: /reload/i })).toBeVisible();
    expect(page.getByRole("button", { name: /pop out/i }).elements()).toHaveLength(0);
  });

  it("shows an open login request as plain text and sends Done / Cancel (#2882)", async () => {
    const loginRequest = {
      id: "r1",
      url: "https://login.example/",
      reason: "<b>need</b> the dashboard",
      createdAt: 0,
    };
    render(BrowserPanel, { session, makeWs, loginRequest });
    await expect.element(page.getByText("<b>need</b> the dashboard")).toBeVisible();
    await expect.element(page.getByText("https://login.example/")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: /^done$/i }));
    expect(resolveLoginRequest).toHaveBeenCalledWith("s1", "done");
    await userEvent.click(page.getByRole("button", { name: /^cancel$/i }));
    expect(resolveLoginRequest).toHaveBeenLastCalledWith("s1", "cancelled");
  });

  it("sends the surface's CSS size + DPR once settled, debounced across a resize burst (#2895)", async () => {
    render(BrowserPanel, { session, makeWs });
    const ws = FakeWs.last;
    const host = document.querySelector(".bv")!.parentElement!;
    host.style.cssText = "position: relative; width: 640px; height: 480px";
    const surface = document.querySelector<HTMLElement>(".bv-surface")!;
    const size = () => ({
      type: "viewport",
      width: Math.round(surface.getBoundingClientRect().width),
      height: Math.round(surface.getBoundingClientRect().height),
      dpr: window.devicePixelRatio,
    });
    await vi.waitFor(() => expect(ws.sentOf("viewport").at(-1)).toEqual(size()));
    expect(size().width).toBe(640);
    const before = ws.sentOf("viewport").length;
    for (const w of [500, 520, 540]) {
      host.style.width = `${w}px`;
      await new Promise((r) => requestAnimationFrame(r));
    }
    await vi.waitFor(() => expect(ws.sentOf("viewport")).toHaveLength(before + 1));
    expect(ws.sentOf("viewport").at(-1)).toEqual(size());
    expect(size().width).toBe(540);
    // A reconnecting socket gets the last size again (sends before open are dropped).
    ws.onopen?.();
    expect(ws.sentOf("viewport")).toHaveLength(before + 2);
    expect(ws.sentOf("viewport").at(-1)).toEqual(size());
  });

  it("shows no login banner without a request", async () => {
    render(BrowserPanel, { session, makeWs });
    await expect.element(page.getByRole("button", { name: /^done$/i })).not.toBeInTheDocument();
  });
});
