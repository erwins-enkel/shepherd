import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../../app.css";
import type {
  InstanceIdentity,
  Placement,
  PlacementPreview,
  RemoteInstance,
  RepoConfig,
  RepoEntry,
  Session,
} from "#lib/types.js";
import { machines } from "#lib/machines.svelte.js";
import { m } from "#lib/paraglide/messages.js";
import { capabilityList, placementRefusalText, placementWaitText } from "#lib/placement.js";
import {
  ApiError,
  PlacementRefusedError,
  getInstance,
  previewPlacement,
  deriveRequirements,
  listIssues,
  getEpics,
  getTodo,
  listBranches,
  getRepoConfig,
  putRepoConfig,
  listRepos,
  listRemoteInstances,
  branchStatus,
  getCommands,
} from "#lib/api.js";

// "Run on" in the New Task dialog (#2763): only there while a machine is connected. Automatic is
// the default (#2772) — the server's preview says where the task runs and why, the requirement chips
// feed it — or the operator names this machine or one that has the project. The submit carries the
// target only for a named machine, a dispatch key, the requirements and any attachments (#2766),
// and retries an unanswered send under the same key.

vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return {
    ...actual,
    listIssues: vi.fn(),
    getEpics: vi.fn(),
    getTodo: vi.fn(),
    listBranches: vi.fn(),
    getRepoConfig: vi.fn(),
    putRepoConfig: vi.fn(),
    listRepos: vi.fn(),
    listRemoteInstances: vi.fn(),
    getInstance: vi.fn(),
    previewPlacement: vi.fn(),
    deriveRequirements: vi.fn(),
    branchStatus: vi.fn(),
    getCommands: vi.fn(),
  };
});

const { default: NewTask } = await import("../NewTask.svelte");

function cfg(): RepoConfig & { automationConfirmed: boolean; automationRowExists: boolean } {
  return {
    criticEnabled: true,
    criticAllPrs: false,
    criticSmellLensEnabled: false,
    autoAddressEnabled: false,
    autopilotEnabled: false,
    autoDrainEnabled: false,
    autoMergeEnabled: false,
    buildQueueEnabled: false,
    planGateEnabled: false,
    draftMode: false,
    signoffAuthority: "human",
    sandboxProfile: "trusted",
    maxAuto: 1,
    autoLabel: "shepherd:auto",
    usageCeilingPct: 80,
    defaultModel: "inherit",
    defaultEffort: "inherit",
    repoMode: "forge",
    manualStepsIssueEnabled: false,
    claudeShipStewardDefer: false,
    preWarmEpicLandingCi: false,
    epicClaimAutoRelease: false,
    mergeWithoutCi: false,
    epicStacksEnabled: false,
    sharedBrowserEnabled: false,
    claudeAiConnectorsEnabled: false,
    browserAllowedHosts: [],
    hidden: false,
    pinned: false,
    previewStartScript: null,
    previewStartCommand: null,
    previewOpenMode: "ask",
    automationConfirmed: true,
    automationRowExists: true,
  };
}

const repo: RepoEntry = {
  name: "app",
  path: "/repo/app",
  display: "app",
  realPath: "/repo/app",
  remoteSlug: "acme/app",
};

function machine(over: Partial<RemoteInstance> = {}): RemoteInstance {
  return {
    instanceId: "mac-1",
    name: "MacBook",
    label: null,
    reportedName: "MacBook",
    url: "http://mac.test",
    tokenHint: null,
    createdAt: 1,
    status: "connected",
    reason: null,
    checkedAt: 1,
    lastSeenAt: 1,
    info: { version: "2.2.0", federationApi: 1, platform: "macos", arch: "arm64" },
    projects: ["acme/app"],
    capabilities: null,
    released: true,
    ...over,
  };
}

const self: InstanceIdentity = {
  instanceId: "self-1",
  name: "moes-tavern",
  version: "2.2.0",
  federationApi: 2,
  platform: "linux",
  arch: "x64",
};
const here = { instanceId: "self-1", name: "moes-tavern", platform: "linux" };
const mac = { instanceId: "mac-1", name: "MacBook", platform: "macos" };

