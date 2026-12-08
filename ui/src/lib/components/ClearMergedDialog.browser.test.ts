import { describe, it, expect, vi, beforeEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import "../../app.css";
import ClearMergedDialog from "./ClearMergedDialog.svelte";
import type { Session } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import { reportedRepo } from "#lib/remote-sessions.js";

const s = (id: string, repo: string) =>
  ({ id, desig: `TASK-${id}`, name: `task-${id}`, repoPath: `/p/${repo}` }) as Session;

// Two merged sessions in the filtered repo, three in repos the filter hides.
const sessions = [
  s("h1", "hunde-frontend"),
  s("x1", "shepherd"),
  s("h2", "hunde-frontend"),
  s("x2", "shepherd"),
  s("b1", "BarTab"),
];

function renderDialog(overrides: Partial<Parameters<typeof ClearMergedDialog>[1]> = {}) {
  const props = {
    sessions,
    leftovers: {},
    probes: { here: false, machines: new Set<string>() },
    repoFilter: new Set(["/p/hunde-frontend"]),
    filterName: "hunde-frontend",
    repos: [],
    resolve: reportedRepo,
    onclose: vi.fn(),
    onconfirm: vi.fn(),
    ...overrides,
  };
  render(ClearMergedDialog, props);
  return props;
}

beforeEach(async () => {
  await page.viewport(1280, 900);
});

describe("ClearMergedDialog under a repo filter", () => {
  it("decommissions only the merged sessions the filter shows by default", async () => {
    const props = renderDialog();
    await expect
      .element(page.getByText(m.clearmerged_scoped_desc({ repo: "hunde-frontend", count: 2 })))
      .toBeVisible();
    await page.getByRole("button", { name: m.clearmerged_confirm({ count: 2 }) }).click();
    expect(props.onconfirm).toHaveBeenCalledWith(["h1", "h2"], props.repoFilter);
  });

  it("summarizes the hidden repos and lists their sessions only when unfolded", async () => {
    renderDialog();
    const disclosure = page.getByRole("button", { name: m.clearmerged_outside({ count: 3 }) });
    await expect.element(disclosure).toHaveAttribute("aria-expanded", "false");
    await expect.element(page.getByText("shepherd 2 · BarTab 1")).toBeVisible();
    expect(page.getByText("task-x1", { exact: true }).elements()).toHaveLength(0);

    await disclosure.click();
    await expect.element(disclosure).toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByText("task-x1", { exact: true })).toBeVisible();
  });

  it("offers a separate action that decommissions every repo's merged sessions", async () => {
    const props = renderDialog();
    await page.getByRole("button", { name: m.clearmerged_confirm_all({ count: 5 }) }).click();
    expect(props.onconfirm).toHaveBeenCalledWith(["h1", "x1", "h2", "x2", "b1"], null);
  });

  it("relabels the hidden repos as decommissioned too while the all action is hovered", async () => {
    renderDialog();
    await userEvent.hover(
      page.getByRole("button", { name: m.clearmerged_confirm_all({ count: 5 }) }),
    );
    await expect
      .element(page.getByRole("button", { name: m.clearmerged_outside_armed({ count: 3 }) }))
      .toBeVisible();
  });

  it("counts leftovers separately for the filtered and the hidden sessions", async () => {
    renderDialog({ leftovers: { h1: 2, x1: 3, b1: 1 } });
    await expect.element(page.getByText(m.clearmerged_leftovers({ count: 2 }))).toBeVisible();
    await expect
      .element(page.getByText(m.clearmerged_outside_leftovers({ count: 4 })))
      .toBeVisible();
  });
});

describe("ClearMergedDialog names the filter by its chip (#4426)", () => {
  it("names one chip covering two checkouts by its label, not as two repos", async () => {
    renderDialog({
      sessions: [s("a1", "app"), s("a2", "app-2"), s("b1", "BarTab")],
      repoFilter: new Set(["/p/app", "/p/app-2"]),
      filterName: "acme/app",
    });
    await expect
      .element(page.getByText(m.clearmerged_scoped_desc({ repo: "acme/app", count: 2 })))
      .toBeVisible();
  });
});

describe("ClearMergedDialog without anything hidden", () => {
  it("clears every merged session with one action when the herd is unfiltered", async () => {
    const props = renderDialog({ repoFilter: new Set() });
    await expect.element(page.getByText(m.clearmerged_desc({ count: 5 }))).toBeVisible();
    expect(
      page.getByRole("button", { name: m.clearmerged_confirm_all({ count: 5 }) }).elements(),
    ).toHaveLength(0);
    await page.getByRole("button", { name: m.clearmerged_confirm({ count: 5 }) }).click();
    expect(props.onconfirm).toHaveBeenCalledWith(["h1", "x1", "h2", "x2", "b1"], props.repoFilter);
  });

  it("keeps the plain layout when the filter already covers every merged session", async () => {
    renderDialog({ sessions: [sessions[0]!, sessions[2]!] });
    await expect.element(page.getByText(m.clearmerged_desc({ count: 2 }))).toBeVisible();
    expect(page.getByText(m.clearmerged_outside({ count: 0 })).elements()).toHaveLength(0);
  });
});

