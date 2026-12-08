import { afterEach, describe, it, expect, vi } from "vitest";
import { tick } from "svelte";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../app.css";
import type { DrainStatus, ForgeKind, QueuedItem } from "#lib/types.js";
import type { RepoChip } from "./queue-strip";
import { m } from "#lib/paraglide/messages.js";
import { repoSettingsWindow } from "#lib/repo-settings-window.svelte.js";

// getDrainQueue is only exercised by the inline-expand interaction; stub it so no
// network call fires. Preserve the rest of #lib/api so the import graph resolves.
const getDrainQueueFn = vi.fn(async (): Promise<QueuedItem[]> => []);
const getRepoWebFn = vi.fn(
  async (): Promise<{ slug: string | null; webUrl: string | null; kind: ForgeKind | null }> => ({
    slug: null,
    webUrl: null,
    kind: null,
  }),
);
vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return { ...actual, getDrainQueue: getDrainQueueFn, getRepoWeb: getRepoWebFn };
});

const { default: RepoSwitcher } = await import("./RepoSwitcher.svelte");
// After the api mock: the icon store loads through #lib/api.
const { projectIcons } = await import("#lib/projectIcons.svelte.js");

afterEach(() => {
  vi.useRealTimers();
  repoSettingsWindow.target = null;
  getDrainQueueFn.mockClear();
  getRepoWebFn.mockClear();
  getRepoWebFn.mockResolvedValue({ slug: null, webUrl: null, kind: null });
});

function drain(partial: Partial<DrainStatus> & { repoPath: string }): DrainStatus {
  return {
    enabled: true,
    paused: false,
    reason: null,
    detail: null,
    queued: 0,
    inFlight: 0,
    max: 4,
    epicParent: null,
    ...partial,
  };
}

function chip(partial: Partial<RepoChip> & { repoPath: string }): RepoChip {
  return {
    count: 1,
    mirrored: 0,
    paths: partial.repoPath.startsWith("project:") ? [] : [partial.repoPath],
    repo: null,
    label: partial.repoPath.split("/").at(-1)!,
    iconKeys: [partial.repoPath],
    drain: null,
    ...partial,
  };
}

describe("RepoSwitcher — one chip per forge repository (#4426)", () => {
  it("shows a lone chip combining this machine and another, with its count, and filters on click", async () => {
    const onrepofilter = vi.fn();
    render(RepoSwitcher, {
      chips: [chip({ repoPath: "/p/app", count: 4, mirrored: 3 })],
      repoFilter: new Set<string>(),
      onrepofilter,
    });
    const app = page.getByRole("button", { name: m.repo_filter_apply_aria({ repo: "app" }) });
    await expect.element(app).toBeVisible();
    expect(app.element().querySelector(".rs-count")?.textContent).toBe("4");
    await app.click();
    expect(onrepofilter).toHaveBeenCalledWith("/p/app", false);
  });

  it("names chips that would read alike by owner, in text and aria label", async () => {
    render(RepoSwitcher, {
      chips: [
        chip({ repoPath: "/p/app", label: "acme/app" }),
        chip({
          repoPath: "project:github.com:other/app",
          label: "other/app",
          count: 2,
          mirrored: 2,
        }),
      ],
      repoFilter: new Set<string>(),
      onrepofilter: () => {},
    });
    const acme = page.getByRole("button", { name: m.repo_filter_apply_aria({ repo: "acme/app" }) });
    const other = page.getByRole("button", {
      name: m.repo_filter_apply_aria({ repo: "other/app" }),
    });
    await expect.element(acme).toMatchTextContent("acme/app");
    await expect.element(other).toMatchTextContent("other/app");
  });

  it("shows an emoji saved under a chip's key from before hosts", async () => {
    const saved = projectIcons.map;
    projectIcons.apply({ "project:acme/app": "🦊" });
    try {
      render(RepoSwitcher, {
        chips: [
          chip({
            repoPath: "project:github.com:acme/app",
            label: "app",
            iconKeys: ["project:github.com:acme/app", "project:acme/app"],
          }),
          chip({ repoPath: "/p/beta" }),
        ],
        repoFilter: new Set<string>(),
        onrepofilter: () => {},
      });
      const app = page.getByRole("button", { name: m.repo_filter_apply_aria({ repo: "app" }) });
      await expect.element(app).toMatchTextContent("🦊");
    } finally {
      projectIcons.apply(saved);
    }
  });
});

