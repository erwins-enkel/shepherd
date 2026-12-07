import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../app.css";
import { m } from "#lib/paraglide/messages.js";
import SessionMenu from "./SessionMenu.svelte";
import { ARM_MS } from "./context-menu/model";
import type { SessionMenuActions, SessionMenuInput } from "./context-menu/session-menu";

// The session menu's interactions, moved here from CardMenu's tests with the menu onto the shared
// scaffold (epic #3888): every item fires the handler it names, the two-click ones only on the
// second click within ARM_MS, and "Repo settings …" carries the repo's short status (#3445).

let opener: HTMLButtonElement;
beforeEach(() => {
  opener = document.createElement("button");
  opener.textContent = "opener";
  document.body.appendChild(opener);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  opener.remove();
  document.body.innerHTML = "";
});

function input(
  actions: SessionMenuActions,
  over: Partial<Omit<SessionMenuInput, "actions">> = {},
): Omit<SessionMenuInput, "repoStatus"> {
  return {
    desig: "TASK-0412",
    title: "Fix the poller",
    state: { label: "resting · 3h 27m", tone: "idle" },
    issueNumber: 3829,
    prNumber: 4120,
    repoName: "murmur",
    actions,
    ...over,
  };
}

function props(
  actions: SessionMenuActions,
  over: Partial<Omit<SessionMenuInput, "actions">> = {},
  extra: Record<string, unknown> = {},
) {
  return { x: 10, y: 10, opener, input: input(actions, over), onclose: vi.fn(), ...extra };
}

const item = (name: string, exact = false) => page.getByRole("menuitem", { name, exact });

describe("SessionMenu one-click items", () => {
  const cases: [keyof SessionMenuActions, () => string][] = [
    ["ask", () => m.operator_assistant_ask()],
    ["merge", () => m.prbadge_merge()],
    ["stop", () => m.cardmenu_stop()],
    ["resume", () => m.cardmenu_resume()],
    ["amend", () => m.cardmenu_amend()],
    ["rename", () => m.cardmenu_rename()],
    ["shelve", () => m.cardmenu_shelve()],
    ["relaunchElsewhere", () => m.cardmenu_relaunch_elsewhere()],
    ["variant", () => m.cardmenu_start_variant()],
    ["replace", () => m.cardmenu_replace_with()],
    ["cleanTerminal", () => m.cardmenu_clean_terminal()],
    ["repoSettings", () => m.reposettings_menu_open()],
    ["jump", () => m.ctxmenu_jump_to({ number: 3829 })],
    ["openPr", () => m.ctxmenu_open_pr()],
    ["decommission", () => m.cardmenu_decommission()],
  ];

  for (const [key, label] of cases) {
    it(`${key}: absent → no item; present → one click fires it once and closes`, async () => {
      const { rerender } = await render(SessionMenu, props({}));
      expect(item(label()).query()).toBeNull();

      const handler = vi.fn();
      const next = props({ [key]: handler });
      await rerender(next);
      await item(label()).click();
      expect(handler).toHaveBeenCalledOnce();
      expect(next.onclose).toHaveBeenCalledOnce();
    });
  }

  it("Stop agent is a plain row: no armed or danger wash, the Esc note on the right", async () => {
    await render(SessionMenu, props({ stop: vi.fn() }));
    const stop = item(m.cardmenu_stop());
    await expect.element(stop).not.toHaveClass(/\barmed\b/);
    expect(stop.element().closest(".cm-group")!.classList.contains("danger")).toBe(false);
    expect(stop.element().querySelector(".cm-note")!.textContent).toBe(m.ctxmenu_key_esc());
  });

  it("Shelve reads Unshelve on a shelved session", async () => {
    const { rerender } = await render(SessionMenu, props({ shelve: vi.fn() }));
    await expect.element(item(m.cardmenu_shelve())).toBeInTheDocument();
    await rerender(props({ shelve: vi.fn() }, { shelved: true }));
    await expect.element(item(m.cardmenu_unshelve())).toBeInTheDocument();
  });

  it("Mark ready is a checkbox by `ready` and fires in one click", async () => {
    const ready = vi.fn();
    const box = () => page.getByRole("menuitemcheckbox", { name: m.prrow_menu_mark_ready() });
    const { rerender } = await render(SessionMenu, props({}));
    expect(box().query()).toBeNull();

    await rerender(props({ ready }, { ready: false }));
    await expect.element(box()).toHaveAttribute("aria-checked", "false");
    await box().click();
    expect(ready).toHaveBeenCalledOnce();

    await rerender(props({ ready }, { ready: true }));
    await expect.element(box()).toHaveAttribute("aria-checked", "true");
  });

  it("Go to and Open PR need an issue and a PR", async () => {
    await render(
      SessionMenu,
      props({ jump: vi.fn(), openPr: vi.fn() }, { issueNumber: null, prNumber: null }),
    );
    expect(page.getByRole("menuitem").query()).toBeNull();
  });
});

