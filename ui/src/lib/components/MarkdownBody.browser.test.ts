import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import "../../app.css";
import { m } from "#lib/paraglide/messages.js";
import { theme } from "#lib/theme.svelte.js";
import { toasts } from "#lib/toasts.svelte.js";
import MarkdownBody from "./MarkdownBody.svelte";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("MarkdownBody", () => {
  it("renders Markdown instead of showing the raw markers", async () => {
    const { container } = await render(MarkdownBody, {
      source: "## Warum\n\nDas ist **wichtig**.\n\n- eins\n- zwei",
    });
    await expect.poll(() => container.querySelector("h2")?.textContent).toBe("Warum");
    expect(container.querySelector("strong")?.textContent).toBe("wichtig");
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(container.textContent).not.toContain("##");
    expect(container.textContent).not.toContain("**");
  });

  it("shows list markers despite Tailwind's preflight reset", async () => {
    const { container } = await render(MarkdownBody, {
      source: "- a\n  - b\n\n1. c\n\n- [ ] d",
    });
    await expect.poll(() => container.querySelectorAll("li").length).toBe(4);
    const [a, b, c, d] = [...container.querySelectorAll("li")].map((li) => getComputedStyle(li));
    expect(a.listStyleType).toBe("disc");
    expect(b.listStyleType).toBe("circle");
    expect(c.listStyleType).toBe("decimal");
    expect(d.listStyleType).toBe("none");
  });

  it("shows only the checkbox on a loose task list", async () => {
    const { container } = await render(MarkdownBody, { source: "- [ ] a\n\n- [x] b" });
    await expect.poll(() => container.querySelectorAll("li > p > input").length).toBe(2);
    for (const li of container.querySelectorAll("li")) {
      expect(getComputedStyle(li).listStyleType).toBe("none");
    }
  });

  it("strips script and inline handlers", async () => {
    const { container } = await render(MarkdownBody, {
      source: 'ok <script>window.__x = 1</script><img src="x" onerror="window.__x = 1">',
    });
    await expect.poll(() => container.querySelector(".md-body")?.textContent).toContain("ok");
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")?.getAttribute("onerror")).toBeNull();
  });

  it("shows an issue author's external image as a link instead of loading it (#2099)", async () => {
    const { container } = await render(MarkdownBody, {
      source: "![screenshot](https://tracker.example/pixel.png)",
    });
    await expect.poll(() => container.querySelector(".md-body a")?.textContent).toBe("screenshot");
    expect(container.querySelector("img")).toBeNull();
  });

  it("shows the empty hint for a blank body", async () => {
    await render(MarkdownBody, { source: "  " });
    await expect.element(page.getByText(m.issuedetail_no_description())).toBeInTheDocument();
  });

  it("opens links in a new tab instead of navigating the app", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const { container } = await render(MarkdownBody, { source: "[docs](https://example.com/d)" });
    await expect.poll(() => container.querySelector("a")).not.toBeNull();
    container.querySelector("a")!.click();
    expect(open).toHaveBeenCalledWith("https://example.com/d", "_blank", "noopener");
  });
});

