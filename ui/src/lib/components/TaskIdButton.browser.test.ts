import { describe, it, expect, vi, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../app.css";
import TaskIdButton from "./TaskIdButton.svelte";
import { m } from "#lib/paraglide/messages.js";
import type { Session } from "#lib/types.js";

const session = (extra: Partial<Session> = {}) =>
  ({
    id: "s1",
    desig: "TASK-07",
    name: "copy-paths",
    repoPath: "/repo",
    branch: "feat/x",
    worktreePath: "/wt/task-07",
    isolated: true,
    claudeSessionId: "cs-1",
    agentProvider: "claude",
    status: "idle",
    ...extra,
  }) as Session;

async function openMenu() {
  await page.getByRole("button", { name: m.taskid_button_title({ desig: "TASK-07" }) }).click();
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("TaskIdButton path copies", () => {
  it("Copy worktree path copies the bare worktree path", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    render(TaskIdButton, { props: { session: session() } });
    await openMenu();
    await page.getByRole("menuitem", { name: m.taskid_copy_worktree() }).click();
    await expect.poll(() => write.mock.calls[0]?.[0]).toBe("/wt/task-07");
  });

  it("Copy scratchpad path copies the path the endpoint returns", async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ path: "/tmp/x/cs-1/scratchpad" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    // Force the writeText fallback so the copied text is observable.
    vi.stubGlobal("ClipboardItem", undefined);
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    render(TaskIdButton, { props: { session: session() } });
    await openMenu();
    await page.getByRole("menuitem", { name: m.taskid_copy_scratchpad() }).click();
    await expect.poll(() => write.mock.calls[0]?.[0]).toBe("/tmp/x/cs-1/scratchpad");
    expect(fetchMock).toHaveBeenCalledWith("/api/sessions/s1/scratchpad/root");
  });

  it.each([
    ["no claude session id", { claudeSessionId: "" }],
    ["codex provider", { agentProvider: "codex" as const }],
    ["mirrored remote session", { host: { instanceId: "h", name: "Mac", platform: "darwin" } }],
  ])("hides Copy scratchpad path for %s", async (_label, extra) => {
    render(TaskIdButton, { props: { session: session(extra) } });
    await page.getByRole("button").first().click();
    await expect
      .element(page.getByRole("menuitem", { name: m.taskid_copy_worktree() }))
      .toBeInTheDocument();
    expect(page.getByRole("menuitem", { name: m.taskid_copy_scratchpad() }).elements()).toEqual([]);
  });
});
