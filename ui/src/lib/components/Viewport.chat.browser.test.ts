import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../app.css";
import type { BlockReason, Session, SessionArtifact, SessionMessages } from "#lib/types.js";
import type { connectPty } from "#lib/pty.js";
import { m } from "#lib/paraglide/messages.js";
import { steers } from "#lib/steers.svelte.js";
import { sessionStartTab } from "#lib/session-start-tab.svelte.js";

const clients: { receive: Parameters<typeof connectPty>[3] }[] = [];
const ptySend = vi.fn();
vi.mock("#lib/pty.js", () => ({
  connectPty: vi.fn((...args: Parameters<typeof connectPty>) => {
    clients.push({ receive: args[3] });
    return { send: ptySend, resize: vi.fn(), close: vi.fn(), poke: vi.fn(), takeover: vi.fn() };
  }),
}));
vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return {
    ...actual,
    getSessionMessages: vi.fn(),
    replySession: vi.fn(),
    locateSessionFile: vi.fn(),
    getWorktreeListing: vi.fn(),
    getHostFile: vi.fn(),
    hideArtifacts: vi.fn(),
    undoArtifactsHide: vi.fn(),
  };
});
const { default: Viewport } = await import("./Viewport.svelte");
const { forgetChatDrafts } = await import("./chat/ChatView.svelte");
const {
  getSessionMessages,
  replySession,
  locateSessionFile,
  getWorktreeListing,
  getHostFile,
  hideArtifacts,
  undoArtifactsHide,
} = await import("#lib/api.js");
const { toasts } = await import("#lib/toasts.svelte.js");
const mockMessages = vi.mocked(getSessionMessages);
const mockReply = vi.mocked(replySession);

function session(partial: Partial<Session> & { id: string }): Session {
  return {
    desig: "TASK-01",
    name: "task one",
    prompt: "p",
    repoPath: "/repo/a",
    baseBranch: "main",
    branch: "feat/x",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "h",
    herdrAgentId: "ha",
    claudeSessionId: "cs",
    model: null,
    status: "idle",
    readyToMerge: false,
    mergingSince: null,
    mergingTrainId: null,
    mergeTrainPrs: null,
    autopilotEnabled: null,
    autopilotStepCount: 0,
    autopilotPaused: false,
    autopilotComplete: false,
    autopilotQuestion: null,
    planGateEnabled: null,
    planPhase: null,
    autoMergeEnabled: null,
    autoMergeRebaseCount: 0,
    auto: false,
    sandboxApplied: null,
    sandboxDegraded: false,
    egressApplied: false,
    egressDegraded: false,
    research: false,
    epicAuthoring: false,
    issueNumber: null,
    lastState: "",
    createdAt: 0,
    updatedAt: 0,
    archivedAt: null,
    haltReason: null,
    haltedAt: null,
    manualSteps: [],
    manualStepsAckedAt: null,
    experimentId: null,
    experimentRole: null,
    ...partial,
  };
}

const transcript: SessionMessages = {
  messages: [
    { role: "user", text: "fix the build", ts: 1000 },
    { role: "assistant", text: "Found it.", ts: 4000 },
  ],
  awaitingInput: false,
  pendingQuestion: null,
  unavailable: null,
  tools: [
    { ts: 2000, tool: "Read", summary: "read build.ts", status: "ok" },
    { ts: 3000, tool: "Bash", summary: "$ bun run build", status: "error" },
  ],
};

const menu: BlockReason = {
  shape: "menu",
  options: [
    { label: "Yes", send: "1" },
    { label: "No", send: "2" },
  ],
  tail: ["● Bash(rm -rf dist)", "Do you want to proceed?", "❯ 1. Yes", "  2. No"],
};

const tab = (name: string) => page.getByRole("tab", { name, exact: true });
// A programmatic click: the shared browser cursor may hover the title's meta popover over the tabs.
async function open(name: string) {
  await expect.element(tab(name)).toBeInTheDocument();
  (tab(name).element() as HTMLElement).click();
  await expect.element(tab(name)).toHaveAttribute("aria-selected", "true");
}
const composer = () => page.getByRole("textbox", { name: m.session_chat_input_label() });