describe("MarkdownBody session links", () => {
  const sessionDesigs = new Map([["TASK-31", "s31"]]);

  it("renders Markdown links around known tokens but leaves code and unknown tokens alone", async () => {
    const { container } = await render(MarkdownBody, {
      source:
        "**TASK-31**\n\n| Session |\n| --- |\n| TASK-31 |\n\n- TASK-31\n\n`TASK-31`\n\n```\nTASK-31\n```\n\nTASK-99",
      sessionDesigs,
      onSessionLink: vi.fn(),
    });
    await expect.poll(() => container.querySelectorAll("a[data-session-id]").length).toBe(3);
    expect(container.querySelector("strong > a")?.textContent).toBe("TASK-31");
    expect(container.querySelector("td > a")?.textContent).toBe("TASK-31");
    expect(container.querySelector("code a")).toBeNull();
    expect(container.textContent).toContain("TASK-99");
  });

  it("selects on click and Enter without opening a tab or changing the location", async () => {
    const onSessionLink = vi.fn();
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const { container } = await render(MarkdownBody, {
      source: "**TASK-31**",
      sessionDesigs,
      onSessionLink,
    });
    await expect.poll(() => container.querySelector("a")).not.toBeNull();
    const a = container.querySelector("a")!;
    const href = location.href;
    a.click();
    a.focus();
    expect(document.activeElement).toBe(a);
    await userEvent.keyboard("{Enter}");
    expect(onSessionLink.mock.calls).toEqual([["s31"], ["s31"]]);
    expect(open).not.toHaveBeenCalled();
    expect(location.href).toBe(href);
  });

  it("updates links when the herd changes while the source stays the same", async () => {
    const { container, rerender } = await render(MarkdownBody, {
      source: "TASK-31",
      sessionDesigs: new Map(),
      onSessionLink: vi.fn(),
    });
    await expect.poll(() => container.querySelector("p")?.textContent).toBe("TASK-31");
    expect(container.querySelector("a")).toBeNull();
    await rerender({ sessionDesigs });
    await expect.poll(() => container.querySelector("a")?.dataset.sessionId).toBe("s31");
    await rerender({ sessionDesigs: new Map() });
    await expect.poll(() => container.querySelector("p")?.textContent).toBe("TASK-31");
    expect(container.querySelector("a")).toBeNull();
  });

  it("does not trust session markers supplied by the Markdown", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const onSessionLink = vi.fn();
    const { container } = await render(MarkdownBody, {
      source: '<a href="https://example.com/" data-session-id="s31">TASK-31</a>',
      sessionDesigs,
      onSessionLink,
    });
    await expect.poll(() => container.querySelector("a")).not.toBeNull();
    expect(container.querySelector("a")?.hasAttribute("data-session-id")).toBe(false);
    container.querySelector("a")!.click();
    expect(onSessionLink).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledWith("https://example.com/", "_blank", "noopener");
  });

  it("does not link without a navigation callback", async () => {
    const { container } = await render(MarkdownBody, { source: "TASK-31", sessionDesigs });
    await expect.poll(() => container.querySelector("p")?.textContent).toBe("TASK-31");
    expect(container.querySelector("a")).toBeNull();
  });

  // The Chat passes a fresh herd index on every session:new / archived / resync. An equal one
  // must not rebuild the body, or the operator's selection in it vanishes before it is copied.
  it("keeps the rendered body, and a selection in it, when an equal herd index arrives", async () => {
    const { container, rerender } = await render(MarkdownBody, {
      source: "Hallo **Welt**, TASK-31 ist fertig.\n\n```ts\nconst a = 1;\n```",
      sessionDesigs: new Map(sessionDesigs),
      onSessionLink: vi.fn(),
    });
    await expect
      .poll(() => container.querySelectorAll("pre code span[style*='color']").length, {
        timeout: 5000,
      })
      .toBeGreaterThan(0);
    const p = container.querySelector(".md-body p")!;
    const range = document.createRange();
    range.selectNodeContents(p);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
    const selected = getSelection()!.toString();
    expect(selected).toBe("Hallo Welt, TASK-31 ist fertig.");
    await rerender({ sessionDesigs: new Map(sessionDesigs) });
    // Long enough for a (wrongful) re-render and re-highlight with Shiki already loaded.
    await new Promise((r) => setTimeout(r, 300));
    expect(container.querySelector(".md-body p")).toBe(p);
    expect(getSelection()!.toString()).toBe(selected);
  });
});

