import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ComponentProps } from "svelte";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../app.css";
import { m } from "#lib/paraglide/messages.js";
import type { Session } from "#lib/types.js";
import type { connectPty } from "#lib/pty.js";

// The live state mounts a real assistant Viewport; give it a fake PTY like the Viewport tests do.
const ptyIds: string[] = [];
vi.mock("#lib/pty.js", () => ({
  connectPty: vi.fn((...args: Parameters<typeof connectPty>) => {
    ptyIds.push(args[0]);
    return {
      send: vi.fn(),
      resize: vi.fn(),
      close: vi.fn(),
      poke: vi.fn(),
      takeover: vi.fn(),
      view: vi.fn(),
    };
  }),
}));
vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return {
    ...actual,
    getSessionMessages: vi.fn(async () => ({
      messages: [
        ...Array.from({ length: 30 }, (_, i) => ({
          role: "user" as const,
          text: `Message ${i} ${"conversation ".repeat(30)}`,
          ts: i + 1,
        })),
        { role: "assistant" as const, text: "TASK-31 TASK-32 TASK-99", ts: 31 },
      ],
      awaitingInput: false,
      pendingQuestion: null,
      unavailable: null,
    })),
  };
});

const { default: OperatorAssistantPanel } = await import("./OperatorAssistantPanel.svelte");
type Props = ComponentProps<typeof OperatorAssistantPanel>;

const assistantRow = {
  id: "oa",
  desig: "TASK-90",
  name: "operator assistant",
  prompt: "",
  repoPath: "/home/op/.shepherd/assistant",
  baseBranch: "",
  branch: null,
  worktreePath: "/home/op/.shepherd/assistant",
  isolated: false,
  herdrSession: "h",
  herdrAgentId: "ha",
  claudeSessionId: "cs",
  model: "claude-opus-5-5",
  status: "idle",
  operatorAssistant: true,
  manualSteps: [],
  archivedAt: null,
} as unknown as Session;

const READ_ONLY = {
  shell: "read",
  steer: "off",
  start: "off",
  sessions: "off",
  approve: "off",
  automation: "off",
} as const;

function props(over: Partial<Props> = {}): Props {
  return {
    session: null,
    available: true,
    reason: null,
    pending: null,
    failed: null,
    onretry: vi.fn(),
    onresume: vi.fn(async () => {}),
    onreset: vi.fn(),
    onclose: vi.fn(),
    ondiagnose: vi.fn(),
    ...over,
  };
}

async function mount(over: Partial<Props> = {}) {
  const target = document.createElement("div");
  target.style.cssText = "height: 640px; width: 420px; display: flex; flex-direction: column";
  document.body.append(target);
  const all = props(over);
  const view = await render(OperatorAssistantPanel, { target, props: all });
  return { ...view, props: all };
}