beforeEach(() => {
  clients.length = 0;
  ptySend.mockClear();
  mockMessages.mockReset();
  mockMessages.mockResolvedValue(transcript);
  mockReply.mockReset();
  mockReply.mockResolvedValue({ hold: null });
});

afterEach(() => {
  forgetChatDrafts();
  document.body.innerHTML = "";
  sessionStartTab.set("auto");
});

async function mount(props: Record<string, unknown> = {}) {
  const target = document.createElement("div");
  target.style.cssText = "height: 700px; display: flex; flex-direction: column";
  document.body.append(target);
  const p = { session: session({ id: "s1" }), ...props };
  const view = await render(Viewport, { target, props: p });
  await vi.waitFor(() => expect(clients.length).toBe(1));
  return { view, props: p };
}

describe("Viewport Chat tab", () => {
  it("refocuses the visible input on explicit selection and returns from Files to the draft", async () => {
    vi.mocked(getWorktreeListing).mockResolvedValue({ path: "", parent: null, entries: [] });
    const { view } = await mount({ consumeAutoFocusTerm: () => false });
    const detail = view.component as { focusSessionInput(id: string): Promise<void> };
    await detail.focusSessionInput("s1");
    expect(document.activeElement?.closest(".xterm")).not.toBeNull();
    await open(m.viewport_chat_tab());
    await composer().fill("draft");
    (composer().element() as HTMLElement).blur();
    await detail.focusSessionInput("s1");
    expect(document.activeElement).toBe(composer().element());
    await open(m.viewport_files_tab());
    await detail.focusSessionInput("other");
    await expect.element(tab(m.viewport_files_tab())).toHaveAttribute("aria-selected", "true");
    await detail.focusSessionInput("s1");
    expect(document.activeElement).toBe(composer().element());
    await expect.element(composer()).toHaveValue("draft");
    expect(mockReply).not.toHaveBeenCalled();
  });

  it("focuses the new session's Chat on a compact desktop", async () => {
    const { view } = await mount({ mobile: true });
    await view.rerender({ session: session({ id: "s2" }) });
    await (view.component as { focusSessionInput(id: string): Promise<void> }).focusSessionInput(
      "s2",
    );
    await new Promise(requestAnimationFrame);
    expect(document.activeElement).toBe(composer().element());
  });

  it("links another task in the chat and navigates to its session", async () => {
    mockMessages.mockResolvedValue({
      ...transcript,
      messages: [{ role: "assistant", text: "Continue in **TASK-2903**.", ts: 4000 }],
    });
    const onnavigate = vi.fn();
    await mount({
      herd: [session({ id: "other-session", desig: "TASK-2903" })],
      onnavigate,
    });
    await open(m.viewport_chat_tab());
    const link = page.getByRole("link", { name: "TASK-2903", exact: true });
    await expect.element(link).toBeVisible();
    await link.click();
    expect(onnavigate).toHaveBeenCalledWith("other-session");
  });

  it("opens a chat link to a worktree file in the Files tab (#3997)", async () => {
    mockMessages.mockResolvedValue({
      ...transcript,
      messages: [
        { role: "assistant", text: "See [the plan](/wt/docs/plan.md) and [x](/etc/x).", ts: 4000 },
      ],
    });
    vi.mocked(locateSessionFile).mockImplementation(async (_id, path) =>
      path === "/wt/docs/plan.md"
        ? { source: "worktree", path: "docs/plan.md", type: "file" }
        : null,
    );
    vi.mocked(getWorktreeListing).mockResolvedValue({
      path: "docs",
      parent: "",
      entries: [{ name: "plan.md", type: "file", path: "docs/plan.md" }],
    });
    await mount();
    await open(m.viewport_chat_tab());
    await vi.waitFor(() => expect(document.querySelector("button[data-open-file]")).not.toBeNull());
    expect(document.querySelector(".md-hostpath")?.textContent).toBe("x");
    (document.querySelector("button[data-open-file]") as HTMLElement).click();
    await expect.element(tab(m.viewport_files_tab())).toHaveAttribute("aria-selected", "true");
    await vi.waitFor(() =>
      expect(document.querySelector(".row.revealed")?.getAttribute("data-path")).toBe(
        "docs/plan.md",
      ),
    );
    expect(getWorktreeListing).toHaveBeenCalledWith("s1", "docs");
    // Consumed once: the next visit opens Files at its default root, no stale reveal.
    await open(m.viewport_chat_tab());
    await open(m.viewport_files_tab());
    await vi.waitFor(() => expect(document.querySelector(".files-scroll")).not.toBeNull());
    await new Promise((r) => setTimeout(r, 100));
    expect(document.querySelector(".row.revealed")).toBeNull();
    expect(vi.mocked(getWorktreeListing).mock.calls.filter((c) => c[1] === "docs")).toHaveLength(1);
  });

  it("opens a chat link to a reported host file read-only, not in Files (#4017)", async () => {
    const report = "/home/u/.local/state/t/r.log";
    mockMessages.mockResolvedValue({
      ...transcript,
      messages: [{ role: "assistant", text: `Report: [r](${report})`, ts: 4000 }],
    });
    vi.mocked(locateSessionFile).mockResolvedValue({ source: "host", path: report, type: "file" });
    vi.mocked(getHostFile).mockResolvedValue({ path: report, size: 6, text: "line 1" });
    await mount();
    await open(m.viewport_chat_tab());
    await vi.waitFor(() => expect(document.querySelector("button[data-open-file]")).not.toBeNull());
    const btn = document.querySelector("button[data-open-file]") as HTMLElement;
    expect(btn.title).toBe(m.markdown_open_host_file());
    btn.click();
    await expect.element(page.getByRole("dialog", { name: m.hostfile_title() })).toBeVisible();
    await expect.element(page.getByText("line 1")).toBeVisible();
    expect(getHostFile).toHaveBeenCalledWith("s1", report);
    await expect.element(tab(m.viewport_chat_tab())).toHaveAttribute("aria-selected", "true");
    await page.getByRole("button", { name: m.common_close() }).click();
    expect(page.getByRole("dialog", { name: m.hostfile_title() }).query()).toBeNull();
  });

  it("shows the sub-agent fan-out above the chat; no Activity tab", async () => {
    await mount({ subagents: { s1: [{ agentId: "a1", agentType: "Explore", startedAt: 0 }] } });
    expect(page.getByRole("tab", { name: "Activity", exact: true }).query()).toBeNull();
    await open(m.viewport_chat_tab());
    const wrap = document.querySelector(".chat-wrap");
    await vi.waitFor(() => expect(wrap?.querySelector(".fanout")).not.toBeNull());
    await expect.element(page.getByText("Explore")).toBeVisible();
  });

  it("comes first; desktop opens on the terminal and never reads the transcript", async () => {
    await mount();
    const tabs = page.getByRole("tab").elements();
    expect(tabs[0].textContent).toBe(m.viewport_chat_tab());
    await expect.element(tab(m.viewport_terminal_tab())).toHaveAttribute("aria-selected", "true");
    await new Promise((r) => setTimeout(r, 50));
    expect(mockMessages).not.toHaveBeenCalled();
  });

  it("a clean terminal has no Chat: touch and a Chat start tab both open the terminal", async () => {
    sessionStartTab.set("chat");
    await mount({ session: session({ id: "t1", terminal: true }), touch: true });
    await expect.element(tab(m.viewport_terminal_tab())).toHaveAttribute("aria-selected", "true");
    expect(tab(m.viewport_chat_tab()).query()).toBeNull();
    await new Promise((r) => setTimeout(r, 50));
    expect(document.querySelector(".chat-wrap")).toBeNull();
    expect(mockMessages).not.toHaveBeenCalled();
  });

  it("touch opens on the Chat: text and tool runs in order", async () => {
    await mount({ touch: true });
    await expect.element(tab(m.viewport_chat_tab())).toHaveAttribute("aria-selected", "true");
    await expect.element(page.getByText("Found it.")).toBeVisible();
    expect(mockMessages).toHaveBeenCalledWith("s1", 50, { tools: true });
    const run = page.getByRole("button", { name: /2 tool calls/ });
    await expect.element(run).toBeVisible();
    const log = page.getByRole("log").element().textContent ?? "";
    expect(log.indexOf("fix the build")).toBeLessThan(log.indexOf("2 tool calls"));
    expect(log.indexOf("2 tool calls")).toBeLessThan(log.indexOf("Found it."));
    await run.click();
    await expect.element(page.getByText("read build.ts")).toBeVisible();
    await expect.element(page.getByText("$ bun run build")).toBeVisible();
  });

  it("sends by the reply route even with a live terminal, so a quick switch can't drop it", async () => {
    await mount();
    clients[0].receive("$ ");
    await open(m.viewport_chat_tab());
    await composer().fill("run the tests");
    await page.getByRole("button", { name: m.assistant_chat_send(), exact: true }).click();
    await vi.waitFor(() => expect(mockReply).toHaveBeenCalledWith("s1", "run the tests"));
    expect(ptySend.mock.calls.some(([d]) => String(d).includes("run the tests"))).toBe(false);
    await expect.element(page.getByText(m.assistant_chat_sent(), { exact: true })).toBeVisible();
  });

  it("sends by the reply route without a live terminal", async () => {
    await mount();
    await open(m.viewport_chat_tab());
    await composer().fill("go on");
    await page.getByRole("button", { name: m.assistant_chat_send(), exact: true }).click();
    await vi.waitFor(() => expect(mockReply).toHaveBeenCalledWith("s1", "go on"));
  });

  it("a Codex session always takes the reply route, never the pane's shell", async () => {
    await mount({ session: session({ id: "s1", agentProvider: "codex" }) });
    clients[0].receive("$ ");
    await open(m.viewport_chat_tab());
    await composer().fill("next step");
    await page.getByRole("button", { name: m.assistant_chat_send(), exact: true }).click();
    await vi.waitFor(() => expect(mockReply).toHaveBeenCalledWith("s1", "next step"));
    expect(ptySend.mock.calls.some(([d]) => String(d).includes("next step"))).toBe(false);
  });

  it("a failed reply takes the echo back", async () => {
    mockReply.mockRejectedValue(new Error("404"));
    await mount();
    await open(m.viewport_chat_tab());
    await composer().fill("go on");
    await page.getByRole("button", { name: m.assistant_chat_send(), exact: true }).click();
    await expect.element(page.getByText(m.session_chat_send_failed())).toBeVisible();
    expect(page.getByText(m.assistant_chat_sent(), { exact: true }).query()).toBeNull();
    await expect.element(composer()).toHaveValue("go on");
  });

  it("answers a blocked menu with the option's digit", async () => {
    await mount({ session: session({ id: "s1", status: "blocked" }), block: menu });
    clients[0].receive("$ ");
    await open(m.viewport_chat_tab());
    await expect.element(page.getByText("Do you want to proceed?")).toBeVisible();
    await page.getByRole("button", { name: "No", exact: true }).click();
    expect(ptySend).toHaveBeenLastCalledWith("2");
    await expect.element(page.getByRole("button", { name: "No", exact: true })).toBeDisabled();
  });

  it("shows open gh permission + login requests in the chat, answerable in place", async () => {
    await mount({
      session: session({ id: "s1", status: "running" }),
      ghPermissionRequest: {
        id: "gr1",
        permission: "workflows",
        reason: "Push the CI change",
        files: [".github/workflows/ci.yml"],
        createdAt: 1,
      },
      loginRequest: { id: "lr1", url: "https://login.example/", reason: "dash", createdAt: 1 },
    });
    clients[0].receive("$ ");
    await open(m.viewport_chat_tab());
    const thread = page.getByRole("log");
    await expect.element(thread.getByText("Push the CI change")).toBeVisible();
    await expect.element(thread.getByRole("button", { name: m.gh_request_grant() })).toBeVisible();
    await expect.element(thread.getByText("https://login.example/")).toBeVisible();
    await expect
      .element(thread.getByRole("button", { name: m.viewport_browser_login_done() }))
      .toBeVisible();
    expect(page.getByText(m.assistant_chat_open_terminal()).query()).toBeNull();
  });

  it("a session switch returns to the device default", async () => {
    const { view, props } = await mount();
    await open(m.viewport_chat_tab());
    await expect.element(tab(m.viewport_chat_tab())).toHaveAttribute("aria-selected", "true");
    await view.rerender({ ...props, session: session({ id: "s2" }) });
    await expect.element(tab(m.viewport_terminal_tab())).toHaveAttribute("aria-selected", "true");
  });

  it("the Chat start-tab choice opens a desktop session on the Chat, also after a switch", async () => {
    sessionStartTab.set("chat");
    const { view, props } = await mount();
    await expect.element(tab(m.viewport_chat_tab())).toHaveAttribute("aria-selected", "true");
    await open(m.viewport_terminal_tab());
    await view.rerender({ ...props, session: session({ id: "s2" }) });
    await expect.element(tab(m.viewport_chat_tab())).toHaveAttribute("aria-selected", "true");
  });

  it("the Terminal start-tab choice opens a touch session on the terminal", async () => {
    sessionStartTab.set("term");
    await mount({ touch: true });
    await expect.element(tab(m.viewport_terminal_tab())).toHaveAttribute("aria-selected", "true");
  });

  it("stops reading the transcript once another tab is open", async () => {
    await mount({ touch: true });
    await vi.waitFor(() => expect(mockMessages).toHaveBeenCalled());
    await open(m.viewport_terminal_tab());
    const calls = mockMessages.mock.calls.length;
    await new Promise((r) => setTimeout(r, 2500));
    expect(mockMessages).toHaveBeenCalledTimes(calls);
  });

  it("shows the steer bar; a chip goes out by the reply route and echoes as sent", async () => {
    const previous = steers.list;
    steers.list = [
      { id: "t", label: "Retest", text: "Run the tests again", inSteerBar: true, onIssues: false },
    ];
    try {
      await mount();
      await open(m.viewport_chat_tab());
      const chip = page.getByRole("button", { name: m.steerbar_send_aria({ label: "Retest" }) });
      await expect.element(chip).toBeVisible();
      const el = chip.element() as HTMLElement;
      const at = { pointerId: 1, button: 0, bubbles: true };
      el.dispatchEvent(new PointerEvent("pointerdown", at));
      el.dispatchEvent(new PointerEvent("pointerup", at));
      await vi.waitFor(() => expect(mockReply).toHaveBeenCalledWith("s1", "Run the tests again"));
      const log = page.getByRole("log");
      await expect.element(log.getByText("Run the tests again")).toBeVisible();
      await expect.element(log.getByText(m.assistant_chat_sent(), { exact: true })).toBeVisible();
      await open(m.viewport_files_tab());
      expect(page.getByRole("toolbar", { name: m.steerbar_toolbar_aria() }).query()).toBeNull();
    } finally {
      steers.list = previous;
    }
  });
});