function placed(target: Placement["target"], over: Partial<Placement> = {}): Placement {
  return {
    mode: "auto",
    target,
    requirements: [],
    basis: "preference",
    preferred: target.platform,
    by: { instanceId: "self-1", name: "moes-tavern" },
    decidedAt: 1,
    ...over,
  };
}

beforeEach(async () => {
  await page.viewport(1280, 900);
  vi.mocked(deriveRequirements).mockImplementation(() => new Promise(() => {}));
  vi.mocked(getTodo).mockResolvedValue({ exists: false, content: "" });
  vi.mocked(listIssues).mockResolvedValue({ slug: null, webUrl: null, issues: [], viewer: null });
  vi.mocked(getEpics).mockResolvedValue({ epics: [], subIssues: [] });
  vi.mocked(listBranches).mockResolvedValue({ current: "main", branches: ["main"], default: null });
  vi.mocked(getRepoConfig).mockResolvedValue(cfg());
  vi.mocked(putRepoConfig).mockResolvedValue(cfg());
  vi.mocked(listRepos).mockResolvedValue({ repos: [repo], recentWindowDays: 30 });
  vi.mocked(listRemoteInstances).mockResolvedValue({ incoming: [], instances: [] });
  vi.mocked(getInstance).mockResolvedValue(self);
  vi.mocked(previewPlacement).mockResolvedValue({ active: true, placement: placed(here) });
  vi.mocked(branchStatus).mockResolvedValue({ ahead: 0, behind: 0, diverged: false } as never);
  vi.mocked(getCommands).mockResolvedValue({ commands: [] });
});

afterEach(() => {
  document.body.innerHTML = "";
});

const runOnSelect = () =>
  document.querySelector<HTMLSelectElement>(`select[aria-label="${m.newtask_runon_label()}"]`);

