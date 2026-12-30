import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import "../../../app.css";
import type { BlockReason, SessionActivity, SlashCommand } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import { steers } from "#lib/steers.svelte.js";

vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return {
    ...actual,
    getSessionMessages: vi.fn(),
    getCommands: vi.fn(),
    getSessionArtifact: vi.fn(),
  };
});
vi.mock("#lib/visibility.js", () => ({ pollWhileVisible: () => () => {} }));

const { default: ChatView, forgetChatDrafts } = await import("./ChatView.svelte");
const { getCommands, getSessionArtifact, getSessionMessages } = await import("#lib/api.js");
const mockMessages = vi.mocked(getSessionMessages);
const mockCommands = vi.mocked(getCommands);

const reason = (over: Partial<BlockReason>): BlockReason => ({
  shape: "awaiting-input",
  options: [],
  tail: [],
  ...over,
});

function props(over: Record<string, unknown> = {}) {
  return {
    sessionId: "s1",
    status: "blocked" as const,
    variant: "session" as const,
    onsend: vi.fn(() => true),
    onkeys: vi.fn(() => true),
    oninterrupt: vi.fn(),
    onterminal: vi.fn(),
    ...over,
  };
}

beforeEach(() => {
  mockMessages.mockReset();
  mockMessages.mockResolvedValue({
    messages: [],
    awaitingInput: false,
    pendingQuestion: null,
    unavailable: null,
  });
});

afterEach(() => {
  forgetChatDrafts();
  document.body.innerHTML = "";
});

describe("ChatView block answers", () => {
  it("a (y/n) prompt types its letter and Enter", async () => {
    const p = props({ block: reason({ shape: "yes-no", tail: ["Overwrite dist? (y/n)"] }) });
    render(ChatView, p);
    await expect.element(page.getByText("Overwrite dist? (y/n)")).toBeVisible();
    await page.getByRole("button", { name: m.assistant_chat_yes(), exact: true }).click();
    expect(p.onkeys).toHaveBeenCalledWith("y\r");
  });

  it("a plan approval shows the plan behind a toggle", async () => {
    const block = reason({
      shape: "menu",
      options: [
        { label: "Yes, auto-accept edits", send: "1" },
        { label: "No, keep planning", send: "3" },
      ],
      tail: ["Would you like to proceed?", "❯ 1. Yes, auto-accept edits", "  3. No, keep planning"],
      plan: { toolUseId: "p1", plan: "1. Add the Chat tab", truncated: false },
    });
    const p = props({ block });
    render(ChatView, p);
    await page.getByRole("button", { name: m.plan_banner_show() }).click();
    await expect.element(page.getByText("1. Add the Chat tab")).toBeVisible();
    await page.getByRole("button", { name: "No, keep planning" }).click();
    expect(p.onkeys).toHaveBeenCalledWith("3");
  });

  it("an unsent answer points to the terminal", async () => {
    const p = props({
      block: reason({ shape: "menu", options: [{ label: "Yes", send: "1" }] }),
      onkeys: vi.fn(() => false),
    });
    render(ChatView, p);
    await page.getByRole("button", { name: "Yes", exact: true }).click();
    await expect.element(page.getByText(m.chat_block_keys_failed())).toBeVisible();
    await page.getByRole("button", { name: m.assistant_chat_open_terminal() }).click();
    expect(p.onterminal).toHaveBeenCalled();
  });

  it("an exhausted quota shows its notice and the terminal link", async () => {
    render(ChatView, props({ block: reason({ shape: "quota", quotaKind: "rework" }) }));
    await expect.element(page.getByText(m.hold_quota_rework())).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: m.assistant_chat_open_terminal() }))
      .toBeVisible();
    expect(page.getByText(m.session_chat_blocked()).query()).toBeNull();
  });

  it("a prompt the Chat can't represent points to the terminal", async () => {
    render(ChatView, props({ block: reason({ tail: ["Trust this folder?"] }) }));
    await expect.element(page.getByText(m.session_chat_blocked())).toBeVisible();
  });

  it("an inactive view never reads the transcript", async () => {
    render(ChatView, props({ active: false }));
    await new Promise((r) => setTimeout(r, 50));
    expect(mockMessages).not.toHaveBeenCalled();
  });
});

describe("ChatView working line", () => {
  const NOW = Date.now();
  const activity = (lastActivityTs: number): SessionActivity => ({
    lastActivityTs,
    summary: null,
    recentTs: [],
    recentErrTs: [],
  });
  const fuse = () => document.querySelector<HTMLElement>(".ac-working .ac-fuse .fuse");

  it("shows the fuse filled by recent activity beside the working label", async () => {
    render(ChatView, props({ status: "running", activity: activity(NOW - 60_000), nowMs: NOW }));
    await expect.element(page.getByText(m.assistant_chat_working())).toBeVisible();
    expect(fuse()?.dataset.tone).toBe("active");
    expect(Number(fuse()?.style.getPropertyValue("--level"))).toBeCloseTo(7 / 8);
  });

  it("says the agent has gone quiet once the fuse burns out at 8 minutes", async () => {
    render(
      ChatView,
      props({ status: "running", activity: activity(NOW - 9 * 60_000), nowMs: NOW }),
    );
    await expect.element(page.getByText(m.assistant_chat_working_silent())).toBeVisible();
    expect(page.getByText(m.assistant_chat_working()).query()).toBeNull();
    expect(fuse()?.dataset.tone).toBe("empty");
  });

  it("without a clock the fuse reads starting, never stalled", async () => {
    render(ChatView, props({ status: "running", activity: activity(NOW - 9 * 60_000) }));
    await expect.element(page.getByText(m.assistant_chat_working())).toBeVisible();
    expect(fuse()?.dataset.tone).toBe("starting");
  });

  it("shows the latest tool call, its age and rate, but announces only the label", async () => {
    const at = NOW - 12_000;
    const a = { ...activity(at), summary: "$ bun test", recentTs: [NOW - 40_000, at] };
    render(ChatView, props({ status: "running", activity: a, nowMs: NOW }));
    const readout = `${m.assistant_chat_working_tool({ tool: "$ bun test", ago: "12s" })} · ${m.assistant_chat_working_rate({ rate: 2 })}`;
    await expect.element(page.getByText(readout)).toBeVisible();
    const line = document.querySelector(".ac-working")!;
    expect(line.querySelector(".ac-working-readout")?.getAttribute("aria-hidden")).toBe("true");
    expect(line.querySelector(".sr-only")?.textContent).toBe(m.assistant_chat_working());
  });

  it("says the last tool call failed without naming the summary tool", async () => {
    const at = NOW - 5_000;
    // summary skips bookkeeping tools, so it need not be the call that failed
    const a = { ...activity(at), summary: "$ bun test", recentTs: [at], recentErrTs: [at] };
    render(ChatView, props({ status: "running", activity: a, nowMs: NOW }));
    await expect
      .element(page.getByText(m.assistant_chat_working_failed({ ago: "5s" }), { exact: false }))
      .toBeVisible();
    expect(page.getByText("$ bun test", { exact: false }).query()).toBeNull();
    expect(fuse()?.dataset.tone).toBe("error");
  });
});