beforeEach(async () => {
  ptyIds.length = 0;
  await page.viewport(1280, 900);
});
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("OperatorAssistantPanel", () => {
  it("is a labelled, non-modal landmark the page never reads as an overlay", async () => {
    const { container } = await mount();
    const aside = page.getByRole("complementary", { name: m.operator_assistant_title() });
    await expect.element(aside).toBeInTheDocument();
    expect(aside.element().getAttribute("aria-modal")).toBeNull();
    expect(container.querySelector(".overlay, .drawer, .scrim")).toBeNull();
  });

  it("shows its own question inline and preserves selection across terminal switches", async () => {
    await page.viewport(390, 844);
    const ask = {
      toolUseId: "own-question",
      questions: [
        {
          question: "Close completed issues?",
          header: "Close",
          multiSelect: false,
          options: [
            { label: "Yes", description: "Close both" },
            { label: "No", description: "" },
          ],
        },
      ],
    };
    const { container } = await mount({
      session: { ...assistantRow, status: "blocked" },
      ask,
      herd: [{ ...assistantRow, id: "other", operatorAssistant: false }],
      mobile: true,
      touch: true,
    });
    await expect.element(page.getByText("Close completed issues?")).toBeVisible();
    await page.getByRole("radio", { name: "Yes Close both" }).click();
    await page.getByRole("button", { name: m.viewport_terminal_tab(), exact: true }).click();
    await page.getByRole("button", { name: m.operator_assistant_view_chat(), exact: true }).click();
    await expect.element(page.getByRole("radio", { name: "Yes Close both" })).toBeChecked();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("shows the spawning state while the first ensure is in flight", async () => {
    await mount({ pending: "ensure" });
    await expect.element(page.getByText(m.operator_assistant_spawning())).toBeInTheDocument();
    expect(ptyIds).toEqual([]);
  });

  it.each([
    ["claude_missing", m.operator_assistant_unavailable_claude_missing()],
    ["herdr_unreachable", m.operator_assistant_unavailable_herdr_unreachable()],
  ] as const)("explains the %s reason and offers Diagnose and a re-check", async (reason, copy) => {
    const ondiagnose = vi.fn();
    const onretry = vi.fn();
    await mount({ available: false, reason, ondiagnose, onretry });
    await expect.element(page.getByText(m.operator_assistant_unavailable_title())).toBeVisible();
    await expect.element(page.getByText(copy)).toBeVisible();
    await page.getByRole("button", { name: m.operator_assistant_open_diagnose() }).click();
    expect(ondiagnose).toHaveBeenCalledOnce();
    await page.getByRole("button", { name: m.operator_assistant_check_again() }).click();
    expect(onretry).toHaveBeenCalledOnce();
  });

  it("falls back to generic copy without a reason (the demo), with Diagnose but no re-check", async () => {
    await mount({ available: false, reason: null });
    await expect.element(page.getByText(m.operator_assistant_unavailable_generic())).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: m.operator_assistant_open_diagnose() }))
      .toBeVisible();
    expect(
      page.getByRole("button", { name: m.operator_assistant_check_again() }).query(),
    ).toBeNull();
  });

  it("reports a failed ensure or reset with a Retry", async () => {
    const onretry = vi.fn();
    const view = await mount({ failed: "ensure", onretry });
    const alert = page.getByRole("alert");
    await expect.element(alert.getByText(m.operator_assistant_error_ensure())).toBeVisible();
    await page.getByRole("button", { name: m.common_retry() }).click();
    expect(onretry).toHaveBeenCalledOnce();

    await view.rerender({ ...view.props, session: assistantRow, failed: "reset" });
    await expect.element(alert.getByText(m.operator_assistant_error_reset())).toBeVisible();
  });

  it("renders the assistant terminal once live, with the mode chip and the model badge", async () => {
    const { container } = await mount({ session: assistantRow, permissions: READ_ONLY });
    await vi.waitFor(() => expect(ptyIds).toEqual(["oa"]));
    expect(container.querySelector(".term-mount")).not.toBeNull();
    // the assistant variant: no session-console header or tab bar
    expect(container.querySelector(".vp-head")).toBeNull();
    expect(container.querySelector("[role=tablist]")).toBeNull();
    await expect.element(page.getByText(m.operator_assistant_readonly())).toBeVisible();
    await expect.element(page.getByText(m.model_label_opus_5_5())).toBeVisible();
  });

  it("keeps the chat node and reading position across context/status and terminal switches", async () => {
    const view = await mount({ session: assistantRow });
    const log = view.container.querySelector<HTMLElement>(".ac-thread")!;
    const bottom = () => Math.abs(log.scrollHeight - log.clientHeight - log.scrollTop);
    await expect.poll(() => log.scrollHeight).toBeGreaterThan(log.clientHeight);
    await expect.poll(bottom).toBeLessThanOrEqual(2);
    await view.rerender({
      ...view.props,
      session: { ...assistantRow, status: "running" },
      viewReport: {
        v: 1,
        client: { kind: "browser", platform: "macos" },
        repoFilter: [],
        focus: { kind: "none" },
      },
    });
    expect(view.container.querySelector(".ac-thread")).toBe(log);
    await expect.poll(bottom).toBeLessThanOrEqual(2);
    await page.getByRole("button", { name: m.viewport_terminal_tab(), exact: true }).click();
    await page.getByRole("button", { name: m.operator_assistant_view_chat(), exact: true }).click();
    await expect.poll(bottom).toBeLessThanOrEqual(2);
    await page.getByRole("log").wheel({ delta: { y: -400 } });
    await expect.poll(bottom).toBeGreaterThan(100);
    const top = log.scrollTop;
    await page.getByRole("button", { name: m.viewport_terminal_tab(), exact: true }).click();
    await page.getByRole("button", { name: m.operator_assistant_view_chat(), exact: true }).click();
    expect(view.container.querySelector(".ac-thread")).toBe(log);
    expect(log.scrollTop).toBe(top);
  });

  it("the mode chip names what Settings → Assistant allows and opens that section", async () => {
    const onpermissions = vi.fn();
    const view = await mount({
      session: assistantRow,
      permissions: { ...READ_ONLY, steer: "ask" },
      onpermissions,
    });
    const chip = page.getByRole("button", { name: m.operator_assistant_mode_asks() });
    await chip.click();
    expect(onpermissions).toHaveBeenCalledOnce();

    await view.rerender({ ...view.props, permissions: { ...READ_ONLY, approve: "allow" } });
    await expect
      .element(page.getByRole("button", { name: m.operator_assistant_mode_acts() }))
      .toBeVisible();
  });

  it("shows no mode chip before the permissions are known", async () => {
    await mount({ session: assistantRow });
    await vi.waitFor(() => expect(ptyIds).toContain("oa"));
    expect(page.getByText(m.operator_assistant_readonly()).query()).toBeNull();
  });

  it("New conversation needs a second click to reset, and disarms on its own", async () => {
    vi.useFakeTimers();
    const onreset = vi.fn();
    await mount({ session: assistantRow, onreset });
    await page.getByRole("button", { name: m.operator_assistant_new() }).click();
    expect(onreset).not.toHaveBeenCalled();
    const confirm = page.getByRole("button", { name: m.operator_assistant_new_confirm() });
    await expect.element(confirm).toBeInTheDocument();

    vi.advanceTimersByTime(3500);
    await expect
      .element(page.getByRole("button", { name: m.operator_assistant_new() }))
      .toBeInTheDocument();
    expect(onreset).not.toHaveBeenCalled();

    await page.getByRole("button", { name: m.operator_assistant_new() }).click();
    await page.getByRole("button", { name: m.operator_assistant_new_confirm() }).click();
    expect(onreset).toHaveBeenCalledOnce();
  });

  it("offers New conversation only while a conversation is live", async () => {
    await mount({ pending: "ensure" });
    await expect
      .element(page.getByRole("button", { name: m.operator_assistant_new() }))
      .toBeDisabled();
  });

  it("closes from the header on desktop", async () => {
    const onclose = vi.fn();
    await mount({ onclose });
    expect(page.getByRole("button", { name: m.operator_assistant_back() }).query()).toBeNull();
    await page.getByRole("button", { name: m.operator_assistant_close() }).click();
    expect(onclose).toHaveBeenCalledOnce();
  });

  it("goes Back from the header on a phone, with thumb-sized controls", async () => {
    await page.viewport(390, 844);
    const onclose = vi.fn();
    await mount({ mobile: true, onclose, available: false, reason: "herdr_unreachable" });
    expect(page.getByRole("button", { name: m.operator_assistant_close() }).query()).toBeNull();
    const back = page.getByRole("button", { name: m.operator_assistant_back() });
    const box = back.element().getBoundingClientRect();
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    for (const name of [m.operator_assistant_open_diagnose(), m.operator_assistant_new()]) {
      expect(
        page.getByRole("button", { name }).element().getBoundingClientRect().height,
      ).toBeGreaterThanOrEqual(44);
    }
    await back.click();
    expect(onclose).toHaveBeenCalledOnce();
  });
});