async function typePrompt(text: string) {
  const field = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
  field.value = text;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

async function submit() {
  const run = document.querySelector<HTMLButtonElement>("button.run")!;
  await expect.poll(() => run.disabled).toBe(false);
  run.click();
}

/** The placement's sentence: the strip's second line when there is one, else the route's name. */
const placementText = () => {
  const note = document.querySelector(".nt-placement-note");
  if (note) return note.textContent?.trim();
  const route = document.querySelector(".nt-placement");
  return (route?.getAttribute("aria-label") ?? route?.textContent)?.trim();
};
/** What the route shows on screen: the machine and one qualifier, never the reason. */
const routeText = () =>
  document.querySelector(".nt-placement")?.textContent?.replace(/\s+/g, " ").trim() ?? "";

async function addRequirement(id: string) {
  await expect.poll(() => addSelect()).not.toBeNull();
  const select = addSelect()!;
  select.value = id;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

const addSelect = () =>
  document.querySelector<HTMLSelectElement>(
    `select[aria-label="${m.newtask_requirements_add_aria()}"]`,
  );

async function pickMachine(instanceId: string) {
  await expect.poll(() => runOnSelect()).not.toBeNull();
  const select = runOnSelect()!;
  select.value = instanceId;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function openPreferred(name: string, status: RemoteInstance["status"] = "connected") {
  const path = "/repo/" + name;
  vi.mocked(listRepos).mockResolvedValue({
    repos: [{ ...repo, name, path, realPath: path }, repo],
    recentWindowDays: 30,
  });
  vi.mocked(getRepoConfig).mockImplementation(async (p) => ({
    ...cfg(),
    defaultTaskInstanceId: p === path ? mac.instanceId : null,
  }));
  vi.mocked(listRemoteInstances).mockResolvedValue({
    incoming: [],
    instances: [machine({ status })],
  });
  const onsubmit = vi.fn().mockResolvedValue(undefined);
  render(NewTask, { props: { onsubmit, initialRepoPath: path } });
  return onsubmit;
}

describe("New Task repo default", () => {
  it("shows the Mac before reading and sends an early start there despite the generic ranking", async () => {
    vi.mocked(previewPlacement).mockResolvedValue({
      active: true,
      placement: placed(here),
      deriveRequirements: true,
    });
    const send = openPreferred("early");
    await expect.poll(() => runOnSelect()?.value).toBe(mac.instanceId);
    await expect
      .poll(() => vi.mocked(previewPlacement).mock.lastCall?.[0])
      .toMatchObject({ useRepoDefault: true, repoPath: "/repo/early" });
    expect(routeText()).toContain(mac.name);
    await typePrompt("Build something");
    await expect
      .poll(() => document.querySelector("button.run")?.textContent)
      .toContain(m.newtask_submit_here_now({ machine: mac.name }));
    await submit();
    await expect.poll(() => send.mock.calls[0]?.[0].target).toEqual({ instanceId: mac.instanceId });
  });

  it("switches after reading the task, then respects an explicit choice", async () => {
    vi.mocked(deriveRequirements).mockResolvedValue({
      status: "derived",
      requirements: ["platform:linux"],
    });
    const send = openPreferred("checked");
    await expect.poll(() => runOnSelect()?.value).toBe(mac.instanceId);
    await typePrompt("Build for Linux");
    await expect.poll(() => runOnSelect()?.value, { timeout: 4000 }).toBe(here.instanceId);
    await pickMachine(mac.instanceId);
    await expect
      .poll(() => vi.mocked(previewPlacement).mock.lastCall?.[0].target)
      .toEqual({ instanceId: mac.instanceId });
    await submit();
    await expect.poll(() => send.mock.calls[0]?.[0].target).toEqual({ instanceId: mac.instanceId });
  });

  it("discards the prior selection when switching repos", async () => {
    openPreferred("switch");
    await expect.poll(() => runOnSelect()?.value).toBe(mac.instanceId);
    await pickMachine(here.instanceId);
    document.querySelector<HTMLButtonElement>(".rs-trigger")!.click();
    await page.getByRole("option", { name: /app/, selected: false }).click();
    await expect.poll(() => runOnSelect()?.value).toBe("");
  });

  it("blocks a checked task when no connected machine fits", async () => {
    vi.mocked(previewPlacement).mockResolvedValue({
      active: true,
      refusal: { code: "no_suitable_machine", error: "missing", missing: ["xcode"] },
    });
    openPreferred("refused", "unreachable");
    await typePrompt("Build");
    await addRequirement("xcode");
    await expect.poll(placementText).toContain("Xcode");
    expect(document.querySelector<HTMLButtonElement>("button.run")!.disabled).toBe(true);
  });

  it("submits a connected fallback rather than waiting on the offline default", async () => {
    const send = openPreferred("fallback", "unreachable");
    await expect.poll(() => runOnSelect()?.value).toBe(here.instanceId);
    await typePrompt("Do something");
    await submit();
    await expect
      .poll(() => send.mock.calls[0]?.[0].target)
      .toEqual({ instanceId: here.instanceId });
  });

  it("falls back offline, restores on reconnect, and honors explicit Automatic", async () => {
    const send = openPreferred("offline", "unreachable");
    await expect
      .element(page.getByText(m.newtask_machine_disconnected({ machine: mac.name })))
      .toBeVisible();
    await expect.poll(() => runOnSelect()?.value).toBe(here.instanceId);
    machines.list = [machine()];
    await expect.poll(() => runOnSelect()?.value).toBe(mac.instanceId);
    await pickMachine("");
    await typePrompt("Change the settings");
    await expect
      .poll(() => vi.mocked(previewPlacement).mock.lastCall?.[0])
      .toEqual({ repoPath: "/repo/offline" });
    await submit();
    await expect.poll(() => send.mock.calls.length).toBe(1);
    expect(send.mock.calls[0]![0].target).toBeUndefined();
  });
});

describe("Run on (#2763) and the automatic choice (#2772)", () => {
  it("is absent without machines: no target, no key, no preview", async () => {
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: { onsubmit, initialRepoPath: repo.path } });
    await typePrompt("do it");
    await submit();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(runOnSelect()).toBeNull();
    expect(addSelect()).toBeNull();
    const input = onsubmit.mock.calls[0]![0];
    expect(input.target).toBeUndefined();
    expect(input.dispatchKey).toBeUndefined();
    expect(input.requirements).toBeUndefined();
    expect(previewPlacement).not.toHaveBeenCalled();
  });

  it("starts on Automatic and shows where the task runs and why before it is submitted", async () => {
    vi.mocked(listRemoteInstances).mockResolvedValue({ incoming: [], instances: [machine()] });
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: { onsubmit, initialRepoPath: repo.path } });
    await expect.poll(() => runOnSelect()?.options.length).toBe(3);
    expect([...runOnSelect()!.options].map((o) => o.textContent?.trim())).toEqual([
      m.newtask_runon_auto(),
      m.newtask_runon_here(),
      "MacBook (macOS)",
    ]);
    expect(runOnSelect()!.value).toBe("");
    await expect.poll(placementText).toBe(
      m.placement_runs_on({
        machine: m.placement_this_machine({ machine: "moes-tavern" }),
        reason: m.placement_basis_preference_none({ platform: "Linux" }),
      }),
    );
    expect(routeText()).toContain("moes-tavern");
    expect(routeText()).toContain(m.newtask_runon_here());
    expect(routeText()).not.toContain(m.placement_basis_preference_none({ platform: "Linux" }));
    expect(previewPlacement).toHaveBeenLastCalledWith({ repoPath: repo.path });

    // Its explanation rides the select itself, so focus and assistive tech reach it.
    expect(runOnSelect()!.getAttribute("aria-description")).toContain(m.tooltip_runon_summary());
    // The route keeps its own: why this machine.
    expect(document.querySelector(".nt-placement")!.getAttribute("aria-description")).toContain(
      m.placement_basis_preference_none({ platform: "Linux" }),
    );
    await typePrompt("change the settings page");
    await submit();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    const input = onsubmit.mock.calls[0]![0];
    // Automatic: the server decides, so the task names no machine — but carries a key.
    expect(input.target).toBeUndefined();
    expect(input.dispatchKey).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("puts the machine choice on the route, so the left column never scrolls sideways", async () => {
    // The narrowest desktop dialog with a long base branch: when the context row also carried the
    // machine select, it outgrew the column and the column scrolled sideways.
    await page.viewport(769, 900);
    vi.mocked(listBranches).mockResolvedValue({
      current: "feature/a-rather-long-branch-name",
      branches: ["main", "feature/a-rather-long-branch-name"],
      default: null,
    });
    vi.mocked(listRemoteInstances).mockResolvedValue({ incoming: [], instances: [machine()] });
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: repo.path } });
    await expect.poll(() => runOnSelect()?.options.length).toBe(3);
    await expect.poll(routeText).toContain("moes-tavern");
    const left = document.querySelector<HTMLElement>(".cbody > .left")!;
    expect(left.scrollWidth).toBeLessThanOrEqual(left.clientWidth);
    expect(runOnSelect()!.closest(".ctx-row")).toBeNull();
    expect(runOnSelect()!.closest(".nt-strip")).not.toBeNull();
    // The invisible select lies over its segment instead of widening the chip and cutting the name.
    const host = document.querySelector<HTMLElement>(".nt-placement .host")!;
    expect(host.scrollWidth).toBeLessThanOrEqual(host.clientWidth);
  });

  it("feeds the requirement chips to the preview and the task", async () => {
    vi.mocked(listRemoteInstances).mockResolvedValue({ incoming: [], instances: [machine()] });
    vi.mocked(previewPlacement).mockImplementation(async (body) =>
      body.requirements?.includes("xcode")
        ? {
            active: true,
            placement: placed(mac, {
              basis: "requirements",
              preferred: null,
              requirements: ["xcode"],
            }),
          }
        : { active: true, placement: placed(here) },
    );
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: { onsubmit, initialRepoPath: repo.path } });
    await addRequirement("xcode");
    await expect.poll(placementText).toBe(
      m.placement_runs_on({
        machine: "MacBook",
        reason: m.placement_basis_requirements({ list: capabilityList(["xcode"]) }),
      }),
    );
    expect(previewPlacement).toHaveBeenLastCalledWith({
      repoPath: repo.path,
      requirements: ["xcode"],
    });
    // Bound for another machine: the dialog says what it has of the code.
    await expect
      .element(page.getByText(m.newtask_runon_notice({ machine: "MacBook", base: "main" })))
      .toBeVisible();

    await typePrompt("build the macOS app");
    await submit();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    const input = onsubmit.mock.calls[0]![0];
    expect(input.requirements).toEqual(["xcode"]);
    expect(input.target).toBeUndefined();

    // A chip can be removed again.
    await page
      .getByRole("button", {
        name: m.newtask_requirements_remove({ capability: capabilityList(["xcode"]) }),
      })
      .click();
    await expect.poll(() => addSelect()?.options.length).toBeGreaterThan(10);
  });

  it("names a machine as the target, and this machine by its own ID", async () => {
    vi.mocked(listRemoteInstances).mockResolvedValue({
      incoming: [],
      instances: [
        machine(),
        machine({ instanceId: "other-1", name: "Builder", projects: ["acme/other"] }),
        machine({ instanceId: "down-1", name: "Laptop", status: "unreachable" }),
      ],
    });
    vi.mocked(previewPlacement).mockImplementation(async (body) => ({
      active: true,
      placement: placed(body.target?.instanceId === "mac-1" ? mac : here, {
        mode: body.target ? "manual" : "auto",
        basis: body.target ? "manual" : "preference",
      }),
    }));
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: { onsubmit, initialRepoPath: repo.path } });
    // Builder has no checkout of the project: it is offered, marked as cloning it first.
    await expect.poll(() => runOnSelect()?.options.length).toBe(4);
    expect([...runOnSelect()!.options].map((o) => o.textContent?.trim())).toEqual([
      m.newtask_runon_auto(),
      m.newtask_runon_here(),
      "MacBook (macOS)",
      m.newtask_runon_machine_clone({ machine: "Builder (macOS)" }),
    ]);
    const cloneNotice = m.newtask_runon_clone_notice({ machine: "Builder", project: "app" });
    await pickMachine("other-1");
    await expect.element(page.getByText(cloneNotice)).toBeVisible();
    await pickMachine("mac-1");
    expect(page.getByText(cloneNotice).query()).toBeNull();
    await expect
      .poll(placementText)
      .toBe(m.placement_runs_on({ machine: "MacBook", reason: m.placement_basis_manual() }));
    await expect
      .element(page.getByText(m.newtask_runon_notice({ machine: "MacBook", base: "main" })))
      .toBeVisible();
    await typePrompt("port the settings screen");
    await submit();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    const input = onsubmit.mock.calls[0]![0];
    expect(input.target).toEqual({ instanceId: "mac-1" });
    expect(input.dispatchKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(input.repoPath).toBe(repo.path);
    expect(input.prompt).toBe("port the settings screen");

    await pickMachine("self-1");
    await submit();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(2);
    expect(onsubmit.mock.calls[1]![0].target).toEqual({ instanceId: "self-1" });
  });

  it("keeps this machine's first-task confirmation for a task placed here", async () => {
    vi.mocked(listRemoteInstances).mockResolvedValue({ incoming: [], instances: [machine()] });
    // Even without this Shepherd's identity, the record says it was placed where it was decided.
    vi.mocked(getInstance).mockRejectedValue(new Error("offline"));
    vi.mocked(getRepoConfig).mockResolvedValue({ ...cfg(), automationConfirmed: false });
    // A repo of its own: repo config is cached per path across the file.
    const fresh = { ...repo, name: "fresh", path: "/repo/fresh", realPath: "/repo/fresh" };
    vi.mocked(listRepos).mockResolvedValue({ repos: [fresh], recentWindowDays: 30 });
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: { onsubmit, initialRepoPath: fresh.path } });
    await expect.poll(placementText).toContain("moes-tavern");
    await typePrompt("change the settings page");
    await submit();
    await expect.element(page.getByText(m.firsttask_confirm_title())).toBeVisible();
    expect(onsubmit).not.toHaveBeenCalled();
  });

  it("says before submitting when no machine fits", async () => {
    vi.mocked(listRemoteInstances).mockResolvedValue({ incoming: [], instances: [machine()] });
    const refused: PlacementPreview = {
      active: true,
      refusal: {
        code: "no_suitable_machine",
        error: "no connected machine has android-sdk; nothing was started",
        missing: ["android-sdk"],
        together: false,
        elsewhere: [],
      },
    };
    vi.mocked(previewPlacement).mockResolvedValue(refused);
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: repo.path } });
    await expect
      .poll(placementText)
      .toBe(m.placement_refusal_none({ list: capabilityList(["android-sdk"]) }));
  });

  it("names what is missing when the create refuses the machine choice", async () => {
    vi.mocked(listRemoteInstances).mockResolvedValue({ incoming: [], instances: [machine()] });
    const refusal = {
      code: "missing_capabilities",
      error: "MacBook is missing capabilities: xcode (not_installed)",
      host: mac,
      missing: [{ capability: "xcode", reason: "not_installed" }],
    };
    const onsubmit = vi
      .fn()
      .mockRejectedValueOnce(
        new PlacementRefusedError(
          new ApiError(422, refusal.error, "missing_capabilities", true),
          refusal,
        ),
      );
    render(NewTask, { props: { onsubmit, initialRepoPath: repo.path } });
    await typePrompt("build it");
    await submit();
    await expect.element(page.getByText(placementRefusalText(refusal))).toBeVisible();
  });

  it("says before submitting that the task would wait for a machine out of reach (#2775)", async () => {
    vi.mocked(listRemoteInstances).mockResolvedValue({ incoming: [], instances: [machine()] });
    const waits: PlacementPreview = {
      active: true,
      placement: placed(mac, { requirements: ["xcode"], basis: "requirements" }),
      wait: { status: "timeout", alternatives: [here] },
    };
    vi.mocked(previewPlacement).mockResolvedValue(waits);
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: repo.path } });
    await expect.poll(placementText).toBe(placementWaitText(waits.placement!, waits.wait!));
    const line = document.querySelector(".nt-placement-note")!;
    expect(line.classList.contains("warn")).toBe(true);
    expect(routeText()).toContain(m.placement_qual_unreachable());
    expect(line.getAttribute("aria-description")).toContain(
      m.tooltip_waiting_start_body({ machine: "MacBook" }),
    );
  });

  const windows = () =>
    machine({
      instanceId: "win-1",
      name: "WinBox",
      info: { version: "2.2.0", federationApi: 1, platform: "windows", arch: "x64" },
      released: false,
    });

  it("never offers a Windows machine (not released, #2770)", async () => {
    vi.mocked(listRemoteInstances).mockResolvedValue({
      incoming: [],
      instances: [windows(), machine()],
    });
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: repo.path } });
    await expect.poll(() => runOnSelect()?.options.length).toBe(3);
    expect([...runOnSelect()!.options].map((o) => o.value)).not.toContain("win-1");
  });

  it("is unchanged while the server says the choice is not active (only Windows)", async () => {
    vi.mocked(listRemoteInstances).mockResolvedValue({ incoming: [], instances: [windows()] });
    vi.mocked(previewPlacement).mockResolvedValue({ active: false });
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: { onsubmit, initialRepoPath: repo.path } });
    await expect.poll(() => vi.mocked(previewPlacement).mock.calls.length).toBeGreaterThan(0);
    await expect.poll(runOnSelect).toBeNull();
    await typePrompt("do it");
    await submit();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(runOnSelect()).toBeNull();
    expect(onsubmit.mock.calls[0]![0].target).toBeUndefined();
    expect(onsubmit.mock.calls[0]![0].dispatchKey).toBeUndefined();
  });

  // #2766: attachments travel with the task; the server uploads them to the machine.
  it("sends attachments along to another machine", async () => {
    vi.mocked(listRemoteInstances).mockResolvedValue({ incoming: [], instances: [machine()] });
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, {
      props: {
        onsubmit,
        initialRepoPath: repo.path,
        initialImages: [{ path: "/staged/shot.png", name: "shot.png" }],
      },
    });
    await typePrompt("look at this");
    await pickMachine("mac-1");
    await submit();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    const input = onsubmit.mock.calls[0]![0];
    expect(input.target).toEqual({ instanceId: "mac-1" });
    expect(input.images).toEqual(["/staged/shot.png"]);
    expect(input.attachmentNames).toEqual(["shot.png"]);
  });

  it("names the machine when an attachment did not reach it", async () => {
    vi.mocked(listRemoteInstances).mockResolvedValue({ incoming: [], instances: [machine()] });
    const reason = "attachment 1 of 1: the machine answered 413 (file too large)";
    const onsubmit = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(502, reason, "remote_upload_failed", true));
    render(NewTask, {
      props: {
        onsubmit,
        initialRepoPath: repo.path,
        initialImages: [{ path: "/staged/shot.png", name: "shot.png" }],
      },
    });
    await typePrompt("look at this");
    await pickMachine("mac-1");
    await submit();
    await expect
      .element(page.getByText(m.newtask_runon_upload_failed({ machine: "MacBook", reason })))
      .toBeVisible();
  });

  it("retries an unanswered send under the same key, and names the machine", async () => {
    vi.mocked(listRemoteInstances).mockResolvedValue({ incoming: [], instances: [machine()] });
    const onsubmit = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(504, "no answer", "remote_dispatch_unknown", true))
      .mockRejectedValueOnce(new ApiError(422, "base missing", "remote_rejected", true));
    render(NewTask, { props: { onsubmit, initialRepoPath: repo.path } });
    await pickMachine("mac-1");
    await typePrompt("port it");
    await submit();
    await expect
      .element(page.getByText(m.newtask_runon_unknown({ machine: "MacBook" })))
      .toBeVisible();

    await page.getByRole("button", { name: m.common_retry() }).click();
    await expect
      .element(
        page.getByText(m.newtask_runon_rejected({ machine: "MacBook", reason: "base missing" })),
      )
      .toBeVisible();
    const [first, second] = onsubmit.mock.calls.map((c) => c[0]);
    expect(second.dispatchKey).toBe(first.dispatchKey);

    // A refusal is final for that dispatch: the next attempt is a new one.
    onsubmit.mockResolvedValueOnce(undefined);
    await page.getByRole("button", { name: m.common_retry() }).click();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(3);
    expect(onsubmit.mock.calls[2]![0].dispatchKey).not.toBe(first.dispatchKey);
  });
});

