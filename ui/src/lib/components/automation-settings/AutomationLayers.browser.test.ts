import { afterEach, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import "../../../app.css";
import { page } from "vitest/browser";
import AutomationPanel from "./AutomationPanel.svelte";
import { repos } from "#lib/repos.svelte.js";
import { repoConfig } from "#lib/reviews.svelte.js";
import { m } from "#lib/paraglide/messages.js";
import type { RepoSettingsSection } from "../repo-settings/sections.js";
let puts: Record<string, unknown>[];
/** The default branch refuses the rule commit: the server opens a PR instead. */
let prFallback = false;
function setup(commit: string | null = "abc123", offline = false, metadataFailed = false) {
  repoConfig.loaded = {};
  repos.loaded = false;
  puts = [];
  const remote = "22222222-2222-4222-8222-222222222222";
  let config = {
    repoMode: "forge",
    criticAllPrs: false,
    criticSmellLensEnabled: false,
    autoAddressEnabled: false,
    autopilotEnabled: false,
    planGateEnabled: false,
    buildQueueEnabled: false,
    manualStepsIssueEnabled: false,
    preWarmEpicLandingCi: false,
    epicStacksEnabled: false,
    autoLabel: "shepherd:auto",
    criticEnabled: true,
    autoMergeEnabled: false,
    draftMode: false,
    signoffAuthority: "human",
    defaultModel: "inherit",
    defaultEffort: "inherit",
    reviewFeedbackMode: "autopilot",
    reviewFeedbackBots: ["coderabbitai", "claude"],
    reviewFeedbackResolve: false,
    maxAuto: 1,
    repoConfigBranch: metadataFailed ? undefined : "trunk",
    repoConfigCommit: commit,
    leitrechner: offline ? remote : null,
    autoDrainEnabled: true,
    fieldSources: { criticEnabled: commit ? "repo" : "rechner" },
    leitrechnerStatus: {
      instanceId: offline ? remote : null,
      name: offline ? "Offline Linux" : null,
      role: offline ? "remote" : "unassigned",
      reachable: offline ? false : null,
      allowed: !offline,
      pauseReason: offline ? "leitrechner_unreachable" : null,
    },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url, init) => {
      if (String(url).startsWith("/api/repo-config?")) {
        if (init?.method === "PUT") {
          const patch = JSON.parse(init.body);
          puts.push(patch);
          config = prFallback
            ? {
                ...config,
                pendingRepoConfig: {
                  number: 77,
                  url: "https://github.com/owner/repo/pull/77",
                  changes: patch,
                },
              }
            : { ...config, ...patch, repoConfigCommit: "saved123" };
        }
        return Response.json(config);
      }
      if (String(url) === "/api/instance")
        return Response.json({
          instanceId: "11111111-1111-4111-8111-111111111111",
          name: "Local Linux",
        });
      if (String(url) === "/api/repos")
        return Response.json({
          repos: [
            {
              path: "/layers-test",
              realPath: "/layers-test",
              name: "layers-test",
              remoteSlug: "owner/repo",
            },
          ],
        });
      if (String(url).startsWith("/api/repo-config/project?"))
        return Response.json({
          machines: [
            {
              instanceId: remote,
              name: "Offline Linux",
              membership: "present",
              reachable: !offline,
              config: null,
            },
          ],
        });
      return new Response("{}", { status: 404 });
    }),
  );
  return render(AutomationPanel, { repoPath: "/layers-test" });
}
afterEach(() => {
  vi.unstubAllGlobals();
  prFallback = false;
});
/** Switch to `section` by its rail tab: the panel shows one section at a time. */
async function open(section: RepoSettingsSection) {
  const tab = () => document.querySelector<HTMLElement>(`[role="tab"][id$="-tab-${section}"]`);
  await expect.poll(tab).not.toBeNull();
  tab()!.click();
  await expect.poll(() => tab()?.getAttribute("aria-selected")).toBe("true");
}
it("shows all three levels; stages two rules and confirms one write", async () => {
  setup();
  await expect.element(page.getByText("abc123", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("heading", { name: m.automation_layers_shared(), exact: true }))
    .toBeVisible();
  await open("review");
  const critic = page.getByRole("switch", { name: m.automation_critic_name(), exact: true });
  await critic.click();
  await open("start");
  await page.getByRole("switch", { name: m.automation_buildqueue_name(), exact: true }).click();
  expect(puts).toEqual([]);
  expect(repoConfig.isEnabled("/layers-test")).toBe(true);
  await page.getByRole("button", { name: m.automation_layers_review(), exact: true }).click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await expect.element(page.getByText("trunk", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: m.automation_layers_save(), exact: true }).click();
  await vi.waitFor(() => expect(puts).toEqual([{ criticEnabled: false, buildQueueEnabled: true }]));
  await expect.element(page.getByText("saved123", { exact: true })).toBeVisible();
});
it("first sharing is explicit even without edits; cancelling creates no commit", async () => {
  setup(null);
  await page.getByRole("button", { name: m.automation_layers_share(), exact: true }).click();
  await page.getByRole("button", { name: m.common_cancel(), exact: true }).click();
  expect(puts).toEqual([]);
});

it("machine limits save immediately while rules stay staged", async () => {
  setup();
  await expect.element(page.getByText("abc123", { exact: true })).toBeVisible();
  await open("review");
  await page.getByRole("switch", { name: m.automation_critic_name(), exact: true }).click();
  await open("start");
  const input = page
    .getByRole("spinbutton", { name: m.drain_cap_label(), exact: true })
    .element() as HTMLInputElement;
  input.value = "4";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await vi.waitFor(() => expect(puts).toEqual([{ maxAuto: 4 }]));
  expect(repoConfig.isEnabled("/layers-test")).toBe(true);
  expect(
    document
      .querySelector('[data-field="maxAuto"]')
      ?.closest("[data-settings-layer]")
      ?.getAttribute("data-settings-layer"),
  ).toBe("rechner");
  await open("agent");
  expect(document.querySelectorAll('[data-field="defaultModel"]')).toHaveLength(1);
  expect(
    document
      .querySelector('[data-field="defaultModel"]')
      ?.closest("[data-settings-layer]")
      ?.getAttribute("data-settings-layer"),
  ).toBe("repo");
});

it("review feedback rows (#4184) are shared rules: staged, then confirmed in one write", async () => {
  setup();
  await expect.element(page.getByText("abc123", { exact: true })).toBeVisible();
  await open("review");
  for (const field of ["reviewFeedbackMode", "reviewFeedbackResolve", "reviewFeedbackBots"]) {
    await expect.poll(() => document.querySelectorAll(`[data-field="${field}"]`).length).toBe(1);
    expect(
      document
        .querySelector(`[data-field="${field}"]`)
        ?.closest("[data-settings-layer]")
        ?.getAttribute("data-settings-layer"),
    ).toBe("repo");
  }
  expect(document.querySelectorAll('[data-field="criticEnabled"]')).toHaveLength(1);
  await page
    .getByRole("combobox", { name: m.reposettings_review_feedback_name(), exact: true })
    .selectOptions("always");
  await page
    .getByRole("switch", { name: m.reposettings_review_resolve_name(), exact: true })
    .click();
  expect(puts).toEqual([]);
  await page.getByRole("button", { name: m.automation_layers_review(), exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect
    .element(dialog.getByText(m.reposettings_review_feedback_always(), { exact: true }))
    .toBeVisible();
  await dialog.getByRole("button", { name: m.automation_layers_save(), exact: true }).click();
  await vi.waitFor(() =>
    expect(puts).toEqual([{ reviewFeedbackMode: "always", reviewFeedbackResolve: true }]),
  );
});

it("first sharing commits an unchanged bot list without reporting a concurrent change", async () => {
  setup(null);
  await page.getByRole("button", { name: m.automation_layers_share(), exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByText("coderabbitai, claude").first()).toBeVisible();
  await dialog.getByRole("button", { name: m.automation_layers_save(), exact: true }).click();
  await vi.waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0]).toMatchObject({ reviewFeedbackBots: ["coderabbitai", "claude"] });
});

it("offline ownership pauses visibly and a confirmed takeover joins other rules in one write", async () => {
  setup("abc123", true);
  await expect
    .element(
      page
        .getByRole("region", { name: m.automation_layers_leader(), exact: true })
        .getByRole("status"),
    )
    .toHaveTextContent(m.automation_layers_offline());
  await page
    .getByRole("combobox", { name: m.automation_layers_leader_change(), exact: true })
    .selectOptions("11111111-1111-4111-8111-111111111111");
  await open("review");
  await page.getByRole("switch", { name: m.automation_critic_name(), exact: true }).click();
  expect(puts).toEqual([]);
  await page.getByRole("button", { name: m.automation_layers_review(), exact: true }).click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: m.automation_layers_save(), exact: true }).click();
  await vi.waitFor(() =>
    expect(puts).toEqual([
      { leitrechner: "11111111-1111-4111-8111-111111111111", criticEnabled: false },
    ]),
  );
});