describe("ClearMergedDialog with sessions on connected machines (#2765)", () => {
  it("labels a session on another machine with its machine", async () => {
    const remote = {
      ...s("r1", "app"),
      desig: "TASK-07",
      host: { instanceId: "m1", name: "MacBook", platform: "macos" },
      connection: { state: "connected", since: 1 },
    } as Session;
    renderDialog({ sessions: [s("h1", "hunde-frontend"), remote], repoFilter: new Set() });
    await expect.element(page.getByText("MacBook · TASK-07")).toBeVisible();
    await expect.element(page.getByText("TASK-h1", { exact: true })).toBeVisible();
  });

  it("lists another machine's merged sessions of the filtered project as inside", async () => {
    // The herd under "shepherd" shows these three MacBook rows by project slug; their checkout
    // path differs from this host's, which must not push them out of the default action.
    const mac = (id: string) =>
      ({
        ...s(id, "shepherd"),
        repoPath: "/Users/kai/githubrepos/shepherd",
        remoteSlug: "erwins-enkel/shepherd",
        host: { instanceId: "m1", name: "macbook", platform: "macos" },
        connection: { state: "connected", since: 1 },
      }) as Session;
    const props = renderDialog({
      sessions: [
        s("f1", "manufare-portal"),
        s("h1", "hundesport"),
        mac("m1"),
        mac("m2"),
        mac("m3"),
      ],
      repoFilter: new Set(["/p/shepherd"]),
      filterName: "shepherd",
      repos: [
        { path: "/p/shepherd", realPath: "/p/shepherd", remoteSlug: "erwins-enkel/shepherd" },
      ],
    });
    await expect
      .element(page.getByText(m.clearmerged_scoped_desc({ repo: "shepherd", count: 3 })))
      .toBeVisible();
    await expect.element(page.getByText("macbook · TASK-m1")).toBeVisible();
    await expect.element(page.getByText("manufare-portal 1 · hundesport 1")).toBeVisible();
    await page.getByRole("button", { name: m.clearmerged_confirm({ count: 3 }) }).click();
    expect(props.onconfirm).toHaveBeenCalledWith(["m1", "m2", "m3"], props.repoFilter);
  });
});

describe("ClearMergedDialog while a mirrored session's identity changes (#4426)", () => {
  it("drops a session whose host was withdrawn while the dialog is open from the default batch", async () => {
    const mac = (id: string, remoteHost?: string) =>
      ({
        ...s(id, "app"),
        repoPath: "/Users/kai/app",
        remoteSlug: "acme/app",
        ...(remoteHost ? { remoteHost } : {}),
        host: { instanceId: "m1", name: "macbook", platform: "macos" },
        connection: { state: "connected", since: 1 },
      }) as Session;
    const onconfirm = vi.fn();
    const repoFilter = new Set(["/p/app"]);
    const props = {
      sessions: [mac("m1", "github.com"), mac("m2", "github.com"), s("o1", "other")],
      leftovers: {},
      probes: { here: false, machines: new Set<string>() },
      repoFilter,
      filterName: "app",
      repos: [
        { path: "/p/app", realPath: "/p/app", remoteSlug: "acme/app", remoteHost: "github.com" },
      ],
      resolve: reportedRepo,
      onclose: vi.fn(),
      onconfirm,
    };
    const { rerender } = await render(ClearMergedDialog, props);
    await expect
      .element(page.getByRole("button", { name: m.clearmerged_confirm({ count: 2 }) }))
      .toBeVisible();
    // The page re-reads each merged id's current row: m1's machine no longer names its host.
    await rerender({ ...props, sessions: [mac("m1"), mac("m2", "github.com"), s("o1", "other")] });
    await page.getByRole("button", { name: m.clearmerged_confirm({ count: 1 }) }).click();
    expect(onconfirm).toHaveBeenCalledWith(["m2"], repoFilter);
  });
});

describe("ClearMergedDialog when a part can't detect leftovers (#3694)", () => {
  const mac = (id: string, repo: string) =>
    ({
      ...s(id, repo),
      host: { instanceId: "i-mac", name: "macbook", platform: "darwin" },
      connection: { state: "connected", since: 1 },
    }) as Session;
  const blindMac = { here: false, machines: new Set(["i-mac"]) };
  const machineCaution = m.clearmerged_probes_unavailable_machines({ machines: "macbook" });

  it("names the blind machine only in the hidden repos' box when the filter hides its sessions", async () => {
    renderDialog({
      sessions: [s("h1", "hunde-frontend"), mac("r1", "app")],
      probes: blindMac,
    });
    await expect.element(page.getByText(machineCaution)).toBeVisible();
    expect(page.getByText(machineCaution).elements()).toHaveLength(1);
    expect(page.getByText(m.clearmerged_probes_unavailable()).elements()).toHaveLength(0);
    expect(page.getByText(machineCaution).element().closest(".outside")).not.toBeNull();
  });

  it("names the blind machine, not this host, for the default batch", async () => {
    renderDialog({
      sessions: [s("h1", "hunde-frontend"), mac("r1", "app")],
      probes: blindMac,
      repoFilter: new Set(),
    });
    await expect.element(page.getByText(machineCaution)).toBeVisible();
    expect(page.getByText(m.clearmerged_probes_unavailable()).elements()).toHaveLength(0);
  });

  it("cautions about this host when it can't probe its own sessions", async () => {
    renderDialog({ probes: { here: true, machines: new Set() }, repoFilter: new Set() });
    await expect.element(page.getByText(m.clearmerged_probes_unavailable())).toBeVisible();
  });

  it("cautions nothing when only a machine without sessions here is blind", async () => {
    renderDialog({ probes: blindMac });
    await expect
      .element(page.getByText(m.clearmerged_scoped_desc({ repo: "hunde-frontend", count: 2 })))
      .toBeVisible();
    expect(page.getByText(machineCaution).elements()).toHaveLength(0);
    expect(page.getByText(m.clearmerged_probes_unavailable()).elements()).toHaveLength(0);
  });
});