describe("MarkdownBody code copy", () => {
  const source = "Run:\n\n```sh\nbun install\nbun run dev\n```\n\nand `inline` too.";

  it("adds no copy button unless asked", async () => {
    const { container } = await render(MarkdownBody, { source });
    await expect.poll(() => container.querySelector("pre")).not.toBeNull();
    expect(container.querySelector(".md-copy")).toBeNull();
    expect(container.querySelector(".md-code")).toBeNull();
  });

  it("copies a code block's exact text and confirms", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const { container } = await render(MarkdownBody, { source, copyCode: true });
    await expect.poll(() => container.querySelectorAll(".md-code .md-copy")).toHaveLength(1);
    // Highlighting re-renders the body; clicking before it lands would confirm on a detached button.
    await expect
      .poll(() => container.querySelector("pre code span"), { timeout: 5000 })
      .not.toBeNull();
    await userEvent.click(page.getByRole("button", { name: m.markdown_copy_code() }));
    expect(write).toHaveBeenCalledWith("bun install\nbun run dev\n");
    await expect
      .element(page.getByRole("button", { name: m.markdown_code_copied() }))
      .toHaveAttribute("data-copied");
    await expect.element(page.getByRole("status")).toHaveTextContent(m.markdown_code_copied());
    await expect
      .element(page.getByRole("button", { name: m.markdown_copy_code() }), { timeout: 3000 })
      .not.toHaveAttribute("data-copied");
  });

  it("adds no gap below a reply that ends in a code block", async () => {
    const { container } = await render(MarkdownBody, {
      source: "```\nx\n```",
      copyCode: true,
    });
    await expect.poll(() => container.querySelector(".md-code")).not.toBeNull();
    expect(getComputedStyle(container.querySelector(".md-code")!).marginBottom).toBe("0px");
  });

  it("toasts when the clipboard refuses", async () => {
    toasts.items = [];
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    const { container } = await render(MarkdownBody, { source, copyCode: true });
    await expect.poll(() => container.querySelector(".md-copy")).not.toBeNull();
    (container.querySelector(".md-copy") as HTMLButtonElement).click();
    await expect.poll(() => toasts.items.map((t) => t.text)).toContain(m.clipboard_copy_failed());
  });
});

describe("MarkdownBody code highlighting", () => {
  const spans = (el: Element) => el.querySelectorAll("pre code span[style*='color']");
  const colorOf = (el: Element, text: string) =>
    [...spans(el)].find((s) => s.textContent === text)?.getAttribute("style");

  afterEach(() => theme.setPref("dark"));

  it("colors a tagged fence and keeps its exact text", async () => {
    const code = "const n: number = 1; // one\n";
    const { container } = await render(MarkdownBody, { source: "```ts\n" + code + "```" });
    await expect.poll(() => spans(container).length, { timeout: 5000 }).toBeGreaterThan(1);
    expect(container.querySelector("pre code")!.textContent).toBe(code);
  });

  it("resolves language aliases", async () => {
    const { container } = await render(MarkdownBody, { source: "```sh\necho hi\n```" });
    await expect.poll(() => spans(container).length, { timeout: 5000 }).toBeGreaterThan(0);
  });

  it("leaves untagged and unknown fences plain", async () => {
    const { container } = await render(MarkdownBody, {
      source: "```\nconst a = 1\n```\n\n```nosuchlang\nconst b = 2\n```\n\n```ts\nlet c\n```",
    });
    // The ts fence colors last, so once it has spans the others have been tried too.
    await expect
      .poll(() => container.querySelectorAll("pre")[2]?.querySelector("span"), { timeout: 5000 })
      .not.toBeNull();
    const [plain, unknown] = container.querySelectorAll("pre code");
    expect(plain.querySelector("span")).toBeNull();
    expect(unknown.querySelector("span")).toBeNull();
    expect(unknown.textContent).toBe("const b = 2\n");
  });

  it("shows markup inside a fence as text, never as elements", async () => {
    const code = '<script>alert(1)</script><img src=x onerror="alert(2)">\n';
    const { container } = await render(MarkdownBody, { source: "```html\n" + code + "```" });
    await expect.poll(() => spans(container).length, { timeout: 5000 }).toBeGreaterThan(0);
    const el = container.querySelector("pre code")!;
    expect(el.querySelector("script, img")).toBeNull();
    expect(el.textContent).toBe(code);
  });

  it("recolors when the theme changes", async () => {
    theme.setPref("dark");
    const { container } = await render(MarkdownBody, { source: "```ts\nconst x = 1\n```" });
    await expect.poll(() => colorOf(container, "const"), { timeout: 5000 }).toBeTruthy();
    const dark = colorOf(container, "const");
    theme.setPref("light");
    await expect
      .poll(
        () => {
          const now = colorOf(container, "const");
          return !!now && now !== dark;
        },
        { timeout: 5000 },
      )
      .toBe(true);
  });

  it("copies a highlighted block's exact source", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const { container } = await render(MarkdownBody, {
      source: "```ts\nconst a = '<b>';\n```",
      copyCode: true,
    });
    await expect.poll(() => spans(container).length, { timeout: 5000 }).toBeGreaterThan(0);
    (container.querySelector(".md-copy") as HTMLButtonElement).click();
    await expect.poll(() => write.mock.calls[0]?.[0]).toBe("const a = '<b>';\n");
  });
});