describe("OperatorAssistantPanel as a repo assistant", () => {
  const REPO = "/home/op/src/shepherd";
  const repoRow = { ...assistantRow, id: "oa-r", assistantRepo: REPO } as Session;

  it("is named for its repo and says what it sees", async () => {
    await mount({ repo: REPO, stacked: true, session: repoRow });
    await expect
      .element(
        page.getByRole("complementary", {
          name: m.operator_assistant_repo_aria({ repo: "shepherd" }),
        }),
      )
      .toBeInTheDocument();
    await expect.element(page.getByRole("heading", { name: "shepherd" })).toBeVisible();
    await expect.element(page.getByText(m.operator_assistant_repo_kind())).toBeVisible();
    await expect
      .element(page.getByText(m.operator_assistant_scope_badge({ repo: "shepherd" })))
      .toBeVisible();
  });

  it("leaves Close to the dock's strip when stacked", async () => {
    await mount({ stacked: true, session: assistantRow });
    expect(page.getByRole("button", { name: m.operator_assistant_close() }).query()).toBeNull();
    await expect.element(page.getByText(m.assistant_dock_all_repos())).toBeVisible();
  });

  it("End needs a second click, and only a repo assistant offers it", async () => {
    const onend = vi.fn();
    await mount({ repo: REPO, stacked: true, session: repoRow, onend });
    await page.getByRole("button", { name: m.operator_assistant_end() }).click();
    expect(onend).not.toHaveBeenCalled();
    await page.getByRole("button", { name: m.operator_assistant_end_confirm() }).click();
    expect(onend).toHaveBeenCalledOnce();
  });

  it("the global assistant has no End", async () => {
    await mount({ stacked: true, session: assistantRow, onend: vi.fn() });
    expect(page.getByRole("button", { name: m.operator_assistant_end() }).query()).toBeNull();
  });

  it("reports a failed end", async () => {
    await mount({ repo: REPO, stacked: true, session: repoRow, failed: "close" });
    await expect.element(page.getByText(m.operator_assistant_error_close())).toBeVisible();
  });
});