describe("RepoSwitcher — filter rail", () => {
  it("renders the rail with a chip per repo (≥2 chips) and no leading 'all' chip", async () => {
    render(RepoSwitcher, {
      chips: [chip({ repoPath: "/repo/alpha", count: 2 }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set<string>(),
      onrepofilter: () => {},
    });
    await expect.element(page.getByRole("group", { name: m.repo_switcher_label() })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: m.repo_filter_apply_aria({ repo: "alpha" }) }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: m.repo_filter_apply_aria({ repo: "beta" }) }))
      .toBeVisible();
  });

  it("plain-clicking a repo chip reports its full path with additive=false", async () => {
    const onrepofilter = vi.fn();
    render(RepoSwitcher, {
      chips: [chip({ repoPath: "/repo/alpha" }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set<string>(),
      onrepofilter,
    });
    await page.getByRole("button", { name: m.repo_filter_apply_aria({ repo: "beta" }) }).click();
    expect(onrepofilter).toHaveBeenCalledWith("/repo/beta", false);
  });

  it("Shift-clicking a repo chip reports it with additive=true (combo select)", async () => {
    const onrepofilter = vi.fn();
    render(RepoSwitcher, {
      chips: [chip({ repoPath: "/repo/alpha" }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set(["/repo/alpha"]),
      onrepofilter,
    });
    const beta = page.getByRole("button", { name: m.repo_filter_apply_aria({ repo: "beta" }) });
    beta.element().dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    expect(onrepofilter).toHaveBeenCalledWith("/repo/beta", true);
  });

  it("keyboard Shift+Enter on a focused chip performs an additive toggle", async () => {
    const onrepofilter = vi.fn();
    render(RepoSwitcher, {
      chips: [chip({ repoPath: "/repo/alpha" }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set(["/repo/alpha"]),
      onrepofilter,
    });
    const beta = page
      .getByRole("button", { name: m.repo_filter_apply_aria({ repo: "beta" }) })
      .element() as HTMLButtonElement;
    beta.focus();
    // Enter/Space activation on a button surfaces as a click event carrying the modifier state;
    // a real keyboard Shift+Enter dispatches a click with shiftKey=true.
    beta.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    expect(onrepofilter).toHaveBeenCalledWith("/repo/beta", true);
  });

  it("clicking the active repo chip reports it with additive=false (page clears the sole selection)", async () => {
    const onrepofilter = vi.fn();
    render(RepoSwitcher, {
      chips: [chip({ repoPath: "/repo/alpha" }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set(["/repo/alpha"]),
      onrepofilter,
    });
    // active chip carries the "showing X only — click to show all" aria label
    await page.getByRole("button", { name: m.repo_filter_active_aria({ repo: "alpha" }) }).click();
    expect(onrepofilter).toHaveBeenCalledWith("/repo/alpha", false);
  });

  it("with a multi-repo selection, a selected chip uses the multi-select aria label (not the sole-selection one)", async () => {
    render(RepoSwitcher, {
      chips: [chip({ repoPath: "/repo/alpha" }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set(["/repo/alpha", "/repo/beta"]),
      onrepofilter: () => {},
    });
    // plain click collapses to just this repo, so the label must NOT promise "show all repos"
    await expect
      .element(
        page.getByRole("button", { name: m.repo_filter_active_multi_aria({ repo: "alpha" }) }),
      )
      .toBeVisible();
  });

  it("sorts the pinned repo to the first chip slot and marks it for assistive tech", async () => {
    const { container } = await render(RepoSwitcher, {
      chips: [
        chip({ repoPath: "/repo/alpha" }),
        chip({ repoPath: "/repo/beta" }),
        chip({ repoPath: "/repo/gamma" }),
      ],
      repoFilter: new Set<string>(),
      pinnedRepo: "/repo/beta",
      onrepofilter: () => {},
    });

    const names = Array.from(container.querySelectorAll(".rs-name")).map((el) => el.textContent);
    expect(names).toEqual(["beta", "alpha", "gamma"]);
    expect(container.querySelector(".rs-chip.pinned .rs-pin-mark"), "pin mark").not.toBeNull();
    await expect
      .element(
        page.getByRole("button", {
          name: `${m.repo_filter_apply_aria({ repo: "beta" })} ${m.repo_chip_pinned_aria()}`,
        }),
      )
      .toBeVisible();
  });

  it("right-clicking a repo chip opens the pin menu without changing the filter", async () => {
    const onrepofilter = vi.fn();
    const onpinrepo = vi.fn();
    render(RepoSwitcher, {
      chips: [chip({ repoPath: "/repo/alpha" }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set<string>(),
      onrepofilter,
      onpinrepo,
    });
    const alpha = document.querySelector(".rs-chip") as HTMLElement;
    alpha.dispatchEvent(
      new MouseEvent("contextmenu", { button: 2, clientX: 40, clientY: 40, bubbles: true }),
    );
    await tick();

    const menu = document.querySelector(".rs-menu") as HTMLElement;
    expect(menu, "repo pin menu opened").not.toBeNull();
    expect(menu.getAttribute("role")).toBe("menu");
    expect(onrepofilter).not.toHaveBeenCalled();

    (menu.querySelector(".rs-menu-item") as HTMLElement).click();
    await tick();
    expect(onpinrepo).toHaveBeenCalledWith("/repo/alpha");
    expect(document.querySelector(".rs-menu"), "menu closes after pin").toBeNull();
  });

  it("anchors a keyboard-opened context menu to the focused chip instead of viewport origin", async () => {
    render(RepoSwitcher, {
      chips: [chip({ repoPath: "/repo/alpha" }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set<string>(),
      onrepofilter: () => {},
    });
    const alpha = document.querySelector(".rs-chip") as HTMLElement;
    vi.spyOn(alpha, "getBoundingClientRect").mockReturnValue({
      x: 120,
      y: 30,
      left: 120,
      top: 30,
      right: 190,
      bottom: 58,
      width: 70,
      height: 28,
      toJSON: () => ({}),
    });

    alpha.dispatchEvent(new MouseEvent("contextmenu", { clientX: 0, clientY: 0, bubbles: true }));
    await tick();

    const menu = document.querySelector(".rs-menu") as HTMLElement;
    expect(menu, "keyboard context menu opened").not.toBeNull();
    expect(menu.style.left).toBe("120px");
    expect(menu.style.top).toBe("58px");
  });

  it("the pin menu unpins an already-pinned repo", async () => {
    const onpinrepo = vi.fn();
    render(RepoSwitcher, {
      chips: [chip({ repoPath: "/repo/alpha" }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set<string>(),
      pinnedRepo: "/repo/alpha",
      onrepofilter: () => {},
      onpinrepo,
    });
    const alpha = document.querySelector(".rs-chip") as HTMLElement;
    alpha.dispatchEvent(
      new MouseEvent("contextmenu", { button: 2, clientX: 40, clientY: 40, bubbles: true }),
    );
    await tick();

    await expect.element(page.getByRole("menuitem", { name: m.repo_chip_unpin() })).toBeVisible();
    (document.querySelector(".rs-menu-item") as HTMLElement).click();
    await tick();

    expect(onpinrepo).toHaveBeenCalledWith(null);
  });

  it("scrolls the chip rail back to the left after pinning a repo", async () => {
    const onpinrepo = vi.fn();
    render(RepoSwitcher, {
      chips: [
        chip({ repoPath: "/repo/alpha" }),
        chip({ repoPath: "/repo/beta" }),
        chip({ repoPath: "/repo/gamma" }),
      ],
      repoFilter: new Set<string>(),
      onrepofilter: () => {},
      onpinrepo,
    });
    const scroller = document.querySelector(".rs-scroller") as HTMLElement & {
      scrollLeft: number;
    };
    Object.defineProperty(scroller, "scrollLeft", {
      value: 120,
      writable: true,
      configurable: true,
    });
    const beta = page.getByRole("button", { name: m.repo_filter_apply_aria({ repo: "beta" }) });

    beta
      .element()
      .dispatchEvent(
        new MouseEvent("contextmenu", { button: 2, clientX: 40, clientY: 40, bubbles: true }),
      );
    await tick();
    (document.querySelector(".rs-menu-item") as HTMLElement).click();
    await tick();
    await tick();

    expect(onpinrepo).toHaveBeenCalledWith("/repo/beta");
    expect(scroller.scrollLeft).toBe(0);
  });

  it("the repo chip menu adds a repo to the filter (additive toggle)", async () => {
    const onrepofilter = vi.fn();
    render(RepoSwitcher, {
      chips: [chip({ repoPath: "/repo/alpha" }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set<string>(),
      onrepofilter,
    });
    const alpha = document.querySelector(".rs-chip") as HTMLElement;
    alpha.dispatchEvent(
      new MouseEvent("contextmenu", { button: 2, clientX: 40, clientY: 40, bubbles: true }),
    );
    await tick();

    await expect
      .element(page.getByRole("menuitem", { name: m.repo_chip_add_filter() }))
      .toBeVisible();
    (
      page.getByRole("menuitem", { name: m.repo_chip_add_filter() }).element() as HTMLElement
    ).click();
    await tick();

    // Same path as Shift+click: additive toggle.
    expect(onrepofilter).toHaveBeenCalledWith("/repo/alpha", true);
    expect(document.querySelector(".rs-menu"), "menu closes after filtering").toBeNull();
  });

  it("the repo chip menu starts the repo's own assistant, or opens the one that runs", async () => {
    const onrepoassistant = vi.fn();
    const props = {
      chips: [chip({ repoPath: "/repo/alpha" }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set<string>(),
      onrepofilter: vi.fn(),
      onrepoassistant,
    };
    const view = await render(RepoSwitcher, props);
    const openMenu = async () => {
      (document.querySelector(".rs-chip") as HTMLElement).dispatchEvent(
        new MouseEvent("contextmenu", { button: 2, clientX: 40, clientY: 40, bubbles: true }),
      );
      await tick();
    };
    await openMenu();
    const start = page.getByRole("menuitem", { name: m.repo_chip_assistant_start() });
    await expect.element(start).toBeVisible();
    (start.element() as HTMLElement).click();
    await tick();
    expect(onrepoassistant).toHaveBeenCalledWith("/repo/alpha");
    expect(document.querySelector(".rs-menu"), "menu closes after starting").toBeNull();

    await view.rerender({ ...props, assistantRepos: new Set(["/repo/alpha"]) });
    await openMenu();
    await expect
      .element(page.getByRole("menuitem", { name: m.repo_chip_assistant_open() }))
      .toBeVisible();
  });

  it("offers no assistant item without a handler (the demo)", async () => {
    render(RepoSwitcher, {
      chips: [chip({ repoPath: "/repo/alpha" }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set<string>(),
      onrepofilter: vi.fn(),
    });
    (document.querySelector(".rs-chip") as HTMLElement).dispatchEvent(
      new MouseEvent("contextmenu", { button: 2, clientX: 40, clientY: 40, bubbles: true }),
    );
    await tick();
    await expect
      .element(page.getByRole("menuitem", { name: m.repo_chip_add_filter() }))
      .toBeVisible();
    expect(page.getByRole("menuitem", { name: m.repo_chip_assistant_start() }).query()).toBeNull();
  });

  it("a project only other machines have reads by name and offers only pin and filter (#2762)", async () => {
    const onrepofilter = vi.fn();
    render(RepoSwitcher, {
      chips: [chip({ repoPath: "project:kai/murmur", count: 2 }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set<string>(),
      onrepofilter,
      onrepoassistant: vi.fn(),
    });
    const murmur = page.getByRole("button", { name: m.repo_filter_apply_aria({ repo: "murmur" }) });
    await expect.element(murmur).toBeVisible();
    expect((murmur.element() as HTMLElement).querySelector(".rs-count")?.textContent).toBe("2");
    (murmur.element() as HTMLElement).dispatchEvent(
      new MouseEvent("contextmenu", { button: 2, clientX: 40, clientY: 40, bubbles: true }),
    );
    await tick();
    await expect.element(page.getByRole("menu")).toBeVisible();
    const items = [...document.querySelectorAll(".rs-menu-item")].map((el) => el.textContent);
    expect(items).toEqual([
      expect.stringContaining(m.repo_chip_pin()),
      expect.stringContaining(m.repo_chip_add_filter()),
    ]);
    expect(getRepoWebFn, "no checkout here to look its forge page up by").not.toHaveBeenCalled();
    await page.getByRole("menuitem", { name: m.repo_chip_add_filter() }).click();
    expect(onrepofilter).toHaveBeenCalledWith("project:kai/murmur", true);
  });

  // A checkout of that project made here after the page loaded: opening the menu re-reads this
  // machine's repos (resolveProjectChip) and the menu becomes that checkout's own.
  async function openProjectMenuThatResolves(resolved: string | null) {
    let release!: (key: string | null) => void;
    const resolveProjectChip = vi.fn(() => new Promise<string | null>((r) => (release = r)));
    const oncleanterminal = vi.fn();
    const props = {
      chips: [chip({ repoPath: "project:kai/murmur", count: 2 }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set<string>(),
      onrepofilter: vi.fn(),
      onrepoassistant: vi.fn(),
      oncleanterminal,
      resolveProjectChip,
    };
    const view = await render(RepoSwitcher, props);
    (
      document.querySelector('.rs-chip[data-repo="project:kai/murmur"]') as HTMLElement
    ).dispatchEvent(
      new MouseEvent("contextmenu", { button: 2, clientX: 40, clientY: 40, bubbles: true }),
    );
    await tick();
    await expect.element(page.getByRole("menu")).toBeVisible();
    expect(resolveProjectChip).toHaveBeenCalledWith("project:kai/murmur");
    if (resolved) {
      // The page's reload re-keys the rail before the resolver answers.
      await view.rerender({
        ...props,
        chips: [chip({ repoPath: "/repo/beta" }), chip({ repoPath: resolved, count: 2 })],
      });
    }
    release(resolved);
    await vi.waitFor(() => {
      if (resolved) expect(document.querySelectorAll(".rs-menu-item").length).toBeGreaterThan(2);
    });
    await tick();
    const items = () => [...document.querySelectorAll(".rs-menu-item")].map((el) => el.textContent);
    const murmurChip = () =>
      document.querySelector('.rs-chip[data-repo="/repo/murmur"]') as HTMLElement | null;
    return { items, murmurChip, oncleanterminal };
  }

  it("a project chip's menu grows into the menu of a checkout found here, focus returning to its chip", async () => {
    getRepoWebFn.mockResolvedValue({
      slug: "kai/murmur",
      webUrl: "https://github.com/kai/murmur",
      kind: "github",
    });
    const { items, murmurChip } = await openProjectMenuThatResolves("/repo/murmur");
    await vi.waitFor(() =>
      expect(
        page.getByRole("menuitem", { name: m.repo_chip_open_github() }).query(),
      ).not.toBeNull(),
    );
    expect(items()).toEqual([
      expect.stringContaining(m.repo_chip_pin()),
      expect.stringContaining(m.repo_chip_assistant_start()),
      expect.stringContaining(m.reposettings_menu_open()),
      expect.stringContaining(m.repo_chip_clean_terminal()),
      expect.stringContaining(m.repo_chip_open_github()),
      expect.stringContaining(m.repo_chip_add_filter()),
    ]);
    const link = page
      .getByRole("menuitem", { name: m.repo_chip_open_github() })
      .element() as HTMLAnchorElement;
    expect(link.href).toBe("https://github.com/kai/murmur");
    expect(getRepoWebFn).toHaveBeenCalledWith("/repo/murmur");
    expect(getRepoWebFn, "never asks about the project key").not.toHaveBeenCalledWith(
      "project:kai/murmur",
    );

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await tick();
    await Promise.resolve();
    expect(document.querySelector(".rs-menu")).toBeNull();
    expect(murmurChip()?.isConnected).toBe(true);
    expect(document.activeElement, "focus returns to the replacement chip").toBe(murmurChip());
  });

  it("the grown menu's settings open for the checkout and hand focus back to its chip", async () => {
    const { murmurChip } = await openProjectMenuThatResolves("/repo/murmur");
    await page.getByRole("menuitem", { name: m.reposettings_menu_open() }).click();
    expect(repoSettingsWindow.target).toMatchObject({ repoPath: "/repo/murmur" });
    expect(repoSettingsWindow.target?.opener).toBe(murmurChip());
    expect(murmurChip()?.isConnected).toBe(true);
    repoSettingsWindow.close();
    await Promise.resolve();
    expect(document.activeElement).toBe(murmurChip());
  });

  it("the grown menu's clean terminal opens in the checkout", async () => {
    const { oncleanterminal } = await openProjectMenuThatResolves("/repo/murmur");
    await page.getByRole("menuitem", { name: m.repo_chip_clean_terminal() }).click();
    expect(oncleanterminal).toHaveBeenCalledWith("/repo/murmur");
  });

  it("a lightweight checkout found here gets its local menu, without a GitHub link", async () => {
    getRepoWebFn.mockResolvedValue({ slug: null, webUrl: null, kind: "local" });
    const { items } = await openProjectMenuThatResolves("/repo/murmur");
    await vi.waitFor(() => expect(getRepoWebFn).toHaveBeenCalledWith("/repo/murmur"));
    await tick();
    expect(items()).toEqual([
      expect.stringContaining(m.repo_chip_pin()),
      expect.stringContaining(m.repo_chip_assistant_start()),
      expect.stringContaining(m.reposettings_menu_open()),
      expect.stringContaining(m.repo_chip_clean_terminal()),
      expect.stringContaining(m.repo_chip_add_filter()),
    ]);
  });

  it("a project with no checkout here keeps pin and filter after the re-read", async () => {
    const { items } = await openProjectMenuThatResolves(null);
    await tick();
    expect(items()).toEqual([
      expect.stringContaining(m.repo_chip_pin()),
      expect.stringContaining(m.repo_chip_add_filter()),
    ]);
    expect(getRepoWebFn).not.toHaveBeenCalled();
  });

  it("opens the repo settings window for the chip's repo (#3443)", async () => {
    render(RepoSwitcher, {
      chips: [
        chip({
          repoPath: "/repo/alpha",
          drain: drain({ repoPath: "/repo/alpha", enabled: true, max: 7 }),
        }),
        chip({ repoPath: "/repo/beta" }),
      ],
      repoFilter: new Set<string>(),
      onrepofilter: () => {},
    });
    const alpha = document.querySelector(".rs-chip") as HTMLElement;
    alpha.dispatchEvent(
      new MouseEvent("contextmenu", { button: 2, clientX: 40, clientY: 40, bubbles: true }),
    );
    await tick();

    const action = page.getByRole("menuitem", { name: m.reposettings_menu_open() });
    await expect.element(action).toBeVisible();
    await action.click();

    expect(repoSettingsWindow.target).toMatchObject({
      repoPath: "/repo/alpha",
      section: undefined,
    });
    expect(repoSettingsWindow.target?.opener).toBe(alpha);
    expect(document.querySelector(".rs-menu"), "menu closes before settings opens").toBeNull();
    expect(document.querySelector(".auto-pop"), "no popover any more").toBeNull();
  });

  it("the filter menu item reads 'Remove from filter' when the repo is already filtered", async () => {
    render(RepoSwitcher, {
      chips: [chip({ repoPath: "/repo/alpha" }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set<string>(["/repo/alpha"]),
      onrepofilter: () => {},
    });
    const alpha = document.querySelector(".rs-chip") as HTMLElement;
    alpha.dispatchEvent(
      new MouseEvent("contextmenu", { button: 2, clientX: 40, clientY: 40, bubbles: true }),
    );
    await tick();

    await expect
      .element(page.getByRole("menuitem", { name: m.repo_chip_remove_filter() }))
      .toBeVisible();
    expect(
      page.getByRole("menuitem", { name: m.repo_chip_remove_filter() }).element().textContent,
    ).toContain(m.repo_chip_remove_filter());
  });

  it("shows a GitHub repo webpage link when the lazy repo lookup resolves to GitHub", async () => {
    getRepoWebFn.mockResolvedValueOnce({
      slug: "owner/alpha",
      webUrl: "https://github.com/owner/alpha",
      kind: "github",
    });
    render(RepoSwitcher, {
      chips: [chip({ repoPath: "/repo/alpha" }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set<string>(),
      onrepofilter: () => {},
    });
    const alpha = document.querySelector(".rs-chip") as HTMLElement;
    alpha.dispatchEvent(
      new MouseEvent("contextmenu", { button: 2, clientX: 40, clientY: 40, bubbles: true }),
    );

    await vi.waitFor(() => {
      const link = page.getByRole("menuitem", { name: m.repo_chip_open_github() }).element();
      expect(link).toBeTruthy();
    });

    const link = page
      .getByRole("menuitem", { name: m.repo_chip_open_github() })
      .element() as HTMLAnchorElement;
    expect(getRepoWebFn).toHaveBeenCalledWith("/repo/alpha");
    expect(link.href).toBe("https://github.com/owner/alpha");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener");

    const allowed = link.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }),
    );
    expect(allowed).toBe(true);
    await tick();
    expect(document.querySelector(".rs-menu"), "menu closes after opening GitHub").toBeNull();
  });

  it("omits the repo webpage link for non-GitHub or missing-url forge metadata", async () => {
    for (const result of [
      { slug: "owner/alpha", webUrl: "https://gitea.example/owner/alpha", kind: "gitea" as const },
      { slug: null, webUrl: null, kind: "local" as const },
      { slug: "owner/alpha", webUrl: null, kind: "github" as const },
    ]) {
      getRepoWebFn.mockResolvedValueOnce(result);
      const { unmount } = await render(RepoSwitcher, {
        chips: [chip({ repoPath: "/repo/alpha" }), chip({ repoPath: "/repo/beta" })],
        repoFilter: new Set<string>(),
        onrepofilter: () => {},
      });
      const alpha = document.querySelector(".rs-chip") as HTMLElement;
      alpha.dispatchEvent(
        new MouseEvent("contextmenu", { button: 2, clientX: 40, clientY: 40, bubbles: true }),
      );
      await tick();
      await tick();

      expect(page.getByRole("menuitem", { name: m.repo_chip_open_github() }).query()).toBeNull();
      unmount();
      document.body.innerHTML = "";
    }
  });

  it("arrow / home / end keys rove focus between all menu items", async () => {
    getRepoWebFn.mockResolvedValueOnce({
      slug: "owner/alpha",
      webUrl: "https://github.com/owner/alpha",
      kind: "github",
    });
    render(RepoSwitcher, {
      chips: [chip({ repoPath: "/repo/alpha" }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set<string>(),
      onrepofilter: () => {},
    });
    const alpha = document.querySelector(".rs-chip") as HTMLElement;
    alpha.dispatchEvent(
      new MouseEvent("contextmenu", { button: 2, clientX: 40, clientY: 40, bubbles: true }),
    );
    await vi.waitFor(() =>
      expect(
        page.getByRole("menuitem", { name: m.repo_chip_open_github() }).query(),
      ).not.toBeNull(),
    );

    const items = [...document.querySelectorAll<HTMLElement>(".rs-menu-item")];
    expect(items.length).toBe(5);
    // The open effect focuses the first item.
    expect(document.activeElement).toBe(items[0]);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.activeElement).toBe(items[1]);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.activeElement).toBe(items[2]);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    expect(document.activeElement).toBe(items[4]);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    expect(document.activeElement).toBe(items[0]);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    expect(document.activeElement).toBe(items[4]);

    // Escape still closes.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await tick();
    expect(document.querySelector(".rs-menu"), "menu closed by Escape").toBeNull();
  });

  it("holding a chip opens the pin menu and suppresses the filter click", async () => {
    vi.useFakeTimers();
    const onrepofilter = vi.fn();
    render(RepoSwitcher, {
      chips: [chip({ repoPath: "/repo/alpha" }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set<string>(),
      onrepofilter,
    });
    const alpha = document.querySelector(".rs-chip") as HTMLElement;

    alpha.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 1,
        pointerType: "mouse",
        button: 0,
        clientX: 40,
        clientY: 40,
        bubbles: true,
      }),
    );
    vi.advanceTimersByTime(500);
    await tick();
    alpha.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, bubbles: true }));
    alpha.click();
    await tick();

    expect(document.querySelector(".rs-menu"), "hold opened menu").not.toBeNull();
    expect(onrepofilter).not.toHaveBeenCalled();
  });

  it("does not suppress the next chip click after dismissing a held-open pin menu", async () => {
    vi.useFakeTimers();
    const onrepofilter = vi.fn();
    render(RepoSwitcher, {
      chips: [chip({ repoPath: "/repo/alpha" }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set<string>(),
      onrepofilter,
    });
    const alpha = page.getByRole("button", { name: m.repo_filter_apply_aria({ repo: "alpha" }) });
    const beta = page.getByRole("button", { name: m.repo_filter_apply_aria({ repo: "beta" }) });

    alpha.element().dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 1,
        pointerType: "mouse",
        button: 0,
        clientX: 40,
        clientY: 40,
        bubbles: true,
      }),
    );
    vi.advanceTimersByTime(500);
    await tick();
    alpha.element().dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await tick();
    await beta.click();

    expect(document.querySelector(".rs-menu"), "menu closed by Escape").toBeNull();
    expect(onrepofilter).toHaveBeenCalledWith("/repo/beta", false);
  });

  it("a paused repo shows the ● marker AND announces via the live region", async () => {
    const pausedChip = chip({
      repoPath: "/repo/alpha",
      drain: drain({ repoPath: "/repo/alpha", paused: true, reason: "blocked", detail: "TASK-07" }),
    });
    const { container } = await render(RepoSwitcher, {
      chips: [pausedChip, chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set<string>(),
      onrepofilter: () => {},
    });
    // the marker glyph
    expect(container.querySelector(".rs-paused-dot"), "paused ● marker").not.toBeNull();
    // the live region carries the announcement text
    const live = container.querySelector<HTMLElement>(".rs-live");
    expect(live, "live region present").not.toBeNull();
    expect(live!.textContent).toContain("alpha");
    expect(live!.textContent).toContain("TASK-07");
  });

  it("a chip carries a plain repo aria-label", async () => {
    await render(RepoSwitcher, {
      chips: [chip({ repoPath: "/repo/alpha" }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set<string>(),
      onrepofilter: () => {},
    });
    await expect
      .element(page.getByRole("button", { name: m.repo_filter_apply_aria({ repo: "alpha" }) }))
      .toBeVisible();
  });

  it("the active filter chip carries no underline text-decoration", async () => {
    const { container } = await render(RepoSwitcher, {
      chips: [chip({ repoPath: "/repo/alpha" }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set(["/repo/alpha"]),
      onrepofilter: () => {},
    });
    const activeChip = container.querySelector<HTMLElement>(".rs-chip.active");
    expect(activeChip, "active chip present").not.toBeNull();
    const deco = getComputedStyle(activeChip!).textDecorationLine;
    expect(deco, "no underline on the active chip").toBe("none");
  });

  it("active-repo detail line appears only when the filtered repo has telemetry", async () => {
    const withTele = chip({
      repoPath: "/repo/alpha",
      drain: drain({ repoPath: "/repo/alpha", inFlight: 1, max: 4 }),
    });
    const bare = chip({ repoPath: "/repo/beta" });

    // filter on the bare repo: no detail line
    const bareRender = await render(RepoSwitcher, {
      chips: [withTele, bare],
      repoFilter: new Set(["/repo/beta"]),
      onrepofilter: () => {},
    });
    expect(
      bareRender.container.querySelector(".rs-tele"),
      "no detail line for bare repo",
    ).toBeNull();
    bareRender.unmount();

    // filter on the telemetry repo: detail line shows its inflight count
    const teleRender = await render(RepoSwitcher, {
      chips: [withTele, bare],
      repoFilter: new Set(["/repo/alpha"]),
      onrepofilter: () => {},
    });
    expect(
      teleRender.container.querySelector(".rs-tele"),
      "detail line for telemetry repo",
    ).not.toBeNull();
    await expect.element(page.getByText(m.drain_inflight({ count: 1, max: 4 }))).toBeVisible();
  });

  it("lone-repo (1 chip + telemetry) renders the telemetry line WITHOUT filter chips", async () => {
    const { container } = await render(RepoSwitcher, {
      chips: [
        chip({
          repoPath: "/repo/solo",
          drain: drain({ repoPath: "/repo/solo", inFlight: 2, max: 4 }),
        }),
      ],
      repoFilter: new Set<string>(),
      onrepofilter: () => {},
    });
    // telemetry shows, but there is no filter rail
    expect(container.querySelector(".rs-tele"), "telemetry line").not.toBeNull();
    expect(container.querySelector(".rs-scroller"), "no filter rail").toBeNull();
  });

  it("<2 chips and no telemetry renders no chips (only the empty live region)", async () => {
    const { container } = await render(RepoSwitcher, {
      chips: [chip({ repoPath: "/repo/solo" })],
      repoFilter: new Set<string>(),
      onrepofilter: () => {},
    });
    expect(container.querySelector(".rs-scroller"), "no filter rail").toBeNull();
    expect(container.querySelector(".rs-tele"), "no telemetry line").toBeNull();
    const live = container.querySelector<HTMLElement>(".rs-live");
    expect(live, "live region still present").not.toBeNull();
    expect(live!.textContent?.trim()).toBe("");
  });

  it("clicking the queued button expands the inline queue (fetches via getDrainQueue)", async () => {
    getDrainQueueFn.mockResolvedValueOnce([
      { number: 42, title: "queued issue", url: "https://example.test/42" },
    ]);
    render(RepoSwitcher, {
      chips: [
        chip({
          repoPath: "/repo/alpha",
          drain: drain({ repoPath: "/repo/alpha", inFlight: 1, max: 4, queued: 1 }),
        }),
        chip({ repoPath: "/repo/beta" }),
      ],
      repoFilter: new Set(["/repo/alpha"]),
      onrepofilter: () => {},
    });
    await page
      .getByRole("button", { name: m.drain_queue_open_aria({ count: 1, repo: "alpha" }) })
      .click();
    expect(getDrainQueueFn).toHaveBeenCalledWith("/repo/alpha");
    await expect.element(page.getByText("queued issue")).toBeVisible();
  });
});

describe("RepoSwitcher — no-PR-CI mark (#3305)", () => {
  it("marks a held repo's chip and its settings menu item, which opens at Merge", async () => {
    render(RepoSwitcher, {
      chips: [chip({ repoPath: "/repo/alpha" }), chip({ repoPath: "/repo/beta" })],
      repoFilter: new Set<string>(),
      onrepofilter: () => {},
      noPrCiRepos: new Set(["/repo/alpha"]),
    });
    const [alpha, beta] = [...document.querySelectorAll<HTMLElement>(".rs-chip")];
    expect(alpha.querySelector(".rs-hold-mark")).not.toBeNull();
    expect(alpha.getAttribute("aria-label")).toContain(m.repo_chip_no_pr_ci());
    expect(beta.querySelector(".rs-hold-mark")).toBeNull();

    alpha.dispatchEvent(
      new MouseEvent("contextmenu", { button: 2, clientX: 40, clientY: 40, bubbles: true }),
    );
    await tick();
    const item = page.getByRole("menuitem", { name: m.reposettings_menu_open() });
    await expect.element(item).toBeVisible();
    expect(item.element().querySelector(".rms-hint")?.textContent).toContain(
      m.repo_chip_no_pr_ci(),
    );
    await item.click();
    expect(repoSettingsWindow.target).toMatchObject({ repoPath: "/repo/alpha", section: "merge" });
  });
});

it.each([true, false])(
  "opens notices for the exact checkout from either telemetry layout (alone: %s)",
  async (alone) => {
    const path = "/b/app";
    const active = chip({
      repoPath: path,
      drain: drain({ repoPath: path, paused: true, reason: "config_refresh_failed" }),
    });
    const onnotice = vi.fn();
    render(RepoSwitcher, {
      chips: alone ? [active] : [chip({ repoPath: "/a/app" }), active],
      repoFilter: new Set(alone ? [] : [path]),
      onrepofilter: vi.fn(),
      onnotice,
    });
    await page.getByRole("button", { name: m.drain_paused_generic(), exact: true }).click();
    expect(onnotice).toHaveBeenCalledWith(active.drain);
  },
);