describe("host load in New Task", () => {
  it.each(["diverted", "busy"] as const)(
    "shows %s without pinning Automatic or blocking submit",
    async (state) => {
      vi.mocked(listRemoteInstances).mockResolvedValue({ incoming: [], instances: [machine()] });
      const report = {
        sampledAt: 1,
        ageMs: 0,
        stale: false,
        load1: 9.6,
        cpuCount: 8,
        runningSessions: 4,
      };
      const placement = placed(state === "diverted" ? mac : here, {
        basis: state === "diverted" ? "load" : "preference",
        load: {
          state,
          preferredHost: here,
          preferredReport: report,
          selectedReport: { ...report, load1: state === "diverted" ? 2.4 : 9.6 },
        },
      });
      vi.mocked(previewPlacement).mockResolvedValue({ active: true, placement });
      const onsubmit = vi.fn().mockResolvedValue(undefined);
      render(NewTask, { props: { onsubmit, initialRepoPath: repo.path } });
      await expect
        .poll(placementText)
        .toContain(
          state === "busy"
            ? m.placement_load_busy()
            : m.placement_basis_load({ machine: here.name }),
        );
      expect(document.querySelector(".nt-placement")!.classList.contains("warn")).toBe(
        state === "busy",
      );
      // High load is said in words too, not by color alone.
      expect(routeText().includes(m.placement_qual_busy())).toBe(state === "busy");
      expect(document.querySelector(".nt-placement")!.getAttribute("aria-description")).toContain(
        m.placement_load_recheck(),
      );
      await typePrompt("fix settings");
      await submit();
      await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
      expect(onsubmit.mock.calls[0]![0].target).toBeUndefined();
    },
  );
});