describe("OperatorAssistantPanel chat session scope", () => {
  it.each([null, "/repo/a"])("passes scoped links to the chat (repo=%s)", async (repo) => {
    localStorage.removeItem("shepherd:operator-assistant-view");
    const onnavigate = vi.fn();
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const herd = [
      {
        ...assistantRow,
        id: "s31",
        desig: "TASK-31",
        repoPath: "/repo/a",
        operatorAssistant: false,
      },
      {
        ...assistantRow,
        id: "s32",
        desig: "TASK-32",
        repoPath: "/repo/b",
        operatorAssistant: false,
      },
    ];
    const view = await mount({ repo, session: assistantRow, herd, onnavigate });
    await page.getByRole("link", { name: "TASK-31" }).click();
    expect(onnavigate).toHaveBeenCalledWith("s31");
    expect(view.container.querySelectorAll(".ac a")).toHaveLength(repo === null ? 2 : 1);
    expect(view.container.querySelector(".ac")?.textContent).toContain("TASK-99");
    if (repo === null) {
      await page.getByRole("link", { name: "TASK-32" }).click();
      expect(onnavigate).toHaveBeenLastCalledWith("s32");
    }
    await view.rerender({ ...view.props, herd: [] });
    await expect.poll(() => view.container.querySelectorAll(".ac a").length).toBe(0);
    expect(open).not.toHaveBeenCalled();
    open.mockRestore();
  });
});