it("keeps German confirmation readable on a narrow light viewport", async () => {
  const { overwriteGetLocale } = await import("#lib/paraglide/runtime.js");
  overwriteGetLocale(() => "de");
  document.documentElement.setAttribute("data-theme", "light");
  await page.viewport(390, 844);
  try {
    setup(null, true);
    await page.getByRole("button", { name: m.automation_layers_share(), exact: true }).click();
    const dialog = page.getByRole("dialog").element() as HTMLDialogElement;
    expect(dialog.getBoundingClientRect().width).toBeLessThanOrEqual(390);
    expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth + 1);
    expect(dialog.scrollTop).toBe(0);
    expect(getComputedStyle(dialog, "::backdrop").backdropFilter).toContain("blur");

    await page.getByRole("button", { name: m.common_cancel(), exact: true }).click();
    expect(puts).toEqual([]);
  } finally {
    overwriteGetLocale(() => "en");
    document.documentElement.removeAttribute("data-theme");
    await page.viewport(1280, 900);
  }
});

it("reopening fetches current rules instead of retaining the indefinitely loaded cache", async () => {
  const mounted = await setup();
  await expect.element(page.getByText("abc123", { exact: true })).toBeVisible();
  await mounted.unmount();
  const updated = {
    ...repoConfig.responses["/layers-test"],
    repoConfigCommit: "elsewhere",
    criticEnabled: false,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url) =>
      String(url).startsWith("/api/repo-config?")
        ? Response.json(updated)
        : new Response("{}", { status: 404 }),
    ),
  );
  render(AutomationPanel, { repoPath: "/layers-test" });
  await expect.element(page.getByText("elsewhere", { exact: true })).toBeVisible();
  await open("review");
  await expect
    .element(page.getByRole("switch", { name: m.automation_critic_name(), exact: true }))
    .toHaveAttribute("aria-checked", "false");
});