describe("MarkdownBody host-path links (#3997)", () => {
  const source = "Saved [the report](/home/u/.local/state/x/report.md) and [plan](/wt/plan.md).";

  it("renders host paths as non-navigating text with a copy button", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const open = vi.spyOn(window, "open");
    const { container } = await render(MarkdownBody, { source });
    await expect.poll(() => container.querySelectorAll(".md-hostpath")).toHaveLength(2);
    expect(container.querySelector(".md-body a")).toBeNull();
    await userEvent.click(container.querySelector<HTMLElement>(".md-hostpath")!);
    expect(open).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: m.markdown_copy_host_path() }).first());
    expect(write).toHaveBeenCalledWith("/home/u/.local/state/x/report.md");
    await expect.element(page.getByRole("status")).toHaveTextContent(m.markdown_host_path_copied());
  });

  it("upgrades resolved paths to open the Files tab; unresolved stay copy-only", async () => {
    const resolveLocalPath = vi.fn(async (p: string) =>
      p === "/wt/plan.md"
        ? { source: "worktree" as const, path: "plan.md", type: "file" as const }
        : null,
    );
    const onOpenFile = vi.fn();
    const { container } = await render(MarkdownBody, { source, resolveLocalPath, onOpenFile });
    await expect.poll(() => container.querySelectorAll("button[data-open-file]")).toHaveLength(1);
    expect(container.querySelectorAll(".md-hostpath")).toHaveLength(1);
    expect(container.querySelectorAll("button[data-copy-path]")).toHaveLength(2);
    const open = container.querySelector<HTMLElement>("button[data-open-file]")!;
    expect(open.textContent).toBe("plan");
    expect(open.title).toBe(m.markdown_open_in_files());
    await userEvent.click(open);
    expect(onOpenFile).toHaveBeenCalledWith({ source: "worktree", path: "plan.md", type: "file" });
  });

  it("keeps the body when an equal herd index arrives with a fence and a resolved link", async () => {
    const resolveLocalPath = vi.fn(async () => ({
      source: "worktree" as const,
      path: "plan.md",
      type: "file" as const,
    }));
    const props = {
      source: "See [plan](/wt/plan.md), TASK-31.\n\n```ts\nconst a = 1;\n```",
      sessionDesigs: new Map([["TASK-31", "s31"]]),
      onSessionLink: vi.fn(),
      resolveLocalPath,
      onOpenFile: vi.fn(),
    };
    const { container, rerender } = await render(MarkdownBody, props);
    await expect
      .poll(() => container.querySelectorAll("pre code span[style*='color']").length, {
        timeout: 5000,
      })
      .toBeGreaterThan(0);
    await expect.poll(() => container.querySelector("button[data-open-file]")).not.toBeNull();
    const btn = container.querySelector("button[data-open-file]");
    const seen: (Element | null)[] = [];
    const obs = new MutationObserver(() => seen.push(container.querySelector(".md-hostpath")));
    obs.observe(container, { childList: true, subtree: true });
    await rerender({ sessionDesigs: new Map([["TASK-31", "s31"]]) });
    await new Promise((r) => setTimeout(r, 300));
    obs.disconnect();
    expect(seen).toEqual([]);
    expect(container.querySelector("button[data-open-file]")).toBe(btn);
  });

  it("does not resolve without an open callback", async () => {
    const resolveLocalPath = vi.fn(async () => null);
    const { container } = await render(MarkdownBody, { source, resolveLocalPath });
    await expect.poll(() => container.querySelectorAll(".md-hostpath")).toHaveLength(2);
    expect(resolveLocalPath).not.toHaveBeenCalled();
  });
});

describe("MarkdownBody issue refs", () => {
  it("links #N refs to the item's forge, but only with an issue URL", async () => {
    const source = "Follow-up to #441, see `#9`.";
    const { container } = await render(MarkdownBody, {
      source,
      issueUrl: "https://github.com/acme/app/issues/454",
    });
    await expect
      .poll(() => container.querySelector("a")?.getAttribute("href"))
      .toBe("https://github.com/acme/app/issues/441");
    expect(container.querySelector("code a")).toBeNull();

    const plain = await render(MarkdownBody, { source });
    await expect.poll(() => plain.container.querySelector("code")).not.toBeNull();
    expect(plain.container.querySelector("a")).toBeNull();
  });
});