// ── phone: swipe right goes back, like the header's Back ────────────────────
describe("OperatorAssistantPanel phone swipe back", () => {
  // Synthetic touches, each 500ms after the last so back-to-back dispatches never read as a flick.
  let clock = 0;
  function touch(el: Element, type: string, x: number, y: number) {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, "touches", {
      value: type === "touchend" ? [] : [{ clientX: x, clientY: y }],
    });
    Object.defineProperty(e, "timeStamp", { value: (clock += 500) });
    el.dispatchEvent(e);
  }
  function swipe(el: Element, from: [number, number], to: [number, number]) {
    touch(el, "touchstart", ...from);
    touch(el, "touchmove", ...to);
    touch(el, "touchend", ...to);
  }
  const panel = (root: Element) => root.querySelector<HTMLElement>(".oap")!;

  beforeEach(() => {
    localStorage.removeItem("shepherd:operator-assistant-view");
  });

  it("the conversation follows the finger; only a long rightward drag goes back", async () => {
    await page.viewport(390, 844);
    const onclose = vi.fn();
    const { container } = await mount({
      mobile: true,
      touch: true,
      session: assistantRow,
      onclose,
    });
    const thread = container.querySelector(".ac-thread")!;
    touch(thread, "touchstart", 10, 300);
    touch(thread, "touchmove", 60, 300);
    await expect.poll(() => panel(container).style.transform).toBe("translateX(50px)");
    touch(thread, "touchend", 60, 300);
    await expect.poll(() => panel(container).style.transform).toBe("");
    swipe(thread, [300, 300], [10, 300]);
    swipe(thread, [100, 100], [110, 500]);
    expect(onclose).not.toHaveBeenCalled();
    swipe(thread, [10, 300], [300, 300]);
    expect(onclose).toHaveBeenCalledOnce();
  });

  it("the terminal goes back without scrolling; a vertical drag still scrolls it", async () => {
    await page.viewport(390, 844);
    localStorage.setItem("shepherd:operator-assistant-view", "term");
    const onclose = vi.fn();
    const { container } = await mount({
      mobile: true,
      touch: true,
      session: assistantRow,
      onclose,
    });
    await vi.waitFor(() => expect(container.querySelector(".xterm-screen")).not.toBeNull());
    const term = container.querySelector(".term-mount")!;
    const onwheel = vi.fn();
    term.addEventListener("wheel", onwheel, true);
    swipe(term, [10, 300], [300, 340]);
    expect(onclose).toHaveBeenCalledOnce();
    expect(onwheel).not.toHaveBeenCalled();
    swipe(term, [100, 300], [105, 400]);
    expect(onwheel).toHaveBeenCalled();
    expect(onclose).toHaveBeenCalledOnce();
  });

  it("goes back when no conversation is live", async () => {
    await page.viewport(390, 844);
    const onclose = vi.fn();
    const { container } = await mount({
      mobile: true,
      onclose,
      available: false,
      reason: "herdr_unreachable",
    });
    swipe(container.querySelector(".oap-state")!, [10, 300], [300, 300]);
    expect(onclose).toHaveBeenCalledOnce();
  });

  it("leaves a drag in the composer to the text field", async () => {
    await page.viewport(390, 844);
    const onclose = vi.fn();
    const { container } = await mount({
      mobile: true,
      touch: true,
      session: assistantRow,
      onclose,
    });
    swipe(container.querySelector(".oap-pane:not(.oap-term) textarea")!, [10, 800], [300, 800]);
    expect(onclose).not.toHaveBeenCalled();
  });

  it("the terminal's compose and select sheets keep their own drags", async () => {
    await page.viewport(390, 844);
    localStorage.setItem("shepherd:operator-assistant-view", "term");
    const onclose = vi.fn();
    const { container } = await mount({
      mobile: true,
      touch: true,
      session: assistantRow,
      onclose,
    });
    await vi.waitFor(() => expect(container.querySelector(".xterm-screen")).not.toBeNull());

    // a swipe up from the key row summons the compose sheet
    swipe(container.querySelector(".ctrl-row")!, [100, 800], [100, 700]);
    const compose = page.getByRole("dialog", { name: m.composebar_overlay_aria() });
    await expect.element(compose).toBeInTheDocument();
    const draft = page.getByRole("textbox", { name: m.composebar_input_aria() });
    await draft.fill("half a prompt");
    swipe(compose.element().querySelector(".actions")!, [10, 700], [300, 700]);
    expect.soft(onclose).not.toHaveBeenCalled();
    await expect.element(draft).toHaveValue("half a prompt");
    compose
      .element()
      .querySelector(".close")!
      .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
    await expect.poll(() => compose.query()).toBeNull();

    // a stationary long-press opens the text-select sheet
    onclose.mockClear();
    touch(container.querySelector(".term-mount")!, "touchstart", 100, 300);
    const select = page.getByRole("dialog", { name: m.viewport_select_text() });
    await expect.element(select).toBeInTheDocument();
    swipe(select.element().querySelector("pre")!, [10, 300], [300, 300]);
    expect(onclose).not.toHaveBeenCalled();
  });

  it("desktop: no swipe", async () => {
    const onclose = vi.fn();
    const { container } = await mount({ onclose, session: assistantRow });
    swipe(container.querySelector(".ac-thread")!, [10, 300], [300, 300]);
    expect(onclose).not.toHaveBeenCalled();
    expect(panel(container).dataset.swipeBack).toBeUndefined();
  });
});