describe("ChatView layout", () => {
  it("code blocks and tables break out of the prose measure", async () => {
    await page.viewport(1600, 900);
    const prose = "Anmeldung erst in die Standliste übernehmen und Zusage später am Stand. ".repeat(
      6,
    );
    const code = "Dev issue: #<N> " + "x".repeat(300);
    mockMessages.mockResolvedValue({
      messages: [
        {
          role: "assistant",
          text: `${prose}\n\n\`\`\`\n${code}\n\`\`\`\n\n| a | b |\n| - | - |\n| ${"y".repeat(300)} | z |\n`,
          ts: 0,
        },
      ],
      awaitingInput: false,
      pendingQuestion: null,
      unavailable: null,
    });
    render(ChatView, props({ status: "idle" }));
    await expect.element(page.getByText(code)).toBeInTheDocument();
    await expect.poll(() => document.querySelector(".md-body table")).not.toBeNull();
    const width = (sel: string) => document.querySelector(sel)!.getBoundingClientRect().width;
    const measure = parseFloat(getComputedStyle(document.querySelector(".md-body p")!).maxWidth);
    expect(width(".md-body p")).toBeLessThanOrEqual(measure);
    expect(width(".md-body pre")).toBeGreaterThan(width(".md-body p"));
    expect(width(".md-body table")).toBeGreaterThan(width(".md-body p"));
  });

  it("fades the thread's top edge only once scrolled away from the top", async () => {
    mockMessages.mockResolvedValue({
      messages: Array.from({ length: 30 }, (_, i) => ({
        role: "assistant" as const,
        text: `line ${i}`,
        ts: i,
      })),
      awaitingInput: false,
      pendingQuestion: null,
      unavailable: null,
    });
    const { container } = await render(ChatView, props({ status: "idle" }));
    Object.assign(container.style, { height: "240px", display: "flex", flexDirection: "column" });
    await expect.element(page.getByText("line 29")).toBeInTheDocument();
    const thread = document.querySelector<HTMLElement>(".ac-thread")!;
    const scrollTo = (top: number) => {
      thread.scrollTop = top;
      thread.dispatchEvent(new Event("scroll"));
    };
    scrollTo(0);
    await expect.poll(() => thread.classList.contains("ac-faded")).toBe(false);
    scrollTo(100);
    await expect.poll(() => thread.classList.contains("ac-faded")).toBe(true);
    expect(getComputedStyle(thread).maskImage).toContain("linear-gradient");
    scrollTo(0);
    await expect.poll(() => thread.classList.contains("ac-faded")).toBe(false);
  });

  it("gives an assistant code block a copy button", async () => {
    mockMessages.mockResolvedValue({
      messages: [{ role: "assistant", text: "```\necho hi\n```", ts: 0 }],
      awaitingInput: false,
      pendingQuestion: null,
      unavailable: null,
    });
    render(ChatView, props({ status: "idle" }));
    await expect
      .element(page.getByRole("button", { name: m.markdown_copy_code() }))
      .toBeInTheDocument();
  });

  // The copy-status live region is `sr-only` (position: absolute). Unless the scroller is its
  // containing block it escapes the thread's clip, and on desktop it stretched the document
  // thousands of px below the shell for a scrollIntoView to scroll into.
  it("keeps absolutely positioned thread content inside the scroller", async () => {
    mockMessages.mockResolvedValue({
      messages: Array.from({ length: 30 }, (_, i) => ({
        role: "assistant" as const,
        text: `line ${i}`,
        ts: i,
      })),
      awaitingInput: false,
      pendingQuestion: null,
      unavailable: null,
    });
    const { container } = await render(ChatView, props({ status: "idle" }));
    // Stands in for the docked assistant's positioned grid column.
    Object.assign(container.style, {
      position: "relative",
      height: "240px",
      display: "flex",
      flexDirection: "column",
    });
    await expect.element(page.getByText("line 29")).toBeInTheDocument();
    const status = document.querySelector<HTMLElement>('.ac-thread [role="status"].sr-only')!;
    expect(getComputedStyle(status).position).toBe("absolute");
    expect(container.scrollHeight).toBeLessThanOrEqual(container.clientHeight + 1);
  });
});