it("discarded labels cannot be staged again by focusing and leaving the field", async () => {
  setup();
  const label = page.getByRole("textbox", { name: m.drain_label_label(), exact: true });
  const critic = page.getByRole("switch", { name: m.automation_critic_name(), exact: true });
  await open("start");
  await expect.element(label).toHaveValue("shepherd:auto");
  await label.fill("shepherd:discarded");
  await open("review");
  await critic.click();
  await page.getByRole("button", { name: m.automation_layers_discard(), exact: true }).click();
  await open("start");
  await expect.element(label).toHaveValue("shepherd:auto");
  await label.click();
  await open("review");
  await critic.click();
  await page.getByRole("button", { name: m.automation_layers_review(), exact: true }).click();
  await page.getByRole("button", { name: m.automation_layers_save(), exact: true }).click();
  await vi.waitFor(() => expect(puts).toEqual([{ criticEnabled: false }]));
});

it("refreshes the label when confirmation detects concurrent rule changes", async () => {
  setup();
  await expect.element(page.getByText("abc123", { exact: true })).toBeVisible();
  await open("review");
  await page.getByRole("switch", { name: m.automation_critic_name(), exact: true }).click();
  await open("start");
  await page.getByRole("button", { name: m.automation_layers_review(), exact: true }).click();
  const originalFetch = globalThis.fetch;
  const refreshed = {
    ...repoConfig.responses["/layers-test"],
    criticEnabled: false,
    autoLabel: "shepherd:external",
    repoConfigCommit: "external123",
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input, init) => {
      if (String(input).startsWith("/api/repo-config?") && init?.method !== "PUT")
        return Response.json(refreshed);
      return originalFetch(input, init);
    }),
  );
  await page.getByRole("button", { name: m.automation_layers_save(), exact: true }).click();
  await expect.element(page.getByRole("alert")).toHaveTextContent(m.automation_layers_changed());
  await expect
    .element(page.getByRole("textbox", { name: m.drain_label_label(), exact: true }))
    .toHaveValue("shepherd:external");
  expect(puts).toEqual([]);
});