describe("New Task start time", () => {
  const session = (id: string, over: Partial<Session> = {}) =>
    ({
      id,
      desig: `TASK-${id}`,
      name: `task ${id}`,
      repoPath: repo.path,
      status: "running",
      createdAt: 1,
      ...over,
    }) as Session;
  const field = (label: string) =>
    document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
  const when = () => document.querySelector<HTMLSelectElement>(".start-when label select");
  const choose = (select: HTMLSelectElement, value: string) => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const open = (props = {}) => {
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: { onsubmit, initialRepoPath: repo.path, ...props } });
    return onsubmit;
  };

  it('sends nothing extra by default and `queue` for "when there\'s room"', async () => {
    const send = open({ holdLikely: true });
    await typePrompt("Build something");
    await expect.poll(() => when()?.value).toBe("now");
    choose(when()!, "room");
    await expect
      .poll(() => document.querySelector("button.run")?.textContent)
      .toContain(m.newtask_submit_queue());
    await submit();
    await expect.poll(() => send.mock.calls[0]?.[0].queue).toBe(true);
    expect(send.mock.calls[0]?.[0].afterSession).toBeUndefined();
  });

  it("waits for a picked task, without a machine choice", async () => {
    vi.mocked(listRemoteInstances).mockResolvedValue({ incoming: [], instances: [machine()] });
    const send = open({
      sessions: [
        session("other", { repoPath: "/repo/other", createdAt: 9 }),
        session("mine"),
        session("merged"),
        session("gone", { status: "archived" }),
      ],
      git: { merged: { state: "merged" } },
    });
    await typePrompt("Build something");
    await pickMachine("mac-1");
    choose(when()!, "after");
    await expect.poll(() => field(m.newtask_when_task_label())).not.toBeNull();
    expect(runOnSelect()).toBeNull();
    const task = field(m.newtask_when_task_label())!;
    expect([...task.options].map((o) => o.value)).toEqual(["", "mine", "other"]);
    expect(document.querySelector<HTMLButtonElement>("button.run")!.disabled).toBe(true);
    choose(task, "other");
    await submit();
    await expect.poll(() => send.mock.calls[0]?.[0].afterSession).toBe("other");
    expect(send.mock.calls[0]?.[0].target).toBeUndefined();
    expect(send.mock.calls[0]?.[0].queue).toBeUndefined();
  });

  const footer = () => document.querySelector<HTMLElement>(".cfoot")!;
  const expectFooterFits = () => {
    expect(footer().scrollWidth).toBeLessThanOrEqual(footer().clientWidth);
    const right = footer().getBoundingClientRect().right;
    for (const el of footer().querySelectorAll("button, select"))
      expect(el.getBoundingClientRect().right).toBeLessThanOrEqual(right);
  };

  it("sits in the footer, right before the submit button it changes", async () => {
    await page.viewport(1280, 900);
    open();
    await expect.poll(() => when()).not.toBeNull();
    expect(document.querySelector(".left .start-when")).toBeNull();
    expect(footer().contains(when())).toBe(true);
    const run = footer().querySelector("button.run")!;
    expect(when()!.closest(".start-when")!.nextElementSibling).toBe(run);
  });

  it("gives the task picker its own line in a narrow footer", async () => {
    await page.viewport(769, 900);
    open({ sessions: [session("mine", { name: "a task with a rather long descriptive name" })] });
    await expect.poll(() => when()).not.toBeNull();
    choose(when()!, "after");
    await expect.poll(() => field(m.newtask_when_task_label())).not.toBeNull();
    const task = field(m.newtask_when_task_label())!.getBoundingClientRect();
    expect(task.top).toBeGreaterThanOrEqual(when()!.getBoundingClientRect().bottom);
    expect(task.width).toBeGreaterThanOrEqual(200);
    expectFooterFits();
  });

  it("leaves room for both buttons when a hold is likely", async () => {
    await page.viewport(769, 900);
    open({ holdLikely: true });
    await typePrompt("Build something");
    await expect.poll(() => footer().querySelector("button.run-hold")).not.toBeNull();
    for (const run of footer().querySelectorAll(".run-dual .run"))
      await expect.element(run as HTMLElement).toBeVisible();
    expect(footer().contains(when())).toBe(true);
    expectFooterFits();
  });

  it("does not let a long repo name push the footer wider", async () => {
    await page.viewport(769, 900);
    const name = "a".repeat(40);
    vi.mocked(listRepos).mockResolvedValue({ repos: [{ ...repo, name }], recentWindowDays: 30 });
    open();
    await expect.poll(() => footer().querySelector("button.run")?.textContent).toContain(name);
    expect(footer().contains(when())).toBe(true);
    expectFooterFits();
  });

  it("stays in the repo and branch sheet on a phone", async () => {
    await page.viewport(390, 844);
    open();
    await expect.poll(() => document.querySelector(".ctx-chip")).not.toBeNull();
    expect(when()).toBeNull();
    document.querySelector<HTMLButtonElement>(".ctx-chip")!.click();
    await expect.poll(() => when()?.closest(".ctx-sheet") ?? null).not.toBeNull();
    expect(footer().contains(when())).toBe(false);
  });

  it("is not offered when editing a held task", async () => {
    open({ editHeld: true, initialPrompt: "x" });
    await expect.poll(() => document.querySelector("button.run")).not.toBeNull();
    expect(when()).toBeNull();
  });
});