describe("ChatView copy-on-select", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const said = (text: string) =>
    mockMessages.mockResolvedValue({
      messages: [{ role: "assistant", text, ts: 0 }],
      awaitingInput: false,
      pendingQuestion: null,
      unavailable: null,
    });
  const select = (node: Node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  };
  // A drag that starts on `from`; the release lands on the document, wherever the pointer is.
  const drag = (from: Element) => {
    from.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  };

  it("copies a finished selection in the thread on release, as the terminal does", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    said("Run **bun test** now.");
    render(ChatView, props({ status: "idle" }));
    await expect.poll(() => document.querySelector(".md-body p")).not.toBeNull();
    const p = document.querySelector(".md-body p")!;
    select(p);
    drag(p);
    expect(write).toHaveBeenCalledExactlyOnceWith("Run bun test now.");
  });

  it("leaves the clipboard alone for a plain click and for a selection in the composer", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    said("Run **bun test** now.");
    render(ChatView, props({ status: "idle" }));
    await expect.poll(() => document.querySelector(".md-body p")).not.toBeNull();
    getSelection()!.removeAllRanges();
    drag(document.querySelector(".md-body p")!);
    const input = page
      .getByRole("textbox", { name: m.session_chat_input_label() })
      .element() as HTMLTextAreaElement;
    input.value = "a draft";
    input.focus();
    input.select();
    drag(input);
    expect(write).not.toHaveBeenCalled();
  });
});

describe("ChatView compaction", () => {
  const lines = (n: number) =>
    Array.from({ length: n }, (_, i) => `Paragraph ${i + 1}.`).join("\n\n");
  const show = (...messages: Awaited<ReturnType<typeof getSessionMessages>>["messages"]) => {
    mockMessages.mockResolvedValue({
      messages,
      awaitingInput: false,
      pendingQuestion: null,
      unavailable: null,
    });
    return render(ChatView, props({ status: "idle" }));
  };
  const compaction = (text: string) =>
    ({ role: "user", text, ts: 2000, compaction: true }) as const;
  const more = () => page.getByRole("button", { name: m.session_chat_show_more() });
  const less = () => page.getByRole("button", { name: m.session_chat_show_less() });
  const body = () => document.querySelector<HTMLElement>(".cr-body")!;

  it("previews a long summary and toggles the rest", async () => {
    show(compaction(lines(60)));
    await expect.element(page.getByText(m.session_chat_compacted())).toBeVisible();
    await expect.element(more()).toBeVisible();
    expect(document.querySelector(".ac-mine")).toBeNull();
    expect(body().clientHeight).toBeLessThan(100);
    await more().click();
    await expect.element(less()).toHaveAttribute("aria-expanded", "true");
    expect(body().clientHeight).toBeGreaterThan(1000);
    await less().click();
    await expect.element(more()).toBeInViewport();
    expect(body().clientHeight).toBeLessThan(100);
  });

  it("the clipped part adds nothing to the thread's scroll area", async () => {
    show(compaction(`${lines(60)}\n\n[report](/home/u/report.md)`));
    await expect.element(more()).toBeVisible();
    await expect.poll(() => document.querySelector(".cr-body .sr-only")).not.toBeNull();
    const thread = document.querySelector<HTMLElement>(".ac-thread")!;
    const stack = document.querySelector<HTMLElement>(".ac-stack")!;
    expect(thread.scrollHeight).toBeLessThan(
      Math.max(stack.offsetHeight, thread.clientHeight) + 100,
    );
  });

  it("a short summary has no toggle", async () => {
    show(compaction("Nothing much."));
    await expect.element(page.getByText("Nothing much.")).toBeVisible();
    expect(more().query()).toBeNull();
  });

  it("opening it at the thread's end keeps its start in view", async () => {
    const view = await show(
      { role: "assistant", text: lines(40), ts: 1000 },
      compaction(lines(60)),
    );
    view.container.style.cssText = "display:flex;flex-direction:column;height:500px";
    const thread = document.querySelector<HTMLElement>(".ac-thread")!;
    await expect.element(more()).toBeVisible();
    await expect
      .poll(
        () => thread.scrollTop > 0 && thread.scrollHeight - thread.scrollTop - thread.clientHeight,
      )
      .toBeLessThan(2);
    await more().click();
    await expect.element(less()).toBeInTheDocument();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await expect.element(page.getByText(m.session_chat_compacted())).toBeInViewport();
  });

  it("the operator's own long message stays whole", async () => {
    show({ role: "user", text: lines(60), ts: 1000 });
    await expect.element(page.getByText("Paragraph 60.", { exact: false })).toBeInTheDocument();
    expect(more().query()).toBeNull();
    expect(document.querySelector(".ac-bubble")!.clientHeight).toBeGreaterThan(1000);
  });
});