describe("SessionMenu two-click items", () => {
  const cases: [keyof SessionMenuActions, () => string, () => string][] = [
    ["relaunch", () => m.cardmenu_relaunch(), () => m.cardmenu_relaunch_confirm()],
    [
      "relaunchTrusted",
      () => m.cardmenu_relaunch_trusted(),
      () => m.cardmenu_relaunch_trusted_confirm(),
    ],
    ["promoteDb", () => m.cardmenu_promote_db(), () => m.cardmenu_promote_db_confirm()],
    ["bringBack", () => m.donerecap_bringback(), () => m.donerecap_bringback_confirm()],
  ];

  for (const [key, label, question] of cases) {
    describe(key, () => {
      it("absent → no item", async () => {
        await render(SessionMenu, props({}));
        expect(item(label(), true).query()).toBeNull();
      });

      it("the first click arms without firing; the second fires once and closes", async () => {
        const handler = vi.fn();
        const p = props({ [key]: handler });
        await render(SessionMenu, p);

        await item(label(), true).click();
        expect(handler).not.toHaveBeenCalled();
        expect(p.onclose).not.toHaveBeenCalled();
        const armed = item(question());
        await expect.element(armed).toHaveClass(/\barmed\b/);

        await armed.click();
        expect(handler).toHaveBeenCalledOnce();
        expect(p.onclose).toHaveBeenCalledOnce();
      });

      it(`falls back after ${ARM_MS} ms without firing; a later click only arms again`, async () => {
        const handler = vi.fn();
        await render(SessionMenu, props({ [key]: handler }));
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

        await item(label(), true).click();
        await expect.element(item(question())).toHaveClass(/\barmed\b/);
        vi.advanceTimersByTime(ARM_MS);
        const idle = item(label(), true);
        await expect.element(idle).toBeInTheDocument();
        await expect.element(idle).not.toHaveClass(/\barmed\b/);
        expect(handler).not.toHaveBeenCalled();

        await idle.click();
        await expect.element(item(question())).toHaveClass(/\barmed\b/);
        expect(handler).not.toHaveBeenCalled();
      });
    });
  }
});

describe("SessionMenu repo settings (#3445)", () => {
  const repoPath = "/work/sessionmenu-status";
  function mockConfig() {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
      String(url).startsWith("/api/repo-config")
        ? Response.json({
            criticEnabled: true,
            autoAddressEnabled: true,
            autopilotEnabled: true,
            autoDrainEnabled: false,
            autoMergeEnabled: false,
            draftMode: false,
            repoMode: "forge",
            agentProvider: "codex",
            mergeWithoutCi: false,
            noPrCi: true,
          })
        : new Response("{}", { status: 404 }),
    );
  }

  it("notes the repo and carries its short status and hints as lines beneath it", async () => {
    mockConfig();
    await render(SessionMenu, props({ repoSettings: vi.fn() }, {}, { repoPath }));
    const settings = item(m.reposettings_menu_open());
    await expect.element(settings).toBeInTheDocument();
    expect(settings.element().querySelector(".cm-note")!.textContent).toBe("murmur");

    const status = `${m.reposettings_autonomy_review()} · ${m.agent_provider_codex()} · ${m.reposettings_merge_mode_manual()}`;
    await expect
      .poll(() =>
        Array.from(document.querySelectorAll(".cm-line")).map((l) => l.textContent?.trim()),
      )
      .toEqual([status, `⚠ ${m.repo_chip_no_pr_ci()}`]);
    // Not menu items: they describe "Repo settings …" and the keyboard never lands on them.
    const ids = settings.element().getAttribute("aria-describedby")!.split(" ");
    expect(ids.map((id) => document.getElementById(id)!.textContent?.trim())).toEqual([
      status,
      `⚠ ${m.repo_chip_no_pr_ci()}`,
    ]);
    expect(page.getByRole("menuitem").elements()).toHaveLength(1);
  });

  it("reads no status without the Repo settings item", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await render(SessionMenu, props({ rename: vi.fn() }, {}, { repoPath }));
    await expect.element(item(m.cardmenu_rename())).toBeInTheDocument();
    expect(document.querySelector(".cm-line")).toBeNull();
    expect(fetchSpy.mock.calls.some(([u]) => String(u).startsWith("/api/repo-config"))).toBe(false);
  });
});