describe("Viewport: the artifact row and the Chat (#3877)", () => {
  // Two versions of one url: the row shows one artifact; both publishes are in the Chat.
  const artifact: SessionArtifact = {
    url: "https://claude.ai/artifact/GEQx5QVP82WzdTBfcxx313",
    title: "Prüfslot",
    versions: 2,
    firstSeenAt: 1,
    updatedAt: 2,
    toolUseId: "toolu_v2",
    toolUseIds: ["toolu_v1", "toolu_v2"],
  };
  const withPublishes: SessionMessages = {
    ...transcript,
    tools: [
      { ts: 2000, tool: "Artifact", summary: "artifact v1", status: "ok", toolUseId: "toolu_v1" },
      { ts: 2500, tool: "Read", summary: "read build.ts", status: "ok", toolUseId: "toolu_r" },
      { ts: 3000, tool: "Artifact", summary: "artifact v2", status: "ok", toolUseId: "toolu_v2" },
    ],
  };
  const callRow = (summary: string) =>
    [...document.querySelectorAll<HTMLElement>(".tr-calls li")].find((li) =>
      li.textContent?.includes(summary),
    );
  const chipped = () =>
    [...document.querySelectorAll(".tr-calls li")]
      .filter((li) => li.querySelector(".tr-chip"))
      .map((li) => li.querySelector(".tr-summary")?.textContent);
  async function showInChat() {
    await page.getByRole("button", { name: m.artifactrow_more_aria() }).click();
    await page.getByRole("menuitem", { name: m.artifactrow_show_in_chat() }).click();
  }

  beforeEach(() => {
    sessionStartTab.set("term");
    mockMessages.mockResolvedValue(withPublishes);
    vi.mocked(hideArtifacts).mockReset();
    vi.mocked(undoArtifactsHide).mockReset();
    for (const t of [...toasts.items]) toasts.close(t.id);
  });

  it("Show in Chat switches to the Chat and highlights the latest publish; both carry the chip", async () => {
    await mount({ session: session({ id: "s1", artifacts: [artifact] }) });
    await expect.element(tab(m.viewport_terminal_tab())).toHaveAttribute("aria-selected", "true");
    await showInChat();
    await expect.element(tab(m.viewport_chat_tab())).toHaveAttribute("aria-selected", "true");
    await expect.poll(() => callRow("artifact v2")?.classList.contains("tr-hit")).toBe(true);
    expect(callRow("artifact v1")?.classList.contains("tr-hit")).toBe(false);
    expect(chipped()).toEqual(["artifact v1", "artifact v2"]);
    expect(toasts.items).toHaveLength(0);
  });

  it("a call outside the loaded Chat shows a hint instead of doing nothing", async () => {
    mockMessages.mockResolvedValue(transcript);
    await mount({ session: session({ id: "s1", artifacts: [artifact] }) });
    await showInChat();
    await expect.element(tab(m.viewport_chat_tab())).toHaveAttribute("aria-selected", "true");
    await expect
      .poll(() => toasts.items.map((t) => t.text))
      .toEqual([m.artifactrow_chat_missing()]);
  });

  it("hidden for this session: no artifact row and no chips", async () => {
    const hidden = { ...artifact, hiddenAt: 99 };
    await mount({ session: session({ id: "s1", artifacts: [hidden] }) });
    expect(document.querySelector("section.artifact-row")).toBeNull();
    await open(m.viewport_chat_tab());
    await page.getByRole("button", { name: /3 tool calls/i }).click();
    await expect.element(page.getByText("artifact v2")).toBeVisible();
    expect(chipped()).toEqual([]);
  });

  it("two versions, then hidden on another client: both chips and the row go", async () => {
    const { view, props } = await mount({ session: session({ id: "s1", artifacts: [artifact] }) });
    await showInChat();
    await expect.poll(chipped).toEqual(["artifact v1", "artifact v2"]);
    await view.rerender({
      ...props,
      session: session({ id: "s1", artifacts: [{ ...artifact, hiddenAt: 7 }] }),
    });
    await expect.poll(chipped).toEqual([]);
    expect(document.querySelector("section.artifact-row")).toBeNull();
  });

  it("Hide for this session asks the server and offers Undo for exactly that hide", async () => {
    vi.mocked(hideArtifacts).mockResolvedValue({ id: "s1", artifacts: [], hiddenAt: 4242 });
    vi.mocked(undoArtifactsHide).mockResolvedValue({ id: "s1", artifacts: [], hiddenAt: null });
    await mount({ session: session({ id: "s1", artifacts: [artifact] }) });
    await page.getByRole("button", { name: m.artifactrow_more_aria() }).click();
    await page.getByRole("menuitem", { name: m.artifactrow_hide() }).click();
    expect(hideArtifacts).toHaveBeenCalledWith("s1");
    await expect
      .poll(() => toasts.items.map((t) => t.text))
      .toEqual([m.artifactrow_hidden_toast()]);
    toasts.act(toasts.items[0]!.id);
    await expect.poll(() => vi.mocked(undoArtifactsHide).mock.calls.at(-1)).toEqual(["s1", 4242]);
  });
});