describe("ChatView steers", () => {
  const critic =
    "The PR critic reviewed your latest push. These are the BLOCKING points:\n\n1. fix it";
  const wrapped = `\n\n<pasted_content id="2c65">\n${critic}\n</pasted_content id="2c65">\n`;
  let previous: typeof steers.list;
  beforeEach(() => {
    previous = steers.list;
    steers.list = [
      {
        id: "t",
        label: "Retest",
        emoji: "🧪",
        text: "Run the tests again",
        inSteerBar: true,
        onIssues: false,
      },
    ];
  });
  afterEach(() => {
    steers.list = previous;
  });

  it("a Shepherd steer is a collapsed card that expands to its text", async () => {
    mockMessages.mockResolvedValue({
      messages: [{ role: "user", text: wrapped, ts: 1000, steer: "review" }],
      awaitingInput: false,
      pendingQuestion: null,
      unavailable: null,
    });
    render(ChatView, props({ status: "idle" }));
    const summary = page.getByText(m.session_chat_steer_by({ kind: m.pulse_event_review() }));
    await expect.element(summary).toBeVisible();
    await expect.element(page.getByText("1. fix it", { exact: false })).not.toBeVisible();
    await summary.click();
    await expect.element(page.getByText("1. fix it", { exact: false })).toBeVisible();
    expect(document.body.textContent).not.toContain("pasted_content");
    expect(document.querySelector(".ac-mine")).toBeNull();
  });

  it("the initial prompt reads as Markdown without fence markers; later messages stay plain", async () => {
    const prompt =
      "Fix it\n⟦UNTRUSTED:issue #8 body:ab12⟧\n## Problem\n\nOn `/settings/staff` it fails.\n⟦/UNTRUSTED:issue #8 body:ab12⟧";
    mockMessages.mockResolvedValue({
      messages: [
        { role: "user", text: prompt, ts: 1000, initial: true },
        { role: "user", text: "## not a heading", ts: 2000 },
      ],
      awaitingInput: false,
      pendingQuestion: null,
      unavailable: null,
    });
    render(ChatView, props({ status: "idle" }));
    await expect
      .poll(() => document.querySelector(".ac-bubble .md-body h2")?.textContent)
      .toBe("Problem");
    expect(document.querySelector(".ac-bubble .md-body code")?.textContent).toBe("/settings/staff");
    expect(document.body.textContent).not.toContain("UNTRUSTED");
    const bubbles = document.querySelectorAll(".ac-bubble");
    expect(bubbles[1]?.querySelector(".md-body")).toBeNull();
    expect(bubbles[1]?.querySelector("p")?.textContent).toBe("## not a heading");
  });

  it("a message that is a saved steer names its chip, in a session only", async () => {
    mockMessages.mockResolvedValue({
      messages: [{ role: "user", text: "Run the tests again", ts: 0 }],
      awaitingInput: false,
      pendingQuestion: null,
      unavailable: null,
    });
    const view = await render(ChatView, props({ status: "idle" }));
    await expect.element(page.getByText(`${m.assistant_chat_you()} · 🧪 Retest`)).toBeVisible();
    await view.unmount();
    render(ChatView, props({ status: "idle", variant: "assistant" }));
    await expect.element(page.getByText("Run the tests again")).toBeVisible();
    expect(page.getByText("🧪 Retest", { exact: false }).query()).toBeNull();
  });

  it("echo shows a steer as sent, and drops it when the send fails", async () => {
    const view = await render(ChatView, props({ status: "idle" }));
    let fail!: (ok: boolean) => void;
    view.component.echo("Run the tests again", new Promise<boolean>((r) => (fail = r)));
    await expect.element(page.getByText("Run the tests again")).toBeVisible();
    await expect.element(page.getByText(m.assistant_chat_sent())).toBeVisible();
    fail(false);
    await expect.element(page.getByText(m.session_chat_send_failed())).toBeVisible();
    expect(page.getByText("Run the tests again").query()).toBeNull();
  });

  it("a settled echo stays gone once its row leaves the message window", async () => {
    const view = await render(ChatView, props({ status: "idle" }));
    view.component.echo("so we need to upgrade?", Promise.resolve(true));
    await expect.element(page.getByText(m.assistant_chat_sent())).toBeVisible();
    const window = (text: string) => ({
      messages: [{ role: "user" as const, text, ts: Date.now() + 1000 }],
      awaitingInput: false,
      pendingQuestion: null,
      unavailable: null,
    });
    mockMessages.mockResolvedValue(window("so we need to upgrade?"));
    await view.rerender({ status: "running" });
    await expect.poll(() => page.getByText(m.assistant_chat_sent()).query()).toBeNull();
    // Newer messages pushed the echo's row out of the window the server returns.
    mockMessages.mockResolvedValue(window("a later message"));
    await view.rerender({ status: "idle" });
    await expect.element(page.getByText("a later message")).toBeVisible();
    expect(page.getByText("so we need to upgrade?").query()).toBeNull();
    expect(page.getByText(m.assistant_chat_sent()).query()).toBeNull();
  });

  it("a send the transcript never matches stays above the answer it got", async () => {
    const conversation = (
      ...messages: { role: "user" | "assistant"; text: string; ts: number }[]
    ) => ({
      messages,
      awaitingInput: false,
      pendingQuestion: null,
      unavailable: null,
    });
    const earlier = { role: "assistant" as const, text: "Earlier answer.", ts: 1000 };
    mockMessages.mockResolvedValue(conversation(earlier));
    const view = await render(ChatView, props({ status: "idle", variant: "assistant" }));
    await expect.element(page.getByText("Earlier answer.")).toBeVisible();
    view.component.echo("Was ist los?", Promise.resolve(true));
    mockMessages.mockResolvedValue(
      conversation(
        earlier,
        { role: "user", text: "Was ist los?\n\n<notice>…</notice>", ts: 2000 },
        { role: "assistant", text: "Here is the answer.", ts: 3000 },
      ),
    );
    await view.rerender({ status: "running" });
    await expect.element(page.getByText("Here is the answer.")).toBeVisible();
    const sent = page.getByText(m.assistant_chat_sent()).element();
    const follows = (a: Element, b: Element) =>
      !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(page.getByText("Earlier answer.").element(), sent)).toBe(true);
    expect(follows(sent, page.getByText("Here is the answer.").element())).toBe(true);
  });
});