it("unknown rule target shows retry and locks rules without claiming they are local", async () => {
  setup(null, false, true);
  await expect.element(page.getByRole("alert")).toHaveTextContent(m.automation_layers_load_error());
  await expect
    .element(
      page
        .getByRole("region", { name: m.automation_layers_shared(), exact: true })
        .getByRole("button", { name: m.automation_layers_retry() }),
    )
    .toBeVisible();
  await open("review");
  await expect
    .element(page.getByRole("switch", { name: m.automation_critic_name(), exact: true }))
    .toBeDisabled();
  await expect
    .element(page.getByText(m.automation_layers_not_shared(), { exact: true }).first())
    .not.toBeInTheDocument();
  expect(puts).toEqual([]);
});

const bar = () => page.getByRole("region", { name: m.automation_layers_bar_label(), exact: true });

it("Full Auto stays a visible draft until reviewed and saved (#4274)", async () => {
  setup();
  await expect.element(page.getByText("abc123", { exact: true })).toBeVisible();
  await open("autonomy");
  await expect.element(bar()).not.toBeInTheDocument();
  const full = page.getByRole("radio", { name: m.reposettings_autonomy_full(), exact: true });
  await full.click();
  await expect.element(full).toBeChecked();
  expect(puts).toEqual([]);
  await expect
    .element(bar().getByText(m.automation_layers_pending_count({ count: 3 })))
    .toBeVisible();
  const row = page.getByText(m.automation_layers_draft(), { exact: true });
  await expect.element(row).toBeVisible();
  await expect
    .element(
      page.getByText(
        m.automation_layers_saved_value({
          field: m.automation_autopilot_name(),
          value: m.reposettings_pending_off(),
        }),
        { exact: true },
      ),
    )
    .toBeVisible();
  await bar().getByRole("button", { name: m.automation_layers_review(), exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect
    .element(dialog.getByText(m.automation_layers_commit_note({ branch: "trunk" })))
    .toBeVisible();
  await dialog.getByRole("button", { name: m.automation_layers_save(), exact: true }).click();
  await vi.waitFor(() =>
    expect(puts).toEqual([
      { autoAddressEnabled: true, autopilotEnabled: true, autoMergeEnabled: true },
    ]),
  );
  await expect
    .element(bar().getByRole("status"))
    .toHaveTextContent(m.automation_layers_saved({ commit: "saved123" }));
  await expect.element(row).not.toBeInTheDocument();
  await expect.element(full).toBeChecked();
  await bar().getByRole("button", { name: m.automation_layers_dismiss(), exact: true }).click();
  await expect.element(bar()).not.toBeInTheDocument();
});

/** The primary action is on screen and on top at its center — not scrolled or covered away. */
function reachable(button: HTMLElement) {
  const r = button.getBoundingClientRect();
  expect(r.height).toBeGreaterThan(0);
  expect(r.top).toBeGreaterThanOrEqual(0);
  expect(r.bottom).toBeLessThanOrEqual(window.innerHeight);
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  expect(hit && button.contains(hit)).toBe(true);
}

for (const [width, height] of [
  [1280, 900],
  [390, 844],
] as const) {
  it(`save action stays reachable while scrolling and switching sections at ${width}px (#4274)`, async () => {
    await page.viewport(width, height);
    try {
      // The Backlog gives the tab a bounded height; the panel scrolls inside it.
      const { container } = await setup();
      container.style.height = `${height}px`;
      container.style.display = "flex";
      await expect.element(page.getByText("abc123", { exact: true })).toBeVisible();
      await open("review");
      await page.getByRole("switch", { name: m.automation_critic_name(), exact: true }).click();
      const review = () =>
        bar()
          .getByRole("button", { name: m.automation_layers_review(), exact: true })
          .element() as HTMLElement;
      await expect.element(bar()).toBeVisible();
      const scroller = [".pane", ".scroll"]
        .map((sel) => document.querySelector<HTMLElement>(sel))
        .find((el) => el && el.scrollHeight > el.clientHeight + 1);
      expect(scroller).toBeTruthy();
      for (const top of [0, scroller!.scrollHeight]) {
        scroller!.scrollTop = top;
        await new Promise((r) => requestAnimationFrame(r));
        reachable(review());
      }
      for (const section of ["display", "agent"] as const) {
        await open(section);
        await expect.element(bar()).toBeVisible();
        reachable(review());
      }
      await bar().getByRole("button", { name: m.automation_layers_discard(), exact: true }).click();
      await expect.element(bar()).not.toBeInTheDocument();
      expect(puts).toEqual([]);
    } finally {
      await page.viewport(1280, 900);
    }
  });
}

it("a first share the default branch refuses reports its PR, not an unshared repo (#4274)", async () => {
  setup(null);
  prFallback = true;
  await bar().getByRole("button", { name: m.automation_layers_share(), exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: m.automation_layers_save(), exact: true })
    .click();
  await vi.waitFor(() => expect(puts).toHaveLength(1));
  await expect
    .element(bar().getByRole("status"))
    .toHaveTextContent(
      `${m.automation_layers_saved_pr({ number: 77 })} ${m.reposettings_pending_link({ number: 77 })}`,
    );
  await expect
    .element(bar().getByRole("button", { name: m.automation_layers_share(), exact: true }))
    .not.toBeInTheDocument();
  await bar().getByRole("button", { name: m.automation_layers_dismiss(), exact: true }).click();
  await expect.element(bar()).not.toBeInTheDocument();
});

it("stages the effective level against an open proposal", async () => {
  prFallback = true;
  setup();
  await expect.element(page.getByText("abc123", { exact: true })).toBeVisible();
  await open("autonomy");
  const full = page.getByRole("radio", { name: m.reposettings_autonomy_full(), exact: true });
  const custom = page.getByText(m.reposettings_autonomy_custom_note());
  await expect.element(custom).toBeVisible();
  await full.click();
  await bar().getByRole("button", { name: m.automation_layers_review(), exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: m.automation_layers_save(), exact: true })
    .click();
  // Saved as a PR: the pick stays, and the mix still in effect is named.
  await expect
    .element(
      page.getByText(
        m.reposettings_autonomy_waiting({ number: 77, level: m.reposettings_autonomy_custom() }),
      ),
    )
    .toBeVisible();
  await expect.element(full).toBeChecked();
  await page.getByRole("radio", { name: m.reposettings_autonomy_oncall(), exact: true }).click();
  await expect
    .element(page.getByRole("radio", { name: m.reposettings_autonomy_oncall(), exact: true }))
    .toBeChecked();
  await expect.element(bar()).toBeVisible();
});