describe("ChatView speakers", () => {
  it("the operator's message sits at the right edge, named above it; the agent stays left", async () => {
    mockMessages.mockResolvedValue({
      messages: [
        { role: "assistant", text: "The export is done.", ts: 1000 },
        { role: "user", text: "Ship it", ts: 2000 },
      ],
      awaitingInput: false,
      pendingQuestion: null,
      unavailable: null,
    });
    render(ChatView, props({ status: "idle" }));
    const mine = page.getByText("Ship it");
    const theirs = page.getByText("The export is done.");
    await expect.element(mine).toBeVisible();
    await expect.element(theirs).toBeVisible();
    const thread = page.getByRole("log").element().getBoundingClientRect();
    const bubble = mine.element().getBoundingClientRect();
    const reply = theirs.element().getBoundingClientRect();
    expect(thread.right - bubble.right).toBeLessThan(48);
    expect(bubble.left).toBeGreaterThan(reply.left);
    const you = page.getByText(m.assistant_chat_you(), { exact: true }).element();
    expect(you.compareDocumentPosition(mine.element()) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });
});

describe("ChatView command menu", () => {
  const command = (name: string, provider: "claude" | "codex" = "claude"): SlashCommand => ({
    id: `test:${provider}:${name}`,
    name,
    description: `${name} description`,
    scope: "user",
    kind: "skill",
    invocationName: name,
    providers: [provider],
    invocations: { [provider]: provider === "codex" ? `$${name}` : `/${name}` },
  });
  const typed = (over: Record<string, unknown> = {}) =>
    props({ status: "idle", repoPath: "/repo", ...over });
  const rows = () => [...document.querySelectorAll(".sc-name")].map((el) => el.textContent);
  const menuOpen = () => expect.poll(() => rows().length).toBeGreaterThan(0);
  const input = () => page.getByRole("textbox");

  beforeEach(() => {
    mockCommands.mockReset();
    mockCommands.mockResolvedValue({ commands: [command("review")] });
  });

  it("/ lists the repo's commands plus /compact, not /clear", async () => {
    render(ChatView, typed());
    await input().fill("/");
    await menuOpen();
    expect(rows()).toEqual(["/compact", "/review"]);
    expect(mockCommands).toHaveBeenCalledWith("/repo", { provider: "claude" });
  });

  it("a repo command named compact shadows the built-in", async () => {
    mockCommands.mockResolvedValue({ commands: [command("compact")] });
    render(ChatView, typed());
    await input().fill("/comp");
    await menuOpen();
    expect(rows()).toEqual(["/compact"]);
    expect(document.querySelector(".sc-desc")?.textContent?.trim()).toBe("compact description");
  });

  it("Enter fills the command, a second Enter sends it", async () => {
    const onsend = vi.fn(() => true);
    render(ChatView, typed({ onsend }));
    await input().fill("/rev");
    await menuOpen();
    await userEvent.keyboard("{Enter}");
    await expect.element(input()).toHaveValue("/review ");
    expect(onsend).not.toHaveBeenCalled();
    await expect.poll(() => rows()).toEqual([]);
    await userEvent.keyboard("{Enter}");
    expect(onsend).toHaveBeenCalledWith("/review");
  });

  it("Tab fills, arrows move the highlight, a click fills", async () => {
    render(ChatView, typed());
    await input().fill("/");
    await menuOpen();
    await userEvent.keyboard("{ArrowDown}");
    await expect
      .poll(() => document.querySelector(".sc-row.active .sc-name")?.textContent)
      .toBe("/review");
    await userEvent.keyboard("{Tab}");
    await expect.element(input()).toHaveValue("/review ");

    await input().fill("/");
    await menuOpen();
    // Mounted bare, the composer tops the page and the upward menu has no room to be clicked.
    document
      .querySelector(".sc-row")!
      .dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    await expect.element(input()).toHaveValue("/compact ");
  });

  it("Shift+Enter keeps breaking the line while the menu is open", async () => {
    const onsend = vi.fn(() => true);
    render(ChatView, typed({ onsend }));
    await input().fill("/rev");
    await menuOpen();
    const event = new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, cancelable: true });
    (document.querySelector("textarea") as HTMLTextAreaElement).dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(onsend).not.toHaveBeenCalled();
  });

  it("Escape closes the menu; only the next one interrupts a working agent", async () => {
    const oninterrupt = vi.fn();
    render(ChatView, typed({ status: "running", oninterrupt }));
    await input().fill("/");
    await menuOpen();
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => rows()).toEqual([]);
    expect(oninterrupt).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    expect(oninterrupt).toHaveBeenCalledOnce();
  });

  it("with no match, Enter sends what was typed", async () => {
    const onsend = vi.fn(() => true);
    render(ChatView, typed({ onsend }));
    await input().fill("/unknown");
    await expect.element(page.getByText(m.slash_menu_empty())).toBeVisible();
    await userEvent.keyboard("{Enter}");
    expect(onsend).toHaveBeenCalledWith("/unknown");
  });

  it("/clear typed in full sends, even with a longer command matching it", async () => {
    mockCommands.mockResolvedValue({ commands: [command("clear-cache")] });
    const onsend = vi.fn(() => true);
    render(ChatView, typed({ onsend }));
    await input().fill("/clear");
    await menuOpen();
    await userEvent.keyboard("{Enter}");
    expect(onsend).toHaveBeenCalledWith("/clear");
  });

  it("/clear still fills a command the operator chose from the menu", async () => {
    mockCommands.mockResolvedValue({ commands: [command("clear"), command("clear-cache")] });
    const onsend = vi.fn(() => true);
    render(ChatView, typed({ onsend }));
    await input().fill("/clear");
    await menuOpen();
    await userEvent.keyboard("{ArrowDown}");
    await userEvent.keyboard("{Enter}");
    await expect.element(input()).toHaveValue("/clear-cache ");
    expect(onsend).not.toHaveBeenCalled();
  });

  it("a shorter reload keeps the highlight on a real row", async () => {
    mockCommands.mockResolvedValueOnce({
      commands: ["a", "b", "c", "d"].map((n) => command(`cmd-${n}`)),
    });
    render(ChatView, typed());
    await input().fill("/");
    await menuOpen();
    await input().fill("");
    await expect.poll(() => rows()).toEqual([]);

    let reload!: (value: { commands: SlashCommand[] }) => void;
    mockCommands.mockReturnValueOnce(new Promise((resolve) => (reload = resolve)));
    await input().fill("/");
    await menuOpen();
    await userEvent.keyboard("{ArrowUp}");
    await expect
      .poll(() => document.querySelector(".sc-row.active .sc-name")?.textContent)
      .toBe("/compact");
    reload({ commands: [command("review")] });
    await expect.poll(() => rows()).toEqual(["/compact", "/review"]);
    await expect
      .poll(() => document.querySelector(".sc-row.active .sc-name")?.textContent)
      .toBe("/review");
    await userEvent.keyboard("{Enter}");
    await expect.element(input()).toHaveValue("/review ");
  });

  it("a failed load still offers /compact and never blocks sending", async () => {
    mockCommands.mockRejectedValue(new Error("down"));
    render(ChatView, typed());
    await input().fill("/");
    await menuOpen();
    expect(rows()).toEqual(["/compact"]);
  });

  it("a mid-text path opens no menu and Enter sends", async () => {
    const onsend = vi.fn(() => true);
    render(ChatView, typed({ onsend }));
    await input().fill("see /review");
    await userEvent.keyboard("{Enter}");
    expect(onsend).toHaveBeenCalledWith("see /review");
    expect(mockCommands).not.toHaveBeenCalled();
  });

  it("escapes a pane that clips it, and stays on screen", async () => {
    mockCommands.mockResolvedValue({
      commands: Array.from({ length: 12 }, (_, i) => command(`cmd-${i + 10}`)),
    });
    render(ChatView, typed());
    const pane = document.querySelector(".ac")!.parentElement!;
    Object.assign(pane.style, {
      position: "relative",
      marginTop: "150px",
      height: "120px",
      display: "flex",
      flexDirection: "column",
      overflow: "hidden",
    });
    await input().fill("/");
    await menuOpen();
    const panel = document.querySelector(".sc-panel")!.getBoundingClientRect();
    expect(panel.top).toBeLessThan(pane.getBoundingClientRect().top);
    expect(panel.top).toBeGreaterThanOrEqual(0);
    const first = document.querySelector(".sc-row")!.getBoundingClientRect();
    const hit = document.elementFromPoint(first.left + 20, first.top + 10);
    expect(hit?.closest(".sc-row")).not.toBeNull();
  });

  it("a Codex session offers $ mentions only, in place, without /compact", async () => {
    mockCommands.mockResolvedValue({ commands: [command("codex-only", "codex")] });
    render(ChatView, typed({ agentProvider: "codex" }));
    await input().fill("/");
    expect(mockCommands).not.toHaveBeenCalled();
    await input().fill("use $");
    await menuOpen();
    expect(rows()).toEqual(["$codex-only"]);
    await userEvent.keyboard("{Enter}");
    await expect.element(input()).toHaveValue("use $codex-only ");
  });

  it("without a repo (the assistant) there is no menu", async () => {
    render(ChatView, typed({ repoPath: undefined, variant: "assistant" }));
    await input().fill("/");
    expect(mockCommands).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
  });
});

describe("HUD asynchronous delivery", () => {
  it("retains the operator draft when a switch rejects delivery", async () => {
    render(
      ChatView,
      props({ variant: "assistant", status: "done", onsend: vi.fn(async () => false) }),
    );
    const input = page.getByRole("textbox");
    await input.fill("keep this question");
    await page.getByRole("button", { name: m.assistant_chat_send(), exact: true }).click();
    await expect.element(input).toHaveValue("keep this question");
  });
});

describe("ChatView drafts", () => {
  const input = () => page.getByRole("textbox");

  it("an unsent draft comes back when its session's Chat remounts", async () => {
    const first = await render(ChatView, props({ sessionId: "draft-a", status: "idle" }));
    await input().fill("half a thought");
    await first.unmount();
    render(ChatView, props({ sessionId: "draft-a", status: "idle" }));
    await expect.element(input()).toHaveValue("half a thought");
  });

  it("another session never inherits the draft", async () => {
    const first = await render(ChatView, props({ sessionId: "draft-b", status: "idle" }));
    await input().fill("for b only");
    await first.unmount();
    render(ChatView, props({ sessionId: "draft-c", status: "idle" }));
    await expect.element(input()).toHaveValue("");
  });

  it("a send that fails later gives its words back, even after a session switch", async () => {
    let fail: (ok: boolean) => void = () => {};
    const onsend = vi.fn(() => new Promise<boolean>((resolve) => (fail = resolve)));
    const first = await render(ChatView, props({ sessionId: "draft-e", status: "idle", onsend }));
    await input().fill("do not lose me");
    await page.getByRole("button", { name: m.assistant_chat_send(), exact: true }).click();
    await expect.element(input()).toHaveValue("");
    await first.unmount();
    fail(false);
    await Promise.resolve();
    render(ChatView, props({ sessionId: "draft-e", status: "idle" }));
    await expect.element(input()).toHaveValue("do not lose me");
  });

  it("a send that fails after the operator came back fills the remounted Chat and says so", async () => {
    let fail: (ok: boolean) => void = () => {};
    const onsend = vi.fn(() => new Promise<boolean>((resolve) => (fail = resolve)));
    const first = await render(ChatView, props({ sessionId: "draft-f", status: "idle", onsend }));
    await input().fill("still here?");
    await page.getByRole("button", { name: m.assistant_chat_send(), exact: true }).click();
    await first.unmount();
    render(ChatView, props({ sessionId: "draft-f", status: "idle" }));
    await expect.element(input()).toHaveValue("");
    fail(false);
    await expect.element(input()).toHaveValue("still here?");
    await expect.element(page.getByText(m.session_chat_send_failed())).toBeVisible();
  });

  it("a sent message leaves no draft behind", async () => {
    const first = await render(ChatView, props({ sessionId: "draft-d", status: "idle" }));
    await input().fill("ship it");
    await page.getByRole("button", { name: m.assistant_chat_send(), exact: true }).click();
    await expect.element(input()).toHaveValue("");
    await first.unmount();
    render(ChatView, props({ sessionId: "draft-d", status: "idle" }));
    await expect.element(input()).toHaveValue("");
  });
});

describe("ChatView Artifact access (#4293)", () => {
  const input = () => page.getByRole("textbox");
  const row = () => document.querySelector("[data-testid=artifact-access]");

  beforeEach(() => {
    vi.mocked(getSessionArtifact).mockReset().mockResolvedValue({ trimmed: true });
  });

  it("typing /design into a trimmed session's composer explains it and offers the opt-in", async () => {
    render(ChatView, props({ status: "idle", agentProvider: "claude" }));
    await input().fill("use this reference");
    expect(row()).toBeNull();
    await input().fill("/design use this reference");
    await expect
      .element(page.getByRole("button", { name: m.artifact_access_enable() }))
      .toBeVisible();
    expect(getSessionArtifact).toHaveBeenCalledWith("s1");
  });

  it("never in the Operator Assistant or a Codex session", async () => {
    const assistant = await render(ChatView, props({ status: "idle", variant: "assistant" }));
    await input().fill("/design a hero");
    await assistant.unmount();
    render(ChatView, props({ status: "idle", agentProvider: "codex" }));
    await input().fill("/design a hero");
    expect(row()).toBeNull();
    expect(getSessionArtifact).not.toHaveBeenCalled();
  });
});

describe("ChatView: show an artifact's publish (#3877)", () => {
  type Messages = Awaited<ReturnType<typeof getSessionMessages>>;
  const T = Date.parse("2026-11-19T10:00:00Z");
  const call = (id: string, ts: number, summary: string) => ({
    ts,
    tool: id.startsWith("art") ? "Artifact" : "Read",
    summary,
    status: "ok" as const,
    toolUseId: id,
  });
  const transcript = (tools: ReturnType<typeof call>[]): Messages => ({
    messages: [
      { role: "assistant", text: "Working on it", ts: T },
      { role: "assistant", text: "Published", ts: T + 60_000 },
    ],
    awaitingInput: false,
    pendingQuestion: null,
    unavailable: null,
    tools,
  });
  const loaded = transcript([
    call("art_v1", T + 1000, "artifact v1"),
    call("read_1", T + 2000, "read a.ts"),
    call("art_v2", T + 3000, "artifact v2"),
  ]);
  const runHead = () => page.getByRole("button", { name: /3 tool calls/i });
  const callRow = (summary: string) =>
    [...document.querySelectorAll<HTMLElement>(".tr-calls li")].find((li) =>
      li.textContent?.includes(summary),
    );

  it("opens the run, scrolls to the call, focuses and highlights it", async () => {
    mockMessages.mockResolvedValue(loaded);
    const view = await render(ChatView, props({ status: "idle", tools: true }));
    await expect.element(runHead()).toBeVisible();
    expect(await view.component.revealTool("art_v2")).toBe("shown");
    await expect.poll(() => callRow("artifact v2")?.classList.contains("tr-hit")).toBe(true);
    expect(document.activeElement).toBe(callRow("artifact v2"));
    expect(callRow("artifact v1")?.classList.contains("tr-hit")).toBe(false);
    await expect.element(runHead()).toHaveAttribute("aria-expanded", "true");
  });

  it("a call outside the loaded window answers false after one fresh load", async () => {
    mockMessages.mockResolvedValue(loaded);
    const view = await render(ChatView, props({ status: "idle", tools: true }));
    await expect.element(runHead()).toBeVisible();
    const calls = mockMessages.mock.calls.length;
    expect(await view.component.revealTool("art_gone")).toBe("missing");
    expect(mockMessages.mock.calls.length).toBe(calls + 1);
  });

  it("a call the next load brings is revealed", async () => {
    mockMessages.mockResolvedValueOnce(transcript([call("read_1", T + 2000, "read a.ts")]));
    const view = await render(ChatView, props({ status: "idle", tools: true }));
    await expect.element(page.getByText("read a.ts")).toBeVisible();
    mockMessages.mockResolvedValue(loaded);
    expect(await view.component.revealTool("art_v2")).toBe("shown");
  });

  it("a status change mid-reveal discards the reveal's own load, and the new poll's load still counts", async () => {
    mockMessages.mockResolvedValueOnce(transcript([call("read_1", T + 2000, "read a.ts")]));
    const view = await render(ChatView, props({ status: "idle", tools: true }));
    await expect.element(page.getByText("read a.ts")).toBeVisible();

    // The reveal's load hangs; the status change replaces the poll, and its load has the call.
    let settleStale!: (r: Messages) => void;
    mockMessages.mockImplementationOnce(() => new Promise<Messages>((r) => (settleStale = r)));
    mockMessages.mockResolvedValue(loaded);
    const revealed = view.component.revealTool("art_v1");
    await view.rerender({ status: "running" });
    expect(await revealed).toBe("shown");
    await expect.poll(() => callRow("artifact v1")?.classList.contains("tr-hit")).toBe(true);

    // The discarded response, landing late, never replaces the newer transcript.
    settleStale(transcript([call("read_1", T + 2000, "read a.ts")]));
    await new Promise((r) => setTimeout(r, 30));
    expect(callRow("artifact v1")).toBeDefined();
  });

  it("an older response that lands after a newer one of the same poll is dropped", async () => {
    mockMessages.mockResolvedValueOnce(transcript([call("read_1", T + 2000, "read a.ts")]));
    const view = await render(ChatView, props({ status: "idle", tools: true }));
    await expect.element(page.getByText("read a.ts")).toBeVisible();
    let settleOld!: (r: Messages) => void;
    mockMessages.mockImplementationOnce(() => new Promise<Messages>((r) => (settleOld = r)));
    mockMessages.mockResolvedValueOnce(loaded);
    const older = view.component.revealTool("art_gone"); // its load hangs
    expect(await view.component.revealTool("art_v2")).toBe("shown"); // a later load lands first
    settleOld(transcript([]));
    expect(await older).toBe("superseded");
    await new Promise((r) => setTimeout(r, 30));
    await expect.element(runHead()).toBeVisible();
  });

  it("every recorded publish of a shown artifact carries the chip; none once hidden", async () => {
    mockMessages.mockResolvedValue(loaded);
    const view = await render(
      ChatView,
      props({ status: "idle", tools: true, artifactToolIds: new Set(["art_v1", "art_v2"]) }),
    );
    await expect.element(runHead()).toBeVisible();
    // collapsed: the run's head says it holds one
    expect(document.querySelector(".tr-head .tr-chip")?.textContent).toBe(
      m.artifactrow_chat_chip(),
    );
    await runHead().click();
    const chipped = () =>
      [...document.querySelectorAll(".tr-calls li")]
        .filter((li) => li.querySelector(".tr-chip"))
        .map((li) => li.querySelector(".tr-summary")?.textContent);
    expect(chipped()).toEqual(["artifact v1", "artifact v2"]);
    await view.rerender({ artifactToolIds: new Set<string>() });
    expect(chipped()).toEqual([]);
  });

  it("without tool calls in view, or without an id, there is nothing to reveal", async () => {
    mockMessages.mockResolvedValue(loaded);
    const view = await render(ChatView, props({ status: "idle" }));
    expect(await view.component.revealTool("art_v2")).toBe("missing");
    const withTools = await render(ChatView, props({ status: "idle", tools: true }));
    expect(await withTools.component.revealTool(null)).toBe("missing");
  });

  it("a later jump supersedes one still waiting: the earlier never scrolls or takes focus", async () => {
    mockMessages.mockResolvedValueOnce(transcript([call("read_1", T + 2000, "read a.ts")]));
    const view = await render(ChatView, props({ status: "idle", tools: true }));
    await expect.element(page.getByText("read a.ts")).toBeVisible();
    // The first jump's reload hangs; the second's brings both calls.
    let settleFirst!: (r: Messages) => void;
    mockMessages.mockImplementationOnce(() => new Promise<Messages>((r) => (settleFirst = r)));
    mockMessages.mockResolvedValueOnce(loaded);
    const first = view.component.revealTool("art_v1");
    expect(await view.component.revealTool("art_v2")).toBe("shown");
    await expect.poll(() => document.activeElement).toBe(callRow("artifact v2"));
    settleFirst(loaded);
    expect(await first).toBe("superseded");
    await new Promise((r) => setTimeout(r, 30));
    expect(document.activeElement).toBe(callRow("artifact v2"));
    expect(callRow("artifact v1")?.classList.contains("tr-hit")).toBe(false);
  });
});

describe("ChatView lasting toggle (#4590)", () => {
  const input = () => page.getByRole("textbox", { name: m.session_chat_input_label() });
  const toggle = () => page.getByRole("button", { name: m.chat_lasting_toggle(), exact: true });

  it("is absent unless the session offers it", async () => {
    render(ChatView, props({ status: "done" }));
    await expect.element(input()).toBeVisible();
    expect(document.querySelector(".lasting-toggle")).toBeNull();
  });

  it("marks the next send lasting, then turns itself off", async () => {
    const onsend = vi.fn(() => true);
    render(ChatView, props({ status: "done", onsend, lastingAvailable: true }));
    await toggle().click();
    await expect.element(toggle()).toHaveAttribute("aria-pressed", "true");
    await input().fill("never touch src/a.ts");
    await userEvent.keyboard("{Enter}");
    expect(onsend).toHaveBeenCalledWith("never touch src/a.ts", { lasting: true });
    await expect.element(toggle()).toHaveAttribute("aria-pressed", "false");
    await input().fill("plain");
    await userEvent.keyboard("{Enter}");
    expect(onsend).toHaveBeenLastCalledWith("plain");
  });

  it("stays on when the lasting send fails", async () => {
    const onsend = vi.fn(() => Promise.resolve(false));
    render(ChatView, props({ status: "done", onsend, lastingAvailable: true }));
    await toggle().click();
    await input().fill("too long, say");
    await userEvent.keyboard("{Enter}");
    expect(onsend).toHaveBeenCalledWith("too long, say", { lasting: true });
    await expect.element(toggle()).toHaveAttribute("aria-pressed", "true");
  });

  it("is a paperclip-sized pin on a phone, still named Lasting", async () => {
    const onsend = vi.fn(() => true);
    render(ChatView, props({ status: "done", onsend, lastingAvailable: true, mobile: true }));
    await expect.element(toggle()).toBeVisible();
    const btn = document.querySelector<HTMLElement>(".lasting-toggle")!;
    expect(btn.querySelector("svg")).not.toBeNull();
    expect(btn.textContent?.trim()).toBe("");
    const clip = document.querySelector<HTMLElement>(".ac-attach")!;
    expect(btn.getBoundingClientRect().width).toBeLessThanOrEqual(
      clip.getBoundingClientRect().width + 2,
    );
    await toggle().click();
    await input().fill("keep the API stable");
    await page.getByRole("button", { name: m.assistant_chat_send() }).click();
    expect(onsend).toHaveBeenCalledWith("keep the API stable", { lasting: true });
  });
});
