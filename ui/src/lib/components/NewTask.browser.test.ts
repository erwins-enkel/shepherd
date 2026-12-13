import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { cdp, page } from "vitest/browser";
import "../../app.css";
import { overwriteGetLocale } from "#lib/paraglide/runtime.js";
import type {
  Issue,
  RepoConfig,
  RepoEntry,
  SlashCommand,
  SpawnPhase,
  SpawnProgress,
  Steer,
} from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import { tooltipText } from "#lib/tooltips/content.js";
import {
  epicModeExplanation,
  plainModeExplanation,
  researchModeExplanation,
  sandboxOverrideExplanation,
} from "#lib/tooltips/explanations.js";
import { steers } from "#lib/steers.svelte.js";
import { accountModels } from "#lib/account-models.svelte.js";
import { viewerCache } from "#lib/viewer-cache.svelte.js";
import { expectMinPx } from "#lib/test-support/geometry.js";
import {
  listIssues,
  getEpics,
  getTodo,
  listBranches,
  getRepoConfig,
  putRepoConfig,
  listRepos,
  branchStatus,
  initEmptyCommit,
  getCommands,
  uploadFile,
  shapeTask,
  promptHint,
  composeTaskBrief,
  cancelSpawn,
  getIssue,
  getRepoBootstrap,
  ApiError,
  type RepoBootstrapView,
} from "#lib/api.js";
import { toasts } from "#lib/toasts.svelte.js";

// Mock the API so the issue picker renders deterministically with no network.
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
    branchStatus: vi.fn(),
    initEmptyCommit: vi.fn(),
    getCommands: vi.fn(),
    uploadFile: vi.fn(),
    shapeTask: vi.fn(),
    promptHint: vi.fn(),
    composeTaskBrief: vi.fn(),
    cancelSpawn: vi.fn(),
    getIssue: vi.fn(),
    getRepoBootstrap: vi.fn(),
  };
});

// Wrap normalizeRunConfig so the submit-time constraint guard — a safety net the
// validity-correction effect normally makes unreachable — can be exercised by
// disarming the correction in targeted tests.
vi.mock("./new-task/run-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./new-task/run-config")>();
  return { ...actual, normalizeRunConfig: vi.fn(actual.normalizeRunConfig) };
});
const runConfigActual =
  await vi.importActual<typeof import("./new-task/run-config")>("./new-task/run-config");
const { normalizeRunConfig } = await import("./new-task/run-config");
const mockNormalizeRunConfig = vi.mocked(normalizeRunConfig);

const { default: NewTask } = await import("./NewTask.svelte");
const { takeDraft } = await import("./new-task/draft-stash");
const { default: FirstTaskAutomationConfirm } = await import("./FirstTaskAutomationConfirm.svelte");

const mockListIssues = vi.mocked(listIssues);
const mockGetEpics = vi.mocked(getEpics);
const mockGetTodo = vi.mocked(getTodo);
const mockListBranches = vi.mocked(listBranches);
const mockGetRepoConfig = vi.mocked(getRepoConfig);
const mockPutRepoConfig = vi.mocked(putRepoConfig);
const mockListRepos = vi.mocked(listRepos);
const mockBranchStatus = vi.mocked(branchStatus);
const mockInitEmptyCommit = vi.mocked(initEmptyCommit);
const mockGetCommands = vi.mocked(getCommands);
const mockUploadFile = vi.mocked(uploadFile);
const mockShapeTask = vi.mocked(shapeTask);
const mockPromptHint = vi.mocked(promptHint);
const mockComposeTaskBrief = vi.mocked(composeTaskBrief);
const mockCancelSpawn = vi.mocked(cancelSpawn);
const mockGetIssue = vi.mocked(getIssue);
const mockGetRepoBootstrap = vi.mocked(getRepoBootstrap);

function bootstrapView(patch: Partial<RepoBootstrapView> = {}): RepoBootstrapView {
  return { state: "off", phase: 1, overrideAt: null, missing: [], suggested: true, ...patch };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// A full RepoConfig with the plan gate flag overridable; the composer only reads
// planGateEnabled but the store ingests the whole shape. automationConfirmed defaults
// to true so existing tests (which don't test the confirm step) bypass the gate.
function repoConfig(
  planGateEnabled: boolean,
): RepoConfig & { automationConfirmed: boolean; automationRowExists: boolean } {
  return {
    criticEnabled: true,
    criticAllPrs: false,
    criticSmellLensEnabled: false,
    autoAddressEnabled: false,
    autopilotEnabled: false,
    autoDrainEnabled: false,
    autoMergeEnabled: false,
    buildQueueEnabled: false,
    planGateEnabled,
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

// These specs exercise Control chords; pin the browser platform independently of the host OS.
let restorePlatform: () => void;
beforeEach(() => {
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  restorePlatform = () => platform.mockRestore();
});
afterEach(() => restorePlatform());

beforeEach(async () => {
  // The redesigned modal is responsive (MediaQuery-switched rail vs. mobile sheet);
  // vitest-browser's default viewport is mobile-width, so pin desktop here. Tests
  // that exercise the mobile layout set their own viewport explicitly.
  await page.viewport(1280, 900);
  mockListIssues.mockReset();
  mockGetEpics.mockReset();
  mockGetTodo.mockReset();
  mockListBranches.mockReset();
  mockGetRepoConfig.mockReset();
  mockPutRepoConfig.mockReset();
  mockListRepos.mockReset();
  mockBranchStatus.mockReset();
  mockInitEmptyCommit.mockReset();
  mockGetCommands.mockReset();
  mockUploadFile.mockReset();
  mockShapeTask.mockReset();
  mockPromptHint.mockReset();
  mockPromptHint.mockResolvedValue(null);
  mockComposeTaskBrief.mockReset();
  mockCancelSpawn.mockReset();
  mockCancelSpawn.mockResolvedValue(true);
  mockGetRepoBootstrap.mockReset();
  // Default: an empty repo, so Bootstrap mode is offered; established-repo specs override.
  mockGetRepoBootstrap.mockResolvedValue(bootstrapView());
  mockNormalizeRunConfig.mockImplementation(runConfigActual.normalizeRunConfig);
  // Safe defaults so any test that mounts the picker (PromptSources) gets resolved
  // promises, never `undefined`; individual tests override as needed.
  mockGetTodo.mockResolvedValue({ exists: false, content: "" });
  mockListIssues.mockResolvedValue({ slug: null, webUrl: null, issues: [], viewer: null });
  mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
  mockListBranches.mockResolvedValue({ current: "main", branches: ["main"], default: null });
  mockGetRepoConfig.mockResolvedValue(repoConfig(false));
  mockPutRepoConfig.mockResolvedValue(repoConfig(false));
  mockListRepos.mockResolvedValue({ repos: [], recentWindowDays: 30 });
  mockGetCommands.mockResolvedValue({ commands: [] });
  mockUploadFile.mockImplementation(async (file: File) => `/staged/${file.name}`);
  // Default: up to date — no hint rendered
  mockBranchStatus.mockResolvedValue({
    behind: 0,
    ahead: 0,
    diverged: false,
    hasUpstream: true,
    localExists: true,
  });
  mockInitEmptyCommit.mockResolvedValue({ branch: "main" });
});

let matchMediaSpy: ReturnType<typeof vi.spyOn> | undefined;
let createObjectUrlSpy: ReturnType<typeof vi.spyOn> | undefined;
let revokeObjectUrlSpy: ReturnType<typeof vi.spyOn> | undefined;
function mockPointer(coarse: boolean) {
  const real = window.matchMedia.bind(window);
  matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
    if (query === "(pointer: coarse)") {
      return {
        matches: coarse,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
        onchange: null,
      } as unknown as MediaQueryList;
    }
    return real(query);
  });
}

afterEach(async () => {
  vi.useRealTimers();
  matchMediaSpy?.mockRestore();
  matchMediaSpy = undefined;
  createObjectUrlSpy?.mockRestore();
  createObjectUrlSpy = undefined;
  revokeObjectUrlSpy?.mockRestore();
  revokeObjectUrlSpy = undefined;
  overwriteGetLocale(() => "en");
  await page.viewport(1280, 900);
  document.body.innerHTML = "";
});

const base = (extra: Record<string, unknown> = {}) => ({
  onsubmit: vi.fn(),
  ...extra,
});

function slashCommand(name: string, providers: SlashCommand["providers"]): SlashCommand {
  return {
    id: `test:${name}`,
    name,
    displayName: name,
    description: `${name} description`,
    scope: "project",
    kind: "skill",
    invocationName: name,
    sourceNamespace: providers?.includes("codex") ? "codex:repo" : "claude:repo",
    providers,
    invocations: {
      ...(providers?.includes("claude") ? { claude: `/${name}` } : {}),
      ...(providers?.includes("codex") ? { codex: `$${name}` } : {}),
    },
  };
}

// ── redesigned-DOM helpers: Guards switches (role=switch) + Mode segments ──
// The label part of a glossary marker ("[[plan-gate|Plan gate]]" → "Plan gate").
function glossLabel(markup: string): string {
  const match = /\[\[[^|]+\|([^\]]+)\]\]/.exec(markup);
  return match ? match[1]! : markup;
}
const switchByLabel = (label: string) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('button[role="switch"]')).find((el) =>
    el.closest(".toggle-row")?.querySelector(".label")?.textContent?.includes(label),
  )!;
const planGateSwitch = () => switchByLabel(glossLabel(m.newtask_guard_plan_gate()));
const autopilotSwitch = () => switchByLabel(glossLabel(m.newtask_guard_autopilot()));
const isOn = (sw: HTMLButtonElement | undefined) => sw?.getAttribute("aria-checked") === "true";
// The GUARDS group as a whole — a mode without guards must not render it at all.
const guardsGroup = () =>
  Array.from(document.querySelectorAll<HTMLElement>(".group-label")).find(
    (el) => el.textContent?.trim() === m.newtask_group_guards(),
  );
const segButton = (label: string) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>(".seg-btn")).find(
    (el) => el.textContent?.trim() === label,
  )!;
const segActive = (label: string) => segButton(label)?.getAttribute("aria-pressed") === "true";

describe("NewTask initialImages seed", () => {
  it("renders a removable chip per seeded attachment", async () => {
    render(NewTask, {
      props: base({
        initialImages: [
          { path: "/srv/a.png", name: "a.png" },
          { path: "/srv/b.png", name: "b.png" },
        ],
      }),
    });

    await expect.element(page.getByText("a.png")).toBeInTheDocument();
    await expect.element(page.getByText("b.png")).toBeInTheDocument();
    // Each seeded chip carries its own remove control.
    const removers = page.getByRole("button", { name: m.newtask_remove_image_aria() }).all();
    expect(removers.length).toBe(2);
    expect(
      page.getByRole("button", { name: m.newtask_preview_image_aria({ name: "a.png" }) }).query(),
    ).toBeNull();
  });

  it("renders no chips when initialImages is omitted", async () => {
    render(NewTask, { props: base() });
    expect(document.querySelector(".chip")).toBeNull();
  });

  it("removing a seeded chip drops it without mutating the others", async () => {
    render(NewTask, {
      props: base({
        initialImages: [
          { path: "/srv/a.png", name: "a.png" },
          { path: "/srv/b.png", name: "b.png" },
        ],
      }),
    });

    await page.getByRole("button", { name: m.newtask_remove_image_aria() }).first().click();

    expect(page.getByText("a.png").query()).toBeNull();
    await expect.element(page.getByText("b.png")).toBeInTheDocument();
  });
});

describe("NewTask provider-aware command picker", () => {
  it("selecting a Codex skill from $ inserts a mention and switches CLI", async () => {
    mockGetCommands.mockResolvedValue({
      commands: [slashCommand("codex-skill", ["codex"])],
    });
    render(NewTask, { props: base({ initialRepoPath: "/repo/codex-skill" }) });

    const promptField = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    promptField.value = "$cod";
    promptField.dispatchEvent(new Event("input", { bubbles: true }));
    await expect.element(page.getByText("$codex-skill")).toBeVisible();
    await page.getByText("$codex-skill").click();

    await expect.poll(() => promptField.value).toBe("$codex-skill ");
    expect(document.querySelector<HTMLSelectElement>("#nt-agent-provider")!.value).toBe("codex");
    await expect.element(page.getByText(m.newtask_provider_constraint_title())).toBeVisible();
    await expect.element(page.getByText("$codex-skill is only available in Codex.")).toBeVisible();
    await expect
      .element(
        page.getByText(
          "Shepherd switched to Codex and disabled incompatible engines while $codex-skill is in the prompt.",
        ),
      )
      .toBeVisible();
    const options = Array.from(
      document.querySelectorAll<HTMLOptionElement>("#nt-agent-provider option"),
    );
    expect(options.find((option) => option.value === "claude")?.disabled).toBe(true);
  });

  it("selecting a both-provider skill does not lock or explain the provider", async () => {
    mockGetCommands.mockResolvedValue({
      commands: [slashCommand("shared-skill", ["claude", "codex"])],
    });
    render(NewTask, { props: base({ initialRepoPath: "/repo/shared-skill" }) });

    const promptField = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    promptField.value = "$shared";
    promptField.dispatchEvent(new Event("input", { bubbles: true }));
    await expect.element(page.getByText("$shared-skill")).toBeVisible();
    await page.getByText("$shared-skill").click();

    await expect.poll(() => promptField.value).toBe("$shared-skill ");
    expect(document.querySelector<HTMLSelectElement>("#nt-agent-provider")!.value).toBe("codex");
    expect(page.getByText(m.newtask_provider_constraint_title()).query()).toBeNull();
    expect(page.getByText("$shared-skill is only available in Codex.").query()).toBeNull();
    const options = Array.from(
      document.querySelectorAll<HTMLOptionElement>("#nt-agent-provider option"),
    );
    expect(options.every((option) => !option.disabled)).toBe(true);
  });

  it("submitting with a constraint-incompatible engine shows the error and blocks the spawn", async () => {
    // Disarm the validity-correction effect: it flips an excluded provider back on the
    // next flush, so the submit-time guard is only reachable with it out of the way.
    mockNormalizeRunConfig.mockImplementation((i) => ({
      provider: i.provider,
      model: i.model,
      effort: i.effort,
    }));
    mockGetCommands.mockResolvedValue({
      commands: [slashCommand("codex-skill", ["codex"])],
    });
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: base({ onsubmit, initialRepoPath: "/repo/codex-skill" }) });

    const promptField = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    promptField.value = "$cod";
    promptField.dispatchEvent(new Event("input", { bubbles: true }));
    await expect.element(page.getByText("$codex-skill")).toBeVisible();
    await page.getByText("$codex-skill").click();
    await expect.poll(() => promptField.value).toBe("$codex-skill ");

    // The claude option is disabled for users; set it programmatically to hit the guard.
    const select = document.querySelector<HTMLSelectElement>("#nt-agent-provider")!;
    select.value = "claude";
    select.dispatchEvent(new Event("change", { bubbles: true }));

    const run = document.querySelector<HTMLButtonElement>("button.run")!;
    await expect.poll(() => run.disabled).toBe(false);
    run.click();

    await expect
      .element(
        page.getByText(
          m.newtask_provider_constraint_error({
            token: "$codex-skill",
            provider: m.agent_provider_codex(),
          }),
        ),
      )
      .toBeVisible();
    expect(onsubmit).not.toHaveBeenCalled();
  });

  it("renders the German callout and submit-error copy verbatim", async () => {
    overwriteGetLocale(() => "de");
    mockNormalizeRunConfig.mockImplementation((i) => ({
      provider: i.provider,
      model: i.model,
      effort: i.effort,
    }));
    mockGetCommands.mockResolvedValue({
      commands: [slashCommand("codex-skill", ["codex"])],
    });
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: base({ onsubmit, initialRepoPath: "/repo/codex-skill" }) });

    const promptField = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    promptField.value = "$cod";
    promptField.dispatchEvent(new Event("input", { bubbles: true }));
    await expect.element(page.getByText("$codex-skill")).toBeVisible();
    await page.getByText("$codex-skill").click();
    await expect.poll(() => promptField.value).toBe("$codex-skill ");

    // Pin the actual German prose so a catalog regression surfaces here.
    await expect.element(page.getByText("Engine-Verfügbarkeit")).toBeVisible();
    await expect.element(page.getByText("$codex-skill ist nur in Codex verfügbar.")).toBeVisible();
    await expect
      .element(
        page.getByText(
          "Shepherd hat auf Codex umgestellt und inkompatible Engines deaktiviert, solange $codex-skill im Prompt steht.",
        ),
      )
      .toBeVisible();

    const select = document.querySelector<HTMLSelectElement>("#nt-agent-provider")!;
    select.value = "claude";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    const run = document.querySelector<HTMLButtonElement>("button.run")!;
    await expect.poll(() => run.disabled).toBe(false);
    run.click();

    await expect
      .element(
        page.getByText(
          "$codex-skill erfordert Codex. Entferne es aus dem Prompt oder wechsle die Engine.",
        ),
      )
      .toBeVisible();
    expect(onsubmit).not.toHaveBeenCalled();
  });
});

describe("NewTask task attachments", () => {
  async function upload(files: File[]) {
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: files, configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await expect.poll(() => mockUploadFile.mock.calls.length).toBe(files.length);
  }

  function mockObjectUrls() {
    let next = 0;
    createObjectUrlSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation(() => `blob:attachment-preview-${++next}`);
    revokeObjectUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  }

  function pickFiles(files: File[]) {
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: files, configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function dropFiles(files: File[]) {
    const transfer = new DataTransfer();
    for (const file of files) transfer.items.add(file);
    document
      .querySelector<HTMLFormElement>("form.card")!
      .dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }),
      );
  }

  function pasteFiles(files: File[]) {
    const transfer = new DataTransfer();
    for (const file of files) transfer.items.add(file);
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: transfer });
    window.dispatchEvent(event);
  }

  it("renders the toolbar attach button with the keyboard paste-image hint as its title", async () => {
    mockPointer(false);
    render(NewTask, { props: base({ initialRepoPath: "/repo/attachments" }) });

    await expect.element(page.getByPlaceholder(m.newtask_prompt_placeholder())).toBeInTheDocument();
    const attach = document.querySelector<HTMLButtonElement>(".toolbar .tool-btn")!;
    expect(attach.getAttribute("aria-label")).toBe(m.newtask_attach_aria());
    expect(attach.title).toBe(m.newtask_drop_hint_keyboard({ shortcut: "Ctrl+V" }));
    // Paperclip glyph + visible word, so "you can add something here" is readable rather
    // than inferred from a bare arrow (the ↥ this replaced).
    expect(attach.querySelector("svg")).toBeTruthy();
    expect(attach.textContent).toContain(m.newtask_attach_label());
    expect(attach.textContent).not.toContain("↥");
  });

  it("uses the short touch hint in coarse pointer contexts", async () => {
    mockPointer(true);
    render(NewTask, { props: base({ initialRepoPath: "/repo/attachments" }) });

    await expect
      .poll(() => document.querySelector<HTMLButtonElement>(".toolbar .tool-btn"))
      .toBeTruthy();
    const attach = document.querySelector<HTMLButtonElement>(".toolbar .tool-btn")!;
    expect(attach.title).toBe(m.newtask_drop_hint());
  });

  it("keeps the German in-field toolbar inside a mobile-width sheet", async () => {
    await page.viewport(390, 800);
    overwriteGetLocale(() => "de");
    mockPointer(false);
    render(NewTask, { props: base({ initialRepoPath: "/repo/attachments" }) });

    await expect.poll(() => document.querySelector<HTMLElement>(".toolbar")).toBeTruthy();
    const row = document.querySelector<HTMLElement>(".toolbar")!;
    expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
  });

  it.each(["drop", "paste"] as const)(
    "serializes a second %s batch and blocks Run until both batches finish",
    async (source) => {
      const pending: Array<ReturnType<typeof deferred<string>>> = [];
      mockUploadFile.mockImplementation(() => {
        const request = deferred<string>();
        pending.push(request);
        return request.promise;
      });
      const onsubmit = vi.fn().mockResolvedValue(undefined);
      render(NewTask, { props: base({ onsubmit, initialRepoPath: "/repo/upload-queue" }) });

      const prompt = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
      prompt.value = "use both files";
      prompt.dispatchEvent(new Event("input", { bubbles: true }));

      const first = new File(["first"], "first.mp4", { type: "video/mp4" });
      const second = new File(["second"], "second.png", { type: "image/png" });
      pickFiles([first]);
      await expect.poll(() => mockUploadFile.mock.calls.length).toBe(1);

      const attach = document.querySelector<HTMLButtonElement>(".toolbar .tool-btn")!;
      const run = () => document.querySelector<HTMLButtonElement>("button.run")!;
      expect(attach.disabled).toBe(true);
      expect(run().disabled).toBe(true);
      prompt.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
      );
      expect(onsubmit).not.toHaveBeenCalled();

      if (source === "drop") dropFiles([second]);
      else pasteFiles([second]);

      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mockUploadFile).toHaveBeenCalledTimes(1);
      expect(run().disabled).toBe(true);

      pending[0]!.resolve("/staged/first.mp4");
      await expect.poll(() => mockUploadFile.mock.calls.length).toBe(2);
      expect(mockUploadFile.mock.calls[1]![0]).toBe(second);
      expect(run().disabled).toBe(true);

      pending[1]!.resolve("/staged/second.png");
      await expect.poll(() => run().disabled).toBe(false);
      expect(attach.disabled).toBe(false);
      expect(onsubmit).not.toHaveBeenCalled();
    },
  );

  it("shows weighted batch progress, ETA, and the server-finishing state", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-24T12:00:00Z"));
    const pending: Array<ReturnType<typeof deferred<string>>> = [];
    mockUploadFile.mockImplementation(() => {
      const request = deferred<string>();
      pending.push(request);
      return request.promise;
    });
    render(NewTask, {
      props: base({ initialRepoPath: "/repo/upload-progress", holdLikely: true }),
    });

    pickFiles([
      new File([new Uint8Array(100)], "small.mp4", { type: "video/mp4" }),
      new File([new Uint8Array(300)], "large.mp4", { type: "video/mp4" }),
    ]);
    await expect.poll(() => mockUploadFile.mock.calls.length).toBe(1);
    const firstProgress = mockUploadFile.mock.calls[0]![2]!;

    vi.setSystemTime(new Date("2026-07-24T12:00:00.500Z"));
    firstProgress({ loaded: 50, total: 100, lengthComputable: true });
    await expect
      .element(page.getByText("File 1 of 2 · 13% · Estimating time remaining…"))
      .toBeVisible();
    // Only a phone browser suspends the tab; the desktop footer stays one line.
    expect(document.querySelector(".upload-keep-open")).toBeNull();
    const progress = document.querySelector<HTMLProgressElement>("progress.upload-progress")!;
    expect(progress.value).toBe(13);
    expect(progress.getAttribute("aria-label")).toBe("Attachment upload progress");

    vi.setSystemTime(new Date("2026-07-24T12:00:02Z"));
    firstProgress({ loaded: 100, total: 100, lengthComputable: true });
    await expect.element(page.getByText("File 1 of 2 · 25% · 00:06 remaining")).toBeVisible();

    pending[0]!.resolve("/staged/small.mp4");
    await expect.poll(() => mockUploadFile.mock.calls.length).toBe(2);
    const secondProgress = mockUploadFile.mock.calls[1]![2]!;
    vi.setSystemTime(new Date("2026-07-24T12:00:04Z"));
    secondProgress({ loaded: 150, total: 300, lengthComputable: true });
    await expect.element(page.getByText("File 2 of 2 · 63% · 00:03 remaining")).toBeVisible();

    secondProgress({ loaded: 299, total: 300, lengthComputable: true });
    await expect.element(page.getByText("File 2 of 2 · 99% · 00:01 remaining")).toBeVisible();
    expect(document.querySelector<HTMLButtonElement>("button.run")!.textContent).toContain(
      "Uploading · 99%",
    );

    secondProgress({ loaded: 300, total: 300, lengthComputable: true });
    await expect.element(page.getByText("File 2 of 2 · 100% · Finishing upload…")).toBeVisible();
    const uploadButtons = document.querySelectorAll<HTMLButtonElement>("button.run");
    expect(uploadButtons).toHaveLength(1);
    expect(uploadButtons[0]!.disabled).toBe(true);
    expect(uploadButtons[0]!.textContent).toContain("Finishing upload…");

    pending[1]!.resolve("/staged/large.mp4");
    await expect.poll(() => document.querySelector("progress.upload-progress")).toBeNull();
  });

  it("uses an indeterminate bar without a misleading percentage when byte length is unknown", async () => {
    const request = deferred<string>();
    mockUploadFile.mockReturnValue(request.promise);
    render(NewTask, { props: base({ initialRepoPath: "/repo/indeterminate-upload" }) });

    pickFiles([new File(["unknown"], "unknown.bin")]);
    await expect.poll(() => mockUploadFile.mock.calls.length).toBe(1);
    mockUploadFile.mock.calls[0]![2]!({ loaded: 4, total: 0, lengthComputable: false });

    const progress = () => document.querySelector<HTMLProgressElement>("progress.upload-progress")!;
    await expect.poll(() => progress().hasAttribute("value")).toBe(false);
    const summary = document.querySelector<HTMLElement>(".upload-summary")!;
    expect(summary.textContent).toContain("File 1 of 1");
    expect(summary.textContent).toContain(m.newtask_uploading());
    expect(summary.textContent).not.toContain("0%");
    expect(document.querySelector<HTMLButtonElement>("button.run")!.textContent).toContain(
      m.newtask_uploading(),
    );

    request.resolve("/staged/unknown.bin");
  });

  it("keeps upload progress and the disabled CTA visible in the mobile footer", async () => {
    await page.viewport(390, 800);
    const request = deferred<string>();
    mockUploadFile.mockReturnValue(request.promise);
    render(NewTask, { props: base({ initialRepoPath: "/repo/mobile-progress" }) });

    pickFiles([new File([new Uint8Array(100)], "mobile.mp4", { type: "video/mp4" })]);
    await expect.poll(() => mockUploadFile.mock.calls.length).toBe(1);
    mockUploadFile.mock.calls[0]![2]!({ loaded: 40, total: 100, lengthComputable: true });

    await expect
      .element(page.getByText("File 1 of 1 · 40% · Estimating time remaining…"))
      .toBeVisible();
    await expect.element(page.getByText(m.newtask_upload_keep_tab_open())).toBeVisible();
    const footer = document.querySelector<HTMLElement>(".cfoot")!;
    const run = document.querySelector<HTMLButtonElement>("button.run")!;
    expect(run.disabled).toBe(true);
    expect(run.textContent).toContain("Uploading · 40%");
    expect(footer.scrollWidth).toBeLessThanOrEqual(footer.clientWidth);

    request.resolve("/staged/mobile.mp4");
  });

  it("retries only the failed file and the files still queued behind it", async () => {
    let secondAttempts = 0;
    const retrySecond = deferred<string>();
    mockUploadFile.mockImplementation(async (file) => {
      if (file.name === "second.mov") {
        secondAttempts += 1;
        if (secondAttempts === 1) throw new Error("upload interrupted");
        if (secondAttempts === 2) return retrySecond.promise;
      }
      return `/staged/${file.name}`;
    });
    render(NewTask, { props: base({ initialRepoPath: "/repo/upload-retry" }) });

    pickFiles([
      new File(["first"], "first.mov", { type: "video/quicktime" }),
      new File(["second"], "second.mov", { type: "video/quicktime" }),
      new File(["third"], "third.mov", { type: "video/quicktime" }),
    ]);

    await expect.element(page.getByRole("button", { name: m.common_retry() })).toBeVisible();
    expect(mockUploadFile.mock.calls.map(([file]) => file.name)).toEqual([
      "first.mov",
      "second.mov",
    ]);

    await page.getByRole("button", { name: m.common_retry() }).click();
    await expect.poll(() => mockUploadFile.mock.calls.length).toBe(3);
    await expect
      .element(page.getByText("File 1 of 2 · 0% · Estimating time remaining…"))
      .toBeVisible();
    retrySecond.resolve("/staged/second.mov");
    await expect.poll(() => mockUploadFile.mock.calls.length).toBe(4);
    expect(mockUploadFile.mock.calls.map(([file]) => file.name)).toEqual([
      "first.mov",
      "second.mov",
      "second.mov",
      "third.mov",
    ]);
    expect(page.getByText("first.mov").all().length).toBe(1);
    await expect.element(page.getByText("third.mov")).toBeInTheDocument();
  });

  it("invalidates a Run click when an upload starts while repo config is settling", async () => {
    const config = deferred<RepoConfig>();
    mockGetRepoConfig.mockReturnValue(config.promise);
    mockUploadFile.mockResolvedValue("/staged/late.mp4");
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: base({ onsubmit, initialRepoPath: "/repo/upload-ensure-race" }) });

    const prompt = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    prompt.value = "use the late attachment";
    prompt.dispatchEvent(new Event("input", { bubbles: true }));
    const run = () => document.querySelector<HTMLButtonElement>("button.run")!;
    await expect.poll(() => run().disabled).toBe(false);
    run().click();

    pickFiles([new File(["late"], "late.mp4", { type: "video/mp4" })]);
    await expect.element(page.getByText("late.mp4")).toBeInTheDocument();
    config.resolve(confirmedRepoConfig());

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onsubmit).not.toHaveBeenCalled();
    await expect.poll(() => run().disabled).toBe(false);
    run().click();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ images: ["/staged/late.mp4"] });
  });

  it("uploads a non-image file, renders a chip, and submits its staged path", async () => {
    mockUploadFile.mockResolvedValue("/staged/notes.md");
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: base({ onsubmit, initialRepoPath: "/repo/attachments" }) });

    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["# Notes"], "notes.md", { type: "text/markdown" });
    const dt = new DataTransfer();
    dt.items.add(file);
    Object.defineProperty(input, "files", { value: dt.files, configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));

    await expect.poll(() => mockUploadFile.mock.calls.length).toBe(1);
    expect(mockUploadFile).toHaveBeenCalledWith(file, undefined, expect.any(Function));
    await expect.element(page.getByText("notes.md")).toBeInTheDocument();

    const promptField = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    promptField.value = "use the attached notes";
    promptField.dispatchEvent(new Event("input", { bubbles: true }));

    const run = document.querySelector<HTMLButtonElement>("button.run")!;
    await expect.poll(() => run.disabled).toBe(false);
    run.click();

    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({
      prompt: "use the attached notes",
      images: ["/staged/notes.md"],
    });
  });

  it("selects non-image files, uploads them, renders chips, and has no image-only accept", async () => {
    render(NewTask, { props: base() });

    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(input).not.toBeNull();
    expect(input.getAttribute("accept")).not.toBe("image/*");

    const files = [
      new File(["pdf"], "report.pdf", { type: "application/pdf" }),
      new File(["txt"], "notes.txt", { type: "text/plain" }),
      new File(["md"], "brief.md", { type: "" }),
    ];
    Object.defineProperty(input, "files", { value: files, configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));

    await expect.poll(() => mockUploadFile.mock.calls.length).toBe(3);
    expect(mockUploadFile.mock.calls.map(([file]) => file.name)).toEqual([
      "report.pdf",
      "notes.txt",
      "brief.md",
    ]);
    await expect.element(page.getByText("report.pdf")).toBeInTheDocument();
    await expect.element(page.getByText("notes.txt")).toBeInTheDocument();
    await expect.element(page.getByText("brief.md")).toBeInTheDocument();
  });

  it("drops non-image files, uploads them, and renders chips", async () => {
    render(NewTask, { props: base() });

    const form = document.querySelector<HTMLFormElement>("form.card")!;
    expect(form).not.toBeNull();
    const dt = new DataTransfer();
    dt.items.add(new File(["pdf"], "drop.pdf", { type: "application/pdf" }));
    dt.items.add(new File(["txt"], "drop.txt", { type: "text/plain" }));
    dt.items.add(new File(["md"], "drop.md", { type: "" }));

    form.dispatchEvent(
      new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }),
    );

    await expect.poll(() => mockUploadFile.mock.calls.length).toBe(3);
    expect(mockUploadFile.mock.calls.map(([file]) => file.name)).toEqual([
      "drop.pdf",
      "drop.txt",
      "drop.md",
    ]);
    await expect.element(page.getByText("drop.pdf")).toBeInTheDocument();
    await expect.element(page.getByText("drop.txt")).toBeInTheDocument();
    await expect.element(page.getByText("drop.md")).toBeInTheDocument();
  });

  it("previews only fresh image files and preserves the mixed attachment payload", async () => {
    mockObjectUrls();
    mockPointer(false);
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: base({ onsubmit, initialRepoPath: "/repo/attachments" }) });

    await upload([
      new File(["png"], "shot.png", { type: "image/png" }),
      new File(["notes"], "notes.txt", { type: "text/plain" }),
    ]);

    await expect
      .element(
        page.getByRole("button", { name: m.newtask_preview_image_aria({ name: "shot.png" }) }),
      )
      .toBeVisible();
    expect(
      page
        .getByRole("button", { name: m.newtask_preview_image_aria({ name: "notes.txt" }) })
        .query(),
    ).toBeNull();
    expect(page.getByText("notes.txt").element().closest("button")).toBeNull();

    const promptField = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    promptField.value = "use both attachments";
    promptField.dispatchEvent(new Event("input", { bubbles: true }));
    const run = document.querySelector<HTMLButtonElement>("button.run")!;
    await expect.poll(() => run.disabled).toBe(false);
    run.click();

    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({
      images: ["/staged/shot.png", "/staged/notes.txt"],
      attachmentNames: ["shot.png", "notes.txt"],
    });
  });

  it("opens an image preview on desktop hover and keyboard focus", async () => {
    mockObjectUrls();
    // A decodable image: the fake blob URL errors, and the hover delay leaves time for
    // onerror to swap the <img> for the "unavailable" text before we can look at it.
    const pixel =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    createObjectUrlSpy!.mockImplementation(() => pixel);
    mockPointer(false);
    render(NewTask, { props: base({ initialRepoPath: "/repo/attachments" }) });
    await upload([new File(["png"], "shot.png", { type: "image/png" })]);

    const trigger = page.getByRole("button", {
      name: m.newtask_preview_image_aria({ name: "shot.png" }),
    });
    await expect.element(trigger).toBeVisible();
    const triggerEl = trigger.element() as HTMLButtonElement;
    const previewOpen = () => !!document.querySelector(".attachment-preview:popover-open");
    // A pass-through sweep never opens the preview.
    triggerEl.dispatchEvent(
      new PointerEvent("pointerenter", { bubbles: true, pointerType: "mouse" }),
    );
    triggerEl.dispatchEvent(
      new PointerEvent("pointerleave", { bubbles: true, pointerType: "mouse" }),
    );
    await new Promise((r) => setTimeout(r, 650));
    expect(previewOpen()).toBe(false);

    // Resting opens it, but only after the hover-intent delay.
    triggerEl.dispatchEvent(
      new PointerEvent("pointerenter", { bubbles: true, pointerType: "mouse" }),
    );
    await new Promise((r) => setTimeout(r, 200));
    expect(previewOpen()).toBe(false);
    await expect.poll(previewOpen).toBe(true);
    expect(document.querySelector<HTMLImageElement>(".attachment-preview img")?.src).toBe(pixel);

    triggerEl.dispatchEvent(
      new PointerEvent("pointerleave", { bubbles: true, pointerType: "mouse" }),
    );
    await expect.poll(() => document.querySelector(".attachment-preview:popover-open")).toBeNull();

    triggerEl.focus();
    await expect
      .poll(() => document.querySelector(".attachment-preview:popover-open"))
      .not.toBeNull();
    triggerEl.blur();
    await expect.poll(() => document.querySelector(".attachment-preview:popover-open")).toBeNull();
  });

  it("toggles an image preview on touch and dismisses it outside", async () => {
    mockObjectUrls();
    mockPointer(true);
    render(NewTask, { props: base({ initialRepoPath: "/repo/attachments" }) });
    await upload([new File(["png"], "mobile.png", { type: "image/png" })]);

    const trigger = page.getByRole("button", {
      name: m.newtask_preview_image_aria({ name: "mobile.png" }),
    });
    await trigger.click();
    await expect
      .poll(() => document.querySelector(".attachment-preview:popover-open"))
      .not.toBeNull();
    await trigger.click();
    await expect.poll(() => document.querySelector(".attachment-preview:popover-open")).toBeNull();

    await trigger.click();
    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await expect.poll(() => document.querySelector(".attachment-preview:popover-open")).toBeNull();
  });

  it("dismisses an image preview on Escape, scroll, and resize", async () => {
    mockObjectUrls();
    mockPointer(true);
    render(NewTask, { props: base({ initialRepoPath: "/repo/attachments" }) });
    await upload([new File(["png"], "dismiss.png", { type: "image/png" })]);

    const trigger = page.getByRole("button", {
      name: m.newtask_preview_image_aria({ name: "dismiss.png" }),
    });
    const isOpen = () => document.querySelector(".attachment-preview:popover-open");

    await trigger.click();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await expect.poll(isOpen).toBeNull();

    await trigger.click();
    window.dispatchEvent(new Event("scroll"));
    await expect.poll(isOpen).toBeNull();

    await trigger.click();
    window.dispatchEvent(new Event("resize"));
    await expect.poll(isOpen).toBeNull();
  });

  it("revokes image preview URLs on attachment removal and dialog teardown", async () => {
    mockObjectUrls();
    const screen = await render(NewTask, {
      props: base({ initialRepoPath: "/repo/attachments" }),
    });
    await upload([
      new File(["a"], "a.png", { type: "image/png" }),
      new File(["b"], "b.png", { type: "image/png" }),
    ]);
    await expect.poll(() => createObjectUrlSpy?.mock.calls.length).toBe(2);

    await page.getByRole("button", { name: m.newtask_remove_image_aria() }).first().click();
    await expect.poll(() => revokeObjectUrlSpy?.mock.calls.length).toBe(1);
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith("blob:attachment-preview-1");

    await screen.unmount();
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith("blob:attachment-preview-2");
  });
});

describe("NewTask issue picker epic-parent rows", () => {
  function issue(number: number, title: string, labels: string[] = []): Issue {
    return {
      number,
      title,
      body: "",
      url: `https://example.com/i/${number}`,
      labels,
      createdAt: 0,
      assignees: [],
    };
  }

  it("renders the epic-parent row non-selectable and the normal row selectable", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [issue(30, "Epic parent", ["shepherd:active"]), issue(31, "Plain issue")],
      viewer: null,
    });
    mockGetEpics.mockResolvedValue({
      epics: [
        {
          parentIssueNumber: 30,
          parentTitle: "Epic parent",
          total: 2,
          merged: 1,
          status: "idle",
          source: "markdown",
        },
      ],
      subIssues: [],
    });

    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: "/repo" } });

    // Open the Issues tab in the picker, then wait for the rows to render.
    // exact: true avoids matching the "hide sub-issues" chip (accessible name contains "issues").
    await page.getByRole("button", { name: m.promptsources_issues_tab(), exact: true }).click();
    await expect.poll(() => document.querySelectorAll(".ps-body .issue-source-row").length).toBe(2);

    // The EPIC tag chip renders (exact match: "Epic parent" also contains "Epic").
    await expect
      .element(page.getByText(m.promptsources_epic_tag(), { exact: true }))
      .toBeInTheDocument();
    expect(document.querySelector(".source-epic-tag")?.textContent).toBe(
      m.promptsources_epic_tag(),
    );

    const rows = Array.from(document.querySelectorAll<HTMLElement>(".ps-body .issue-source-row"));
    const epicRow = rows.find((r) => r.textContent?.includes("Epic parent"))!;
    const plainRow = rows.find((r) => r.textContent?.includes("Plain issue"))!;

    // Epic-parent row is a non-interactive element marked aria-disabled, not a button.
    expect(epicRow.tagName).not.toBe("BUTTON");
    expect(epicRow.getAttribute("aria-disabled")).toBe("true");
    expect(epicRow.textContent).toContain(m.promptsources_epic_tag());

    // The epic row keeps the issue's normal label chips ALONGSIDE the EPIC tag:
    // the EPIC chip and the "shepherd:active" highlight chip both render.
    expect(epicRow.querySelector(".source-epic-tag")?.textContent).toBe(m.promptsources_epic_tag());
    const epicLabelChips = Array.from(epicRow.querySelectorAll<HTMLElement>(".issue-label-chip"));
    expect(epicLabelChips.map((c) => c.textContent?.trim())).toContain("shepherd:active");
    expect(epicLabelChips.some((c) => c.classList.contains("active"))).toBe(true);

    // Clicking it does NOT seed the prompt (no pick handler fires).
    const promptField = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    epicRow.click();
    expect(promptField.value).toBe("");

    // The normal row is a clickable button; picking it seeds the prompt template.
    expect(plainRow.tagName).toBe("BUTTON");
    expect((plainRow as HTMLButtonElement).disabled).toBe(false);
    plainRow.click();
    await expect.poll(() => promptField.value).toContain("#31");
  });
});

describe("NewTask plan-gate inheritance", () => {
  function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  // Migrated to the redesigned Guards toggles: selectors move to role="switch" +
  // aria-checked; the behavioral assertions are preserved verbatim.
  const planGateBox = planGateSwitch;
  const submitBtn = () => document.querySelector<HTMLButtonElement>("button.run")!;

  async function fillAndSubmit() {
    const promptField = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    promptField.value = "do the thing";
    promptField.dispatchEvent(new Event("input", { bubbles: true }));
    await expect.poll(() => submitBtn().disabled).toBe(false);
    submitBtn().click();
  }

  it("submits planGateEnabled:null when the box is untouched on a gate-ON repo", async () => {
    // unique repoPath per test: repoConfig store is a module singleton that caches by path
    const repoPath = "/repo/gate-on-untouched";
    mockGetRepoConfig.mockResolvedValue(repoConfig(true));
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: repoPath } });

    // box mirrors the gate-ON default once config settles
    await expect.poll(() => isOn(planGateBox())).toBe(true);
    await fillAndSubmit();

    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ planGateEnabled: null });
  });

  it("submits the explicit boolean once the user toggles the box", async () => {
    // gate-OFF repo, user ticks it ON → explicit true
    const repoPath = "/repo/toggle-on";
    mockGetRepoConfig.mockResolvedValue(repoConfig(false));
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: repoPath } });

    await expect.poll(() => planGateBox()?.disabled).toBe(false);
    planGateBox().click(); // toggles + pins planGateTouched
    await expect.poll(() => isOn(planGateBox())).toBe(true);
    await fillAndSubmit();

    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ planGateEnabled: true });
  });

  it("submits explicit false when the user unticks a gate-ON repo", async () => {
    const repoPath = "/repo/toggle-off";
    mockGetRepoConfig.mockResolvedValue(repoConfig(true));
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: repoPath } });

    await expect.poll(() => isOn(planGateBox())).toBe(true);
    planGateBox().click(); // untick → explicit false
    await expect.poll(() => isOn(planGateBox())).toBe(false);
    await fillAndSubmit();

    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ planGateEnabled: false });
  });

  it("disables the box until config settles, then re-enables", async () => {
    const repoPath = "/repo/settle-success";
    const d = deferred<RepoConfig>();
    mockGetRepoConfig.mockReturnValue(d.promise);
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: repoPath } });

    // in flight: disabled + loading hint (both gate + autopilot show it, so match the first)
    await expect.poll(() => planGateBox()?.disabled).toBe(true);
    await expect.element(page.getByText(m.common_loading()).first()).toBeInTheDocument();

    d.resolve(repoConfig(true));
    await expect.poll(() => planGateBox()?.disabled).toBe(false);
    expect(isOn(planGateBox())).toBe(true);
  });

  it("never wedges disabled when the config fetch fails", async () => {
    const repoPath = "/repo/settle-failure";
    const d = deferred<RepoConfig>();
    mockGetRepoConfig.mockReturnValue(d.promise);
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: repoPath } });

    await expect.poll(() => planGateBox()?.disabled).toBe(true);

    d.reject(new Error("boom"));
    // failure still settles → box re-enables (unchecked) and inherits via null
    await expect.poll(() => planGateBox()?.disabled).toBe(false);
    expect(isOn(planGateBox())).toBe(false);

    // A FAILED fetch leaves confirmed/rowExists unset. The submit gate must NOT treat that
    // as a new repo: it must spawn DIRECTLY (no confirm step) and must NOT seed (no PUT that
    // would clobber a deliberate planGate=off on an existing-but-unloaded repo).
    mockPutRepoConfig.mockResolvedValue({ ...repoConfig(false), automationConfirmed: true });
    await fillAndSubmit();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ planGateEnabled: null });
    // no confirm step, and crucially no seed PUT
    expect(document.querySelector(".ftac")).toBeNull();
    expect(mockPutRepoConfig).not.toHaveBeenCalled();
  });

  it("first-task confirm replays force from 'Submit anyway' (no silent downgrade to hold)", async () => {
    // Brand-new repo (unconfirmed, no row) that ALSO hits a likely usage hold. Clicking
    // "Submit anyway" (force=true) must keep force=true through the confirm step — not get
    // downgraded to force=false (which would silently become "Hold for reset").
    const repoPath = "/repo/force-through-confirm";
    mockGetRepoConfig.mockResolvedValue({
      ...repoConfig(false),
      automationConfirmed: false,
      automationRowExists: false,
    });
    mockPutRepoConfig.mockResolvedValue({ ...repoConfig(false), automationConfirmed: true });
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: repoPath, holdLikely: true } });

    const provider = document.querySelector<HTMLSelectElement>("#nt-agent-provider")!;
    provider.value = "claude";
    provider.dispatchEvent(new Event("change", { bubbles: true }));
    await expect.poll(() => provider.value).toBe("claude");

    const promptField = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    promptField.value = "do the thing";
    promptField.dispatchEvent(new Event("input", { bubbles: true }));

    const anyway = () => document.querySelector<HTMLButtonElement>("button.run-anyway")!;
    await expect.poll(() => anyway().disabled).toBe(false);
    anyway().click(); // submit(e, true)

    // first task on this repo → confirm step intercepts before spawning
    await expect.poll(() => document.querySelector(".ftac")).toBeTruthy();
    expect(onsubmit).not.toHaveBeenCalled();

    await page.getByRole("button", { name: m.firsttask_confirm_cta() }).click();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    // force must survive the confirm step
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ force: true });
  });
});

describe("NewTask execution effort (#3434)", () => {
  const execSelect = () => document.querySelector<HTMLSelectElement>("#nt-execution-effort");
  const submitBtn = () => document.querySelector<HTMLButtonElement>("button.run")!;

  async function fillAndSubmit() {
    const promptField = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    promptField.value = "do the thing";
    promptField.dispatchEvent(new Event("input", { bubbles: true }));
    await expect.poll(() => submitBtn().disabled).toBe(false);
    submitBtn().click();
  }

  it("is visible only with Plan Gate on, and submits null without it", async () => {
    mockGetRepoConfig.mockResolvedValue(repoConfig(false));
    const onsubmit = vi.fn();
    render(NewTask, {
      props: { onsubmit, initialRepoPath: "/repo/exec-off", defaultExecutionEffort: "low" },
    });
    await expect.poll(() => planGateSwitch()?.disabled).toBe(false);
    expect(execSelect()).toBeNull();

    planGateSwitch().click();
    await expect.poll(() => execSelect()).not.toBeNull();
    planGateSwitch().click();
    await expect.poll(() => execSelect()).toBeNull();

    await fillAndSubmit();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ executionEffort: null });
  });

  it("preselects the repo override over the global default and submits it", async () => {
    mockGetRepoConfig.mockResolvedValue({ ...repoConfig(true), defaultExecutionEffort: "low" });
    const onsubmit = vi.fn();
    render(NewTask, {
      props: { onsubmit, initialRepoPath: "/repo/exec-repo", defaultExecutionEffort: "high" },
    });
    await expect.poll(() => execSelect()?.value).toBe("low");
    await fillAndSubmit();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ executionEffort: "low" });
  });

  it("submits null for Same as planning and a picked tier once touched", async () => {
    mockGetRepoConfig.mockResolvedValue(repoConfig(true));
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: "/repo/exec-pick" } });
    await expect.poll(() => execSelect()?.value).toBe("default");
    execSelect()!.value = "medium";
    execSelect()!.dispatchEvent(new Event("change", { bubbles: true }));
    await fillAndSubmit();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ executionEffort: "medium" });
  });
});

describe("NewTask autopilot override", () => {
  const autopilotBox = autopilotSwitch;
  const submitBtn = () => document.querySelector<HTMLButtonElement>("button.run")!;

  async function fillAndSubmit() {
    const promptField = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    promptField.value = "do the thing";
    promptField.dispatchEvent(new Event("input", { bubbles: true }));
    await expect.poll(() => submitBtn().disabled).toBe(false);
    submitBtn().click();
  }

  it("submits autopilotEnabled:null when untouched (inherits the repo default)", async () => {
    const repoPath = "/repo/ap-untouched";
    mockGetRepoConfig.mockResolvedValue({ ...repoConfig(false), autopilotEnabled: true });
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: repoPath } });

    // box mirrors the autopilot-ON default once config settles
    await expect.poll(() => isOn(autopilotBox())).toBe(true);
    await fillAndSubmit();

    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ autopilotEnabled: null });
  });

  it("submits explicit false when the user unticks an autopilot-ON repo", async () => {
    const repoPath = "/repo/ap-opt-out";
    mockGetRepoConfig.mockResolvedValue({ ...repoConfig(false), autopilotEnabled: true });
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: repoPath } });

    await expect.poll(() => isOn(autopilotBox())).toBe(true);
    autopilotBox().click(); // untick → explicit opt-out for this task
    await expect.poll(() => isOn(autopilotBox())).toBe(false);
    await fillAndSubmit();

    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ autopilotEnabled: false });
  });

  it("shows the checkbox in relaunch mode and submits an explicit override", async () => {
    const repoPath = "/repo/ap-relaunch";
    mockGetRepoConfig.mockResolvedValue({ ...repoConfig(false), autopilotEnabled: true });
    const onsubmit = vi.fn();
    render(NewTask, { props: base({ onsubmit, relaunch: true, initialRepoPath: repoPath }) });

    // An untouched relaunch follows the destination repo's default.
    await expect.poll(() => isOn(autopilotBox())).toBe(true);
    autopilotBox().click();
    await expect.poll(() => isOn(autopilotBox())).toBe(false);
    await fillAndSubmit();

    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ autopilotEnabled: false });
  });
});

describe("NewTask research mode (segmented control)", () => {
  // The two research/epic checkboxes became the Mode segments; "checking Research"
  // = clicking the Research segment, "unchecking" = returning to Code. The
  // behavioral assertions (mutual exclusion, guard lock, sandbox reset, payload)
  // are preserved verbatim.
  const researchSeg = () => segButton(m.newtask_mode_research());
  const codeSeg = () => segButton(m.newtask_mode_code());
  const planGateBox = planGateSwitch;
  const autopilotBox = autopilotSwitch;
  const autonomousOption = () =>
    document.querySelector<HTMLOptionElement>('#nt-sandbox option[value="autonomous"]')!;
  const sandboxSelect = () => document.querySelector<HTMLSelectElement>("#nt-sandbox")!;
  const submitBtn = () => document.querySelector<HTMLButtonElement>("button.run")!;

  async function fillAndSubmit() {
    const promptField = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    promptField.value = "do the thing";
    promptField.dispatchEvent(new Event("input", { bubbles: true }));
    await expect.poll(() => submitBtn().disabled).toBe(false);
    submitBtn().click();
  }

  it("renders the Mode segments with Code active", async () => {
    render(NewTask, { props: base() });
    await expect.poll(() => researchSeg()).toBeTruthy();
    expect(segActive(m.newtask_mode_research())).toBe(false);
    expect(segActive(m.newtask_mode_code())).toBe(true);
  });

  it("swaps the prompt placeholder to match the selected mode", async () => {
    render(NewTask, { props: base({ initialRepoPath: "/repo/mode-placeholders" }) });
    const placeholder = () =>
      document.querySelector<HTMLTextAreaElement>("#nt-prompt")!.placeholder;
    await expect.poll(() => segButton(m.newtask_mode_bootstrap())).toBeTruthy();
    expect(placeholder()).toBe(m.newtask_prompt_placeholder());

    for (const [seg, expected] of [
      [m.newtask_mode_research(), m.newtask_prompt_placeholder_research()],
      [m.newtask_mode_epic(), m.newtask_prompt_placeholder_epic()],
      [m.newtask_mode_plain(), m.newtask_prompt_placeholder_plain()],
      [m.newtask_mode_bootstrap(), m.newtask_prompt_placeholder_bootstrap()],
      [m.newtask_mode_code(), m.newtask_prompt_placeholder()],
    ]) {
      segButton(seg).click();
      await expect.poll(placeholder).toBe(expected);
    }
  });

  it("toggling Research on clears plan-gate and submits it off", async () => {
    const repoPath = "/repo/research-clears-plangate";
    mockGetRepoConfig.mockResolvedValue(repoConfig(true));
    const onsubmit = vi.fn();
    render(NewTask, { props: base({ onsubmit, initialRepoPath: repoPath }) });

    // wait for plan-gate to reflect repo default
    await expect.poll(() => isOn(planGateBox())).toBe(true);

    researchSeg().click();
    await expect.poll(() => segActive(m.newtask_mode_research())).toBe(true);
    // The switch is gone with the block, so the cleared value only shows in the payload.
    await expect.poll(() => planGateBox()).toBeUndefined();
    await fillAndSubmit();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ planGateEnabled: false });
  });

  it("toggling Research on clears Autopilot and submits it off", async () => {
    const repoPath = "/repo/research-clears-autopilot";
    mockGetRepoConfig.mockResolvedValue({ ...repoConfig(false), autopilotEnabled: true });
    const onsubmit = vi.fn();
    render(NewTask, { props: base({ onsubmit, initialRepoPath: repoPath }) });

    // box mirrors the autopilot-ON default once config settles
    await expect.poll(() => isOn(autopilotBox())).toBe(true);

    researchSeg().click();
    await expect.poll(() => segActive(m.newtask_mode_research())).toBe(true);
    await expect.poll(() => autopilotBox()).toBeUndefined();
    await fillAndSubmit();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ autopilotEnabled: false });
  });

  it("keeps Autopilot unchecked after a repo switch (touched pin survives)", async () => {
    const repoA: RepoEntry = {
      name: "alpha",
      path: "/repo/ap-switch-a",
      display: "alpha",
      realPath: "/repo/ap-switch-a",
    };
    const repoB: RepoEntry = {
      name: "bravo",
      path: "/repo/ap-switch-b",
      display: "bravo",
      realPath: "/repo/ap-switch-b",
    };
    mockListRepos.mockResolvedValue({ repos: [repoA, repoB], recentWindowDays: 30 });
    // both repos report autopilot ON
    mockGetRepoConfig.mockResolvedValue({ ...repoConfig(false), autopilotEnabled: true });
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: repoA.path } });

    await expect.poll(() => isOn(autopilotBox())).toBe(true);

    researchSeg().click();
    await expect.poll(() => segActive(m.newtask_mode_research())).toBe(true);
    await expect.poll(() => isOn(autopilotBox())).toBe(false);

    // switch to repo B via the RepoSelect combobox
    const trigger = document.querySelector<HTMLButtonElement>(".rs-trigger")!;
    trigger.click();
    await expect
      .poll(() =>
        Array.from(document.querySelectorAll<HTMLLIElement>('[role="option"]')).find((el) =>
          el.textContent?.includes(repoB.name),
        ),
      )
      .toBeTruthy();
    const optB = Array.from(document.querySelectorAll<HTMLLIElement>('[role="option"]')).find(
      (el) => el.textContent?.includes(repoB.name),
    )!;
    optB.click();

    // with autopilotTouched pinned, the re-seed $effect must NOT flip it back on
    await expect.poll(() => segActive(m.newtask_mode_research())).toBe(true);

    // backstop: submit carries explicit false (not null) — proves the touched pin held
    await fillAndSubmit();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ autopilotEnabled: false, research: true });
  });

  it("removes plan-gate and Autopilot while Research is on, brings them back on Code", async () => {
    render(NewTask, { props: base() });
    await expect.poll(() => researchSeg()).toBeTruthy();

    // Research on → the whole block goes, heading included (nothing to wonder about)
    expect(guardsGroup()).toBeTruthy();
    researchSeg().click();
    await expect.poll(() => segActive(m.newtask_mode_research())).toBe(true);
    await expect.poll(() => guardsGroup()).toBeUndefined();
    expect(planGateBox()).toBeUndefined();
    expect(autopilotBox()).toBeUndefined();

    // back to Code → the block returns, enabled (values stay pinned off — checkbox parity)
    codeSeg().click();
    await expect.poll(() => segActive(m.newtask_mode_code())).toBe(true);
    await expect.poll(() => guardsGroup()).toBeTruthy();
    await expect.poll(() => planGateBox()?.disabled).toBe(false);
    await expect.poll(() => autopilotBox()?.disabled).toBe(false);
  });

  it("disables the autonomous sandbox option when Research is on", async () => {
    render(NewTask, { props: base() });
    await expect.poll(() => researchSeg()).toBeTruthy();

    expect(autonomousOption().disabled).toBe(false);
    researchSeg().click();
    await expect.poll(() => segActive(m.newtask_mode_research())).toBe(true);
    await expect.poll(() => autonomousOption().disabled).toBe(true);
  });

  it("resets autonomous sandbox to default when Research is toggled on", async () => {
    render(NewTask, { props: base() });
    await expect.poll(() => sandboxSelect()).toBeTruthy();

    // pick autonomous first
    sandboxSelect().value = "autonomous";
    sandboxSelect().dispatchEvent(new Event("change", { bubbles: true }));
    await expect.poll(() => sandboxSelect().value).toBe("autonomous");

    // switch to research → sandbox should reset
    researchSeg().click();
    await expect.poll(() => segActive(m.newtask_mode_research())).toBe(true);
    await expect.poll(() => sandboxSelect().value).toBe("default");
  });

  it("submits research:true when Research is checked", async () => {
    const captured = vi.fn();
    render(NewTask, {
      props: base({ onsubmit: captured, initialRepoPath: "/repo/research-submit" }),
    });
    await expect.poll(() => researchSeg()).toBeTruthy();

    researchSeg().click();
    await fillAndSubmit();

    await expect.poll(() => captured.mock.calls.length).toBe(1);
    expect(captured.mock.calls[0]![0]).toMatchObject({ research: true });
  });

  it("submits research:false by default", async () => {
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: "/repo/research-default" } });
    await expect.poll(() => submitBtn()).toBeTruthy();

    await fillAndSubmit();

    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ research: false });
  });
});

describe("NewTask repo shortcuts", () => {
  // Three repos in list order: alpha, bravo, charlie.
  // bravo has the highest recentAgentCount → recents[0]
  // charlie has lower count but a more recent lastUsedAt → recents[1]
  // alpha has no recent activity → excluded from recents entirely
  // So recentRepos order is: bravo, charlie (only 2 have positive counts).
  // Note charlie is list-index 2 but recents-index 1 — proves the digit jump
  // reads the recents ranking, not the list order.
  const repoA: RepoEntry = {
    name: "alpha",
    path: "/repo/alpha",
    display: "alpha",
    realPath: "/repo/alpha",
  };
  const repoB: RepoEntry = {
    name: "bravo",
    path: "/repo/bravo",
    display: "bravo",
    realPath: "/repo/bravo",
    recentAgentCount: 5,
    lastUsedAt: 1000,
  };
  const repoC: RepoEntry = {
    name: "charlie",
    path: "/repo/charlie",
    display: "charlie",
    realPath: "/repo/charlie",
    recentAgentCount: 2,
    lastUsedAt: 2000,
  };
  const repos = [repoA, repoB, repoC];

  function triggerLabel() {
    return document.querySelector<HTMLElement>(".rs-trigger b")?.textContent ?? null;
  }

  function press(code: string, opts: KeyboardEventInit = {}) {
    const ta = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    ta.focus();
    ta.dispatchEvent(
      new KeyboardEvent("keydown", {
        code,
        altKey: true,
        bubbles: true,
        cancelable: true,
        ...opts,
      }),
    );
  }

  beforeEach(() => {
    mockListRepos.mockResolvedValue({ repos, recentWindowDays: 30 });
  });

  it("Alt+] advances to the next repo; wraps from last to first", async () => {
    // start at alpha (index 0); ] → bravo (index 1)
    render(NewTask, { props: base({ initialRepoPath: repoA.path }) });
    await expect.poll(() => triggerLabel()).toBe(repoA.name);

    press("BracketRight");
    await expect.poll(() => triggerLabel()).toBe(repoB.name);

    // advance to charlie (index 2)
    press("BracketRight");
    await expect.poll(() => triggerLabel()).toBe(repoC.name);

    // wrap from last → first
    press("BracketRight");
    await expect.poll(() => triggerLabel()).toBe(repoA.name);
  });

  it("Alt+[ moves to the previous repo; wraps from first to last", async () => {
    // start at alpha (index 0); [ → wrap to charlie (index 2)
    render(NewTask, { props: base({ initialRepoPath: repoA.path }) });
    await expect.poll(() => triggerLabel()).toBe(repoA.name);

    press("BracketLeft");
    await expect.poll(() => triggerLabel()).toBe(repoC.name);

    // previous from charlie → bravo
    press("BracketLeft");
    await expect.poll(() => triggerLabel()).toBe(repoB.name);
  });

  // ⌥1/⌥2/⌥3 used to jump to recent repos. They now switch the MODE, per the
  // keymap registry (#lib/keymap/newTask.ts). ⌥[ / ⌥] and ⌥R still cover repo
  // switching, so only the digit tier moved.
  it("Alt+2 switches to research mode and leaves the repo alone", async () => {
    render(NewTask, { props: base({ initialRepoPath: repoA.path }) });
    await expect.poll(() => triggerLabel()).toBe(repoA.name);

    press("Digit2");
    await expect.poll(() => segActive("Research")).toBe(true);
    expect(triggerLabel()).toBe(repoA.name);
  });

  it("Alt+3 switches to epic mode", async () => {
    render(NewTask, { props: base({ initialRepoPath: repoA.path }) });
    await expect.poll(() => triggerLabel()).toBe(repoA.name);

    press("Digit3");
    await expect.poll(() => segActive("Epic")).toBe(true);
  });

  it("Alt+R opens the picker and focuses the filter input", async () => {
    render(NewTask, { props: base({ initialRepoPath: repoA.path }) });
    await expect.poll(() => triggerLabel()).toBe(repoA.name);

    press("KeyR");
    await expect.poll(() => document.querySelector(".rs-panel")).toBeTruthy();
    await expect
      .poll(() => document.activeElement === document.querySelector(".rs-filter"))
      .toBe(true);
  });

  it("Enter after filtering a repo closes the picker and focuses the prompt", async () => {
    render(NewTask, { props: base({ initialRepoPath: repoA.path }) });
    await expect.poll(() => triggerLabel()).toBe(repoA.name);

    press("KeyR");
    await expect.poll(() => document.querySelector(".rs-filter")).toBeTruthy();
    const filter = document.querySelector<HTMLInputElement>(".rs-filter")!;
    await expect.poll(() => document.activeElement).toBe(filter);

    filter.value = "char";
    filter.dispatchEvent(new Event("input", { bubbles: true }));
    await expect
      .poll(
        () =>
          document.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')?.textContent,
      )
      .toContain(repoC.name);

    filter.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );

    await expect.poll(() => triggerLabel()).toBe(repoC.name);
    await expect.poll(() => document.querySelector(".rs-panel")).toBeFalsy();
    expect(document.activeElement).toBe(document.querySelector("#nt-prompt"));
  });

  it("Escape in open picker closes dropdown but not the modal, refocuses prompt", async () => {
    const onclose = vi.fn();
    render(NewTask, { props: base({ initialRepoPath: repoA.path, onclose }) });
    await expect.poll(() => triggerLabel()).toBe(repoA.name);

    // Open the picker via Alt+R
    press("KeyR");
    await expect.poll(() => document.querySelector(".rs-panel")).toBeTruthy();

    // Dispatch Escape from inside .rs-root (mirroring real focus on the filter input)
    const filter = document.querySelector<HTMLInputElement>(".rs-filter")!;
    filter.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );

    // Dropdown closes
    await expect.poll(() => document.querySelector(".rs-panel")).toBeFalsy();
    // Modal stays mounted (onclose did NOT fire)
    expect(document.querySelector("#nt-prompt")).toBeTruthy();
    expect(onclose).not.toHaveBeenCalled();
    // Prompt is refocused
    expect(document.activeElement).toBe(document.querySelector("#nt-prompt"));
  });

  it("bare ] without Alt does NOT change the selected repo", async () => {
    render(NewTask, { props: base({ initialRepoPath: repoA.path }) });
    await expect.poll(() => triggerLabel()).toBe(repoA.name);

    // fire without altKey
    press("BracketRight", { altKey: false });
    // label must remain unchanged
    expect(triggerLabel()).toBe(repoA.name);
  });
});

describe("NewTask upstream status hint", () => {
  it("renders behind hint when branch is behind origin and not diverged", async () => {
    mockBranchStatus.mockResolvedValue({
      behind: 4,
      ahead: 0,
      diverged: false,
      hasUpstream: true,
      localExists: true,
    });
    render(NewTask, { props: base({ initialRepoPath: "/repo/upstream-behind" }) });
    // The effect debounces 300ms then resolves; poll until the hint appears
    await expect
      .poll(() => document.querySelector(".nt-upstream")?.textContent, { timeout: 2000 })
      .toContain("4");
    expect(document.querySelector(".nt-upstream-warn")).toBeNull();
  });

  it("renders diverged hint (with warn styling) when branch has diverged", async () => {
    mockBranchStatus.mockResolvedValue({
      behind: 2,
      ahead: 3,
      diverged: true,
      hasUpstream: true,
      localExists: true,
    });
    render(NewTask, { props: base({ initialRepoPath: "/repo/upstream-diverged" }) });
    await expect
      .poll(() => document.querySelector(".nt-upstream-warn")?.textContent, { timeout: 2000 })
      .toBeTruthy();
    const hint = document.querySelector(".nt-upstream-warn")!;
    expect(hint.textContent).toContain("2");
    expect(hint.textContent).toContain("3");
  });

  it("renders nothing when branch is up to date (behind:0, diverged:false)", async () => {
    mockBranchStatus.mockResolvedValue({
      behind: 0,
      ahead: 0,
      diverged: false,
      hasUpstream: true,
      localExists: true,
    });
    render(NewTask, { props: base({ initialRepoPath: "/repo/upstream-utd" }) });
    // Give the debounce time to fire and resolve
    await new Promise((r) => setTimeout(r, 600));
    expect(document.querySelector(".nt-upstream")).toBeNull();
  });

  it("blocks an unborn base branch and repairs it with an initial commit", async () => {
    mockListBranches
      .mockResolvedValueOnce({ current: null, branches: [], default: null })
      .mockResolvedValue({ current: "main", branches: ["main"], default: null });
    mockBranchStatus
      .mockResolvedValueOnce({
        behind: 0,
        ahead: 0,
        diverged: false,
        hasUpstream: false,
        localExists: false,
      })
      .mockResolvedValue({
        behind: 0,
        ahead: 0,
        diverged: false,
        hasUpstream: false,
        localExists: true,
      });
    mockInitEmptyCommit.mockResolvedValue({ branch: "main" });
    const onsubmit = vi.fn();
    render(NewTask, { props: base({ initialRepoPath: "/repo/unborn", onsubmit }) });

    await expect
      .poll(() => document.querySelector(".nt-base-repair")?.textContent, { timeout: 2000 })
      .toContain("initial commit");
    const run = document.querySelector<HTMLButtonElement>("button.run")!;
    expect(run.disabled).toBe(true);

    document.querySelector<HTMLButtonElement>(".nt-base-repair button")!.click();
    await expect.poll(() => mockInitEmptyCommit.mock.calls.length).toBe(1);
    expect(mockInitEmptyCommit).toHaveBeenCalledWith("/repo/unborn", "main");
    await expect.poll(() => document.querySelector(".nt-base-repair")).toBeNull();

    // The CTA stays disabled until the prompt is non-empty (readiness rule) — the
    // base_missing blocker itself is cleared, which typing proves:
    const promptField = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    promptField.value = "do the thing";
    promptField.dispatchEvent(new Event("input", { bubbles: true }));
    await expect.poll(() => run.disabled).toBe(false);
    run.click();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
  });
});

describe("NewTask base branch default", () => {
  const submitBtn = () => document.querySelector<HTMLButtonElement>("button.run")!;
  const baseSelect = () => document.querySelector<HTMLSelectElement>("#nt-base")!;

  async function fillAndSubmit() {
    const promptField = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    promptField.value = "do the thing";
    promptField.dispatchEvent(new Event("input", { bubbles: true }));
    await expect.poll(() => submitBtn().disabled).toBe(false);
    submitBtn().click();
  }

  // Regression: the base must prefer the repo default branch (origin/HEAD) over the
  // currently-checked-out branch. flowagent sits on `main` but defaults to `dev`; basing
  // on `main` is what made the plan reviewer ground on a stale branch (TASK-581).
  it("preselects the repo default branch over the current checkout", async () => {
    mockListBranches.mockResolvedValue({
      current: "main",
      branches: ["main", "dev"],
      default: "dev",
    });
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: "/repo/default-pref" } });

    await expect.poll(() => baseSelect().value).toBe("dev");
    await fillAndSubmit();

    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ baseBranch: "dev" });
  });

  // The default branch (origin/HEAD) need not exist locally — surface it as an option so
  // the dropdown's shown value matches the submitted base (not a silently-mismatched first
  // option). Here `dev` is the default but only `main` exists locally.
  it("includes a non-local default branch as a selectable option", async () => {
    mockListBranches.mockResolvedValue({
      current: "main",
      branches: ["main"],
      default: "dev",
    });
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: "/repo/nonlocal-default" } });

    await expect.poll(() => baseSelect().value).toBe("dev");
    const options = Array.from(baseSelect().options).map((o) => o.value);
    expect(options).toContain("dev");
    await fillAndSubmit();

    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ baseBranch: "dev" });
  });
});

describe("NewTask account-gated Mythos", () => {
  const modelSelect = () => document.querySelector<HTMLSelectElement>("#nt-model")!;
  const options = () => Array.from(modelSelect().options).map((o) => o.value);

  afterEach(() => {
    accountModels.mythosAvailable = false;
  });

  it("hides Mythos when the logged-in account lacks it", async () => {
    render(NewTask, { props: base() });
    expect(options()).not.toContain("claude-mythos-5-2");
  });

  it("offers Mythos 5.2 (not the retired 5.1 pin) when the logged-in account has it", async () => {
    accountModels.mythosAvailable = true;
    render(NewTask, { props: base() });
    expect(options()).toContain("claude-mythos-5-2");
    expect(options()).not.toContain("claude-mythos-5-1");
  });

  it("falls back from a Mythos initialModel to default when the account lacks it", async () => {
    render(NewTask, { props: base({ initialModel: "claude-mythos-5-2" }) });
    expect(modelSelect().value).toBe("default");
  });
});

describe("NewTask fableAvailable prop", () => {
  const modelSelect = () => document.querySelector<HTMLSelectElement>("#nt-model")!;

  it("hides the fable option and does not preselect it when fableAvailable=false", async () => {
    render(NewTask, { props: base({ fableAvailable: false }) });

    // fable option must not be present in the select
    const options = Array.from(modelSelect().options).map((o) => o.value);
    expect(options).not.toContain("fable");

    // selected value must not be "fable"
    expect(modelSelect().value).not.toBe("fable");
  });

  it("hides the PINNED Fable option too when fableAvailable=false", async () => {
    render(NewTask, { props: base({ fableAvailable: false }) });

    const options = Array.from(modelSelect().options).map((o) => o.value);
    expect(options).not.toContain("claude-fable-5-2");
    // Non-Fable pinned entries are unaffected by the flag.
    expect(options).toContain("claude-opus-5");
  });

  it("offers the pinned Fable option when fableAvailable=true", async () => {
    render(NewTask, { props: base({ fableAvailable: true }) });

    const options = Array.from(modelSelect().options).map((o) => o.value);
    expect(options).toContain("claude-fable-5-2");
    // 5.2 replaced the 5.1 pin in the picker.
    expect(options).not.toContain("claude-fable-5-1");
  });

  it("keeps a saved retired Fable 5.1 pin selected instead of dropping it", async () => {
    render(NewTask, { props: base({ initialModel: "claude-fable-5-1", fableAvailable: true }) });

    expect(modelSelect().value).toBe("claude-fable-5-1");
    const options = Array.from(modelSelect().options).map((o) => o.value);
    expect(options).toContain("claude-fable-5-1");
  });

  it("falls back from a pinned Fable initialModel to default when fableAvailable=false", async () => {
    render(NewTask, {
      props: base({ initialModel: "claude-fable-5-1", fableAvailable: false }),
    });

    expect(modelSelect().value).toBe("default");
  });

  it("shows the fable option when fableAvailable=true (default)", async () => {
    render(NewTask, { props: base({ fableAvailable: true }) });

    const options = Array.from(modelSelect().options).map((o) => o.value);
    expect(options).toContain("fable");
  });

  it("shows the fable option when fableAvailable is omitted (defaults to true)", async () => {
    render(NewTask, { props: base() });

    const options = Array.from(modelSelect().options).map((o) => o.value);
    expect(options).toContain("fable");
  });

  it("falls back from fable to default when initialModel=fable and fableAvailable=false", async () => {
    render(NewTask, { props: base({ initialModel: "fable", fableAvailable: false }) });

    expect(modelSelect().value).toBe("default");
  });

  it("shows the unavailability hint when fableAvailable=false", async () => {
    render(NewTask, { props: base({ fableAvailable: false }) });

    const hint = document.querySelector(".field .field-note");
    expect(hint?.textContent).toContain(m.newtask_fable_unavailable());
  });

  it("does not show the unavailability hint when fableAvailable=true", async () => {
    render(NewTask, { props: base({ fableAvailable: true }) });

    expect(document.querySelector(".field .field-note")).toBeNull();
  });
});

describe("NewTask repo coding CLI (#3441)", () => {
  const providerSelect = () => document.querySelector<HTMLSelectElement>("#nt-agent-provider")!;
  const modelSelect = () => document.querySelector<HTMLSelectElement>("#nt-model")!;
  const badge = () => document.querySelector(".repo-default-badge");
  const repo = (name: string): RepoEntry => ({
    name,
    path: `/repo/cli-${name}`,
    display: name,
    realPath: `/repo/cli-${name}`,
  });

  /** Repos whose config pins `cli` per path; anything unlisted inherits. */
  function reposWith(entries: [RepoEntry, "inherit" | "claude" | "codex"][]) {
    mockListRepos.mockResolvedValue({ repos: entries.map(([r]) => r), recentWindowDays: 30 });
    mockGetRepoConfig.mockImplementation(async (path: string) => ({
      ...repoConfig(false),
      agentProvider: entries.find(([r]) => r.path === path)?.[1] ?? "inherit",
    }));
  }

  async function switchTo(r: RepoEntry) {
    document.querySelector<HTMLButtonElement>(".rs-trigger")!.click();
    const option = () =>
      Array.from(document.querySelectorAll<HTMLLIElement>('[role="option"]')).find((el) =>
        el.textContent?.includes(r.name),
      );
    await expect.poll(option).toBeTruthy();
    option()!.click();
  }

  it("preselects the repo's own CLI, marks it, and submits it", async () => {
    const a = repo("pin-codex");
    reposWith([[a, "codex"]]);
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, {
      props: {
        onsubmit,
        initialRepoPath: a.path,
        defaultAgentProvider: "claude",
        defaultCodexModel: "gpt-5.4",
      },
    });
    await expect.poll(() => providerSelect().value).toBe("codex");
    await expect
      .poll(() => badge()?.textContent?.trim())
      .toBe(m.newtask_agent_provider_repo_default());
    await expect.poll(() => modelSelect().value).toBe("gpt-5.4");
    await fillPromptAndClickRun();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]?.[0]).toMatchObject({ agentProvider: "codex", model: "gpt-5.4" });
  });

  it("re-derives on a repo switch while untouched", async () => {
    const a = repo("switch-codex");
    const b = repo("switch-inherit");
    reposWith([
      [a, "codex"],
      [b, "inherit"],
    ]);
    render(NewTask, { props: base({ initialRepoPath: a.path, defaultAgentProvider: "claude" }) });
    await expect.poll(() => providerSelect().value).toBe("codex");
    await switchTo(b);
    await expect.poll(() => providerSelect().value).toBe("claude");
    expect(badge()).toBeNull(); // an inheriting repo marks nothing
  });

  it("keeps a hand-picked CLI across a repo switch", async () => {
    const a = repo("touched-a");
    const c = repo("touched-c");
    reposWith([
      [a, "codex"],
      [c, "codex"],
    ]);
    render(NewTask, { props: base({ initialRepoPath: a.path, defaultAgentProvider: "claude" }) });
    await expect.poll(() => providerSelect().value).toBe("codex");
    providerSelect().value = "claude";
    providerSelect().dispatchEvent(new Event("change", { bubbles: true }));
    await expect.poll(() => badge()).toBeNull();
    await switchTo(c);
    await expect.poll(() => mockGetRepoConfig.mock.calls.some(([p]) => p === c.path)).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(providerSelect().value).toBe("claude");
  });
});

describe("NewTask Codex model picker", () => {
  const providerSelect = () => document.querySelector<HTMLSelectElement>("#nt-agent-provider")!;
  const modelSelect = () => document.querySelector<HTMLSelectElement>("#nt-model")!;

  it("shows codex models and uses the configured Codex default", async () => {
    render(NewTask, {
      props: base({
        defaultAgentProvider: "codex",
        defaultModel: "opus",
        defaultCodexModel: "gpt-5.4",
      }),
    });

    await expect.poll(() => providerSelect().value).toBe("codex");
    await expect.poll(() => modelSelect().value).toBe("gpt-5.4");
    const options = Array.from(modelSelect().options).map((o) => o.value);
    expect(options).toContain("gpt-5.5");
    expect(options.slice(0, 12)).toEqual([
      "default",
      "gpt-6.3-astra",
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6.1-sol",
      "gpt-6.1-terra",
      "gpt-5.6-sol",
      "gpt-6-astra",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
    ]);
    expect(options).not.toContain("gpt-5.6");
    expect(options).not.toContain("opus");
    expect(modelSelect().disabled).toBe(false);
  });

  it("loads commands with the active codex provider", async () => {
    const repoPath = "/repo/codex-commands";
    render(NewTask, {
      props: base({ initialRepoPath: repoPath, defaultAgentProvider: "codex" }),
    });

    await expect
      .poll(() => mockGetCommands.mock.calls.some((call) => call[1]?.provider === "codex"))
      .toBe(true);
  });

  it("switching CLI restores each configured default", async () => {
    render(NewTask, {
      props: base({
        defaultAgentProvider: "claude",
        defaultModel: "opus",
        defaultCodexModel: "gpt-5.4",
      }),
    });

    await expect.poll(() => modelSelect().value).toBe("opus");
    providerSelect().value = "codex";
    providerSelect().dispatchEvent(new Event("change", { bubbles: true }));
    await expect.poll(() => modelSelect().value).toBe("gpt-5.4");
    providerSelect().value = "claude";
    providerSelect().dispatchEvent(new Event("change", { bubbles: true }));
    await expect.poll(() => modelSelect().value).toBe("opus");
  });

  it("opens with the default engine's own effort", async () => {
    render(NewTask, {
      props: base({
        defaultAgentProvider: "codex",
        defaultCodexModel: "gpt-6.1-sol",
        defaultEffort: "high",
        defaultCodexEffort: "xhigh",
      }),
    });
    const effort = () => document.querySelector<HTMLSelectElement>("#nt-effort")!;
    await expect.poll(() => modelSelect().value).toBe("gpt-6.1-sol");
    await expect.poll(() => effort().value).toBe("xhigh");
  });

  it("switching CLI preselects each engine's default effort, even after a manual pick", async () => {
    render(NewTask, {
      props: base({
        defaultAgentProvider: "claude",
        defaultModel: "opus",
        defaultCodexModel: "gpt-6.1-sol",
        defaultEffort: "high",
        defaultClaudeEffort: "inherit",
        defaultCodexEffort: "xhigh",
      }),
    });
    const effort = () => document.querySelector<HTMLSelectElement>("#nt-effort")!;
    const pickProvider = (p: string) => {
      providerSelect().value = p;
      providerSelect().dispatchEvent(new Event("change", { bubbles: true }));
    };
    // Claude follows the global effort; Codex has its own.
    await expect.poll(() => effort().value).toBe("high");
    pickProvider("codex");
    await expect.poll(() => modelSelect().value).toBe("gpt-6.1-sol");
    await expect.poll(() => effort().value).toBe("xhigh");

    effort().value = "low";
    effort().dispatchEvent(new Event("change", { bubbles: true }));
    await expect.poll(() => effort().value).toBe("low");

    pickProvider("claude");
    await expect.poll(() => effort().value).toBe("high");
    pickProvider("codex");
    await expect.poll(() => effort().value).toBe("xhigh");
  });

  it("preserves supported effort on model changes and resets only unsupported tiers", async () => {
    render(NewTask, {
      props: base({
        defaultAgentProvider: "codex",
        defaultCodexModel: "gpt-6-astra",
        initialEffort: "ultra",
      }),
    });
    const effort = () => document.querySelector<HTMLSelectElement>("#nt-effort")!;
    await expect.poll(() => effort().value).toBe("ultra");
    for (const nextModel of ["gpt-6.1-sol", "gpt-6-sol", "gpt-5.6-sol", "gpt-5.6-terra"]) {
      modelSelect().value = nextModel;
      modelSelect().dispatchEvent(new Event("change", { bubbles: true }));
      await expect.poll(() => effort().value).toBe("ultra");
    }
    modelSelect().value = "gpt-6-luna";
    modelSelect().dispatchEvent(new Event("change", { bubbles: true }));
    await expect.poll(() => effort().value).toBe("default");
    effort().value = "max";
    effort().dispatchEvent(new Event("change", { bubbles: true }));
    await expect.poll(() => effort().value).toBe("max");
  });

  it.each([
    ["gpt-6.1-sol", "ultra"],
    ["gpt-6.1-terra", "ultra"],
    ["gpt-6-astra", "ultra"],
    ["gpt-6-sol", "ultra"],
    ["gpt-6-luna", "max"],
  ])("submits the selected %s model and %s effort", async (model, effort) => {
    const repoPath = "/repo/codex-model";
    mockGetRepoConfig.mockResolvedValue(confirmedRepoConfig());
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, {
      props: { onsubmit, initialRepoPath: repoPath, defaultAgentProvider: "codex" },
    });

    await expect.poll(() => Array.from(modelSelect().options).map((o) => o.value)).toContain(model);
    modelSelect().value = model;
    modelSelect().dispatchEvent(new Event("change", { bubbles: true }));

    const effortSelect = document.querySelector<HTMLSelectElement>("#nt-effort")!;
    await expect.poll(() => Array.from(effortSelect.options).map((o) => o.value)).toContain(effort);
    effortSelect.value = effort;
    effortSelect.dispatchEvent(new Event("change", { bubbles: true }));
    await fillPromptAndClickRun();

    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]?.[0]).toMatchObject({
      agentProvider: "codex",
      model,
      effort,
    });
  });

  it("ignores an incompatible repo override and submits the configured Codex default", async () => {
    const repoPath = "/repo/codex-repo-override";
    mockGetRepoConfig.mockResolvedValue({ ...confirmedRepoConfig(), defaultModel: "opus" });
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, {
      props: {
        onsubmit,
        initialRepoPath: repoPath,
        defaultAgentProvider: "codex",
        defaultModel: "sonnet",
        defaultCodexModel: "gpt-5.4",
      },
    });

    await expect.poll(() => modelSelect().value).toBe("gpt-5.4");
    await fillPromptAndClickRun();

    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]?.[0]).toMatchObject({
      agentProvider: "codex",
      model: "gpt-5.4",
    });
  });
});

// ── Helpers shared by the confirm-step test suites ──────────────────────────

/** A RepoConfigResponse for unconfirmed brand-new repos (no row yet). */
function unconfirmedNewRepoConfig(): RepoConfig & {
  automationConfirmed: boolean;
  automationRowExists: boolean;
} {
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
    automationConfirmed: false,
    automationRowExists: false,
  };
}

/** A RepoConfigResponse for repos that have a row but haven't confirmed yet. */
function unconfirmedExistingRepoConfig(): RepoConfig & {
  automationConfirmed: boolean;
  automationRowExists: boolean;
} {
  return { ...unconfirmedNewRepoConfig(), automationRowExists: true };
}

/** A RepoConfigResponse for confirmed repos. */
function confirmedRepoConfig(): RepoConfig & {
  automationConfirmed: boolean;
  automationRowExists: boolean;
} {
  return { ...unconfirmedNewRepoConfig(), automationConfirmed: true, automationRowExists: true };
}

async function fillPromptAndClickRun() {
  const promptField = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
  promptField.value = "do the thing";
  promptField.dispatchEvent(new Event("input", { bubbles: true }));
  // Wait for the run button to be enabled (prompt filled)
  const runBtn = () => document.querySelector<HTMLButtonElement>("button.run");
  await expect.poll(() => runBtn()?.disabled).toBe(false);
  runBtn()!.click();
}

describe("NewTask first-task confirm step", () => {
  it("usage hold keeps the operator's Claude default and offers a manual handoff", async () => {
    const repoPath = "/repo/hold-keeps-claude";
    mockGetRepoConfig.mockResolvedValue(confirmedRepoConfig());
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    // Default CLI is Claude; a usage hold must NOT silently switch it to Codex.
    render(NewTask, { props: { onsubmit, initialRepoPath: repoPath, holdLikely: true } });

    const provider = () => document.querySelector<HTMLSelectElement>("#nt-agent-provider")!;
    await expect.poll(() => provider().value).toBe("claude");
    // Held → the dual Hold-for-reset / Submit-anyway buttons offer the handoff
    // without hijacking the selected CLI.
    await expect.poll(() => document.querySelector("button.run-hold")).toBeTruthy();
    expect(document.querySelector("button.run-anyway")).toBeTruthy();

    // The Codex hold note only appears once the operator picks Codex by hand.
    provider().value = "codex";
    provider().dispatchEvent(new Event("change", { bubbles: true }));
    await expect.poll(() => provider().value).toBe("codex");
    // The full Codex notes (incl. the hold note) live behind the one-line alpha
    // caution's "details" expander in the redesign.
    await expect
      .poll(() => document.querySelector<HTMLButtonElement>(".alpha-details"))
      .toBeTruthy();
    document.querySelector<HTMLButtonElement>(".alpha-details")!.click();
    await expect
      .element(page.getByText(m.newtask_agent_provider_codex_suggested_for_hold()))
      .toBeInTheDocument();
  });

  it("plan-gate stays available (live, not forced off) across Codex↔Claude flips — TASK-413", async () => {
    const repoPath = "/repo/codex-restore";
    // Repo defaults both automation toggles ON.
    mockGetRepoConfig.mockResolvedValue({
      ...confirmedRepoConfig(),
      planGateEnabled: true,
      autopilotEnabled: true,
    });
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: { onsubmit, initialRepoPath: repoPath } });

    const provider = () => document.querySelector<HTMLSelectElement>("#nt-agent-provider")!;
    const planGateBox = planGateSwitch;
    const autopilotBox = autopilotSwitch;

    // Seeded ON from the repo default.
    await expect.poll(() => isOn(planGateBox())).toBe(true);
    await expect.poll(() => isOn(autopilotBox())).toBe(true);

    // Codex: plan-gate is now available (live + enabled, not forced off); autopilot too.
    provider().value = "codex";
    provider().dispatchEvent(new Event("change", { bubbles: true }));
    await expect.poll(() => planGateBox()?.disabled).toBe(false);
    expect(isOn(planGateBox())).toBe(true);
    await expect.poll(() => isOn(autopilotBox())).toBe(true);
    expect(autopilotBox().disabled).toBe(false);

    // Back to Claude → unchanged, still on/enabled.
    provider().value = "claude";
    provider().dispatchEvent(new Event("change", { bubbles: true }));
    await expect.poll(() => isOn(planGateBox())).toBe(true);
    await expect.poll(() => isOn(autopilotBox())).toBe(true);
    expect(planGateBox().disabled).toBe(false);
    expect(autopilotBox().disabled).toBe(false);
  });

  it("a manual plan-gate override survives a Codex round-trip and the box stays live — TASK-413", async () => {
    const repoPath = "/repo/codex-preserve-override";
    // Repo defaults both automation toggles OFF.
    mockGetRepoConfig.mockResolvedValue(confirmedRepoConfig());
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: { onsubmit, initialRepoPath: repoPath } });

    const provider = () => document.querySelector<HTMLSelectElement>("#nt-agent-provider")!;
    const planGateBox = planGateSwitch;
    const autopilotBox = autopilotSwitch;

    // Settle, then manually turn BOTH on — differs from the repo default.
    await expect.poll(() => planGateBox()?.disabled).toBe(false);
    planGateBox().click();
    autopilotBox().click();
    await expect.poll(() => isOn(planGateBox())).toBe(true);
    await expect.poll(() => isOn(autopilotBox())).toBe(true);

    // Codex: plan-gate stays ON and the box stays live (no forced-off display anymore); autopilot too.
    provider().value = "codex";
    provider().dispatchEvent(new Event("change", { bubbles: true }));
    await expect.poll(() => isOn(planGateBox())).toBe(true);
    expect(planGateBox().disabled).toBe(false);
    await expect.poll(() => isOn(autopilotBox())).toBe(true);
    expect(autopilotBox().disabled).toBe(false);

    // Back to Claude → the manual override is intact.
    provider().value = "claude";
    provider().dispatchEvent(new Event("change", { bubbles: true }));
    await expect.poll(() => isOn(planGateBox())).toBe(true);
    await expect.poll(() => isOn(autopilotBox())).toBe(true);
  });

  it("confirmed repo: Run calls onsubmit directly, no confirm step shown", async () => {
    const repoPath = "/repo/ftac-confirmed";
    mockGetRepoConfig.mockResolvedValue(confirmedRepoConfig());
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: { onsubmit, initialRepoPath: repoPath } });

    // Wait for config to settle (plan-gate box becomes enabled)
    await expect.poll(() => planGateSwitch()).toBeTruthy();

    await fillPromptAndClickRun();

    // Confirm step must NOT appear
    expect(document.querySelector(".ftac")).toBeNull();
    // onsubmit must have been called
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
  });

  it("unconfirmed brand-new repo: Run shows confirm step, does NOT call onsubmit, calls seedNewRepoDefaults", async () => {
    const repoPath = "/repo/ftac-new-unconfirmed";
    mockGetRepoConfig.mockResolvedValue(unconfirmedNewRepoConfig());
    // putRepoConfig is called by seedNewRepoDefaults
    mockPutRepoConfig.mockResolvedValue(unconfirmedNewRepoConfig());
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: { onsubmit, initialRepoPath: repoPath } });

    await expect.poll(() => planGateSwitch()).toBeTruthy();
    await fillPromptAndClickRun();

    // Confirm step appears
    await expect.poll(() => document.querySelector(".ftac")).toBeTruthy();
    // onsubmit must NOT have been called
    expect(onsubmit).not.toHaveBeenCalled();
    // putRepoConfig was called for seedNewRepoDefaults (new-repo automation posture)
    await expect.poll(() => mockPutRepoConfig.mock.calls.length).toBeGreaterThanOrEqual(1);
    const seedCall = mockPutRepoConfig.mock.calls.find((c) => c[1]?.planGateEnabled === true);
    expect(seedCall?.[1]).toEqual({
      planGateEnabled: true,
      autoAddressEnabled: true,
      autopilotEnabled: true,
      buildQueueEnabled: true,
    });
  });

  it("invalidates the first Run click when an upload starts while defaults are being seeded", async () => {
    const repoPath = "/repo/ftac-seed-upload-race";
    mockGetRepoConfig.mockResolvedValue(unconfirmedNewRepoConfig());
    const seed = deferred<
      RepoConfig & { automationConfirmed: boolean; automationRowExists: boolean }
    >();
    mockPutRepoConfig.mockReturnValueOnce(seed.promise);
    mockUploadFile.mockResolvedValue("/staged/during-seed.mp4");
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: { onsubmit, initialRepoPath: repoPath } });

    await expect.poll(() => planGateSwitch()).toBeTruthy();
    await fillPromptAndClickRun();
    await expect.poll(() => mockPutRepoConfig.mock.calls.length).toBe(1);

    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", {
      value: [new File(["late"], "during-seed.mp4", { type: "video/mp4" })],
      configurable: true,
    });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await expect.element(page.getByText("during-seed.mp4")).toBeInTheDocument();

    seed.resolve({ ...unconfirmedExistingRepoConfig(), planGateEnabled: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.querySelector(".ftac")).toBeNull();
    expect(onsubmit).not.toHaveBeenCalled();

    document.querySelector<HTMLButtonElement>("button.run")!.click();
    await expect.poll(() => document.querySelector(".ftac")).toBeTruthy();
    expect(mockPutRepoConfig).toHaveBeenCalledTimes(1);
    expect(onsubmit).not.toHaveBeenCalled();
  });

  it("unconfirmed brand-new repo + Codex: skips Claude automation confirm and submits", async () => {
    const repoPath = "/repo/ftac-codex-unconfirmed";
    mockGetRepoConfig.mockResolvedValue(unconfirmedNewRepoConfig());
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, {
      props: { onsubmit, initialRepoPath: repoPath, defaultAgentProvider: "codex" },
    });

    await expect.poll(() => planGateSwitch()).toBeTruthy();
    await fillPromptAndClickRun();

    expect(document.querySelector(".ftac")).toBeNull();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(mockPutRepoConfig).not.toHaveBeenCalled();
    expect(onsubmit.mock.calls[0]?.[0]?.agentProvider).toBe("codex");
  });

  it("unconfirmed but row exists: confirm step appears, seedNewRepoDefaults NOT called", async () => {
    const repoPath = "/repo/ftac-existing-unconfirmed";
    mockGetRepoConfig.mockResolvedValue(unconfirmedExistingRepoConfig());
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: { onsubmit, initialRepoPath: repoPath } });

    await expect.poll(() => planGateSwitch()).toBeTruthy();
    await fillPromptAndClickRun();

    // Confirm step appears
    await expect.poll(() => document.querySelector(".ftac")).toBeTruthy();
    // putRepoConfig must NOT have been called (no seed)
    expect(mockPutRepoConfig).not.toHaveBeenCalled();
    expect(onsubmit).not.toHaveBeenCalled();
  });

  it("Confirm: calls confirmAutomation (putRepoConfig with automationConfirmed:true) then onsubmit", async () => {
    const repoPath = "/repo/ftac-confirm-action";
    mockGetRepoConfig.mockResolvedValue(unconfirmedNewRepoConfig());
    // seed call
    mockPutRepoConfig.mockResolvedValueOnce(unconfirmedNewRepoConfig());
    // confirm call
    mockPutRepoConfig.mockResolvedValueOnce(confirmedRepoConfig());
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: { onsubmit, initialRepoPath: repoPath } });

    await expect.poll(() => planGateSwitch()).toBeTruthy();
    await fillPromptAndClickRun();

    // Wait for confirm step
    await expect.poll(() => document.querySelector(".ftac")).toBeTruthy();

    // Click Confirm
    const confirmBtn = page.getByRole("button", { name: m.firsttask_confirm_cta() });
    await confirmBtn.click();

    // onsubmit must have been called
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    // putRepoConfig was called with automationConfirmed: true
    const confirmCall = mockPutRepoConfig.mock.calls.find(
      (c) => c[1]?.automationConfirmed === true,
    );
    expect(confirmCall).toBeTruthy();
  });

  it("invalidates confirmation when an upload starts before confirmAutomation settles", async () => {
    const repoPath = "/repo/ftac-upload-race";
    mockGetRepoConfig.mockResolvedValue(unconfirmedNewRepoConfig());
    mockPutRepoConfig.mockResolvedValueOnce(unconfirmedNewRepoConfig());
    const confirmation = deferred<
      RepoConfig & { automationConfirmed: boolean; automationRowExists: boolean }
    >();
    mockPutRepoConfig.mockReturnValueOnce(confirmation.promise);
    const upload = deferred<string>();
    mockUploadFile.mockReturnValue(upload.promise);
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: { onsubmit, initialRepoPath: repoPath } });

    await expect.poll(() => planGateSwitch()).toBeTruthy();
    await fillPromptAndClickRun();
    await expect.poll(() => document.querySelector(".ftac")).toBeTruthy();

    document.querySelector<HTMLButtonElement>(".ftac button.primary")!.click();
    await expect.poll(() => mockPutRepoConfig.mock.calls.length).toBe(2);

    const transfer = new DataTransfer();
    transfer.items.add(new File(["late"], "confirm-late.mp4", { type: "video/mp4" }));
    document
      .querySelector<HTMLFormElement>("form.card")!
      .dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }),
      );
    await expect.poll(() => mockUploadFile.mock.calls.length).toBe(1);

    confirmation.resolve(confirmedRepoConfig());
    await expect.poll(() => document.querySelector(".ftac")).toBeNull();
    expect(onsubmit).not.toHaveBeenCalled();

    upload.resolve("/staged/confirm-late.mp4");
    await expect.element(page.getByText("confirm-late.mp4")).toBeInTheDocument();
    const run = document.querySelector<HTMLButtonElement>("button.run")!;
    await expect.poll(() => run.disabled).toBe(false);
    run.click();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({
      images: ["/staged/confirm-late.mp4"],
    });
  });

  it("Cancel: hides confirm step and does NOT call onsubmit", async () => {
    const repoPath = "/repo/ftac-cancel";
    mockGetRepoConfig.mockResolvedValue(unconfirmedNewRepoConfig());
    mockPutRepoConfig.mockResolvedValue(unconfirmedNewRepoConfig());
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: repoPath } });

    await expect.poll(() => planGateSwitch()).toBeTruthy();
    await fillPromptAndClickRun();

    // Wait for confirm step
    await expect.poll(() => document.querySelector(".ftac")).toBeTruthy();

    // Click Cancel
    const cancelBtn = page.getByRole("button", { name: m.common_cancel() });
    await cancelBtn.click();

    // Confirm step is gone; back to form
    await expect.poll(() => document.querySelector(".ftac")).toBeFalsy();
    await expect.poll(() => document.querySelector("#nt-prompt")).toBeTruthy();
    expect(onsubmit).not.toHaveBeenCalled();
  });

  it("confirm PUT fails: onsubmit NOT called, confirm step still shown, error visible", async () => {
    const repoPath = "/repo/ftac-confirm-reject";
    mockGetRepoConfig.mockResolvedValue(unconfirmedNewRepoConfig());
    // seedNewRepoDefaults call (first put)
    mockPutRepoConfig.mockResolvedValueOnce(unconfirmedNewRepoConfig());
    // confirmAutomation call (second put) rejects
    mockPutRepoConfig.mockRejectedValueOnce(new Error("network error"));
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: repoPath } });

    await expect.poll(() => planGateSwitch()).toBeTruthy();
    await fillPromptAndClickRun();

    // Confirm step appears
    await expect.poll(() => document.querySelector(".ftac")).toBeTruthy();

    // Click Confirm — the PUT will reject
    const confirmBtn = page.getByRole("button", { name: m.firsttask_confirm_cta() });
    await confirmBtn.click();

    // onsubmit must NOT have been called
    expect(onsubmit).not.toHaveBeenCalled();
    // Confirm step must still be shown
    await expect.poll(() => document.querySelector(".ftac")).toBeTruthy();
    // Error must be visible inside the confirm step
    await expect.poll(() => document.querySelector(".ftac .err")).toBeTruthy();
    expect(document.querySelector(".ftac .err")?.textContent).toBeTruthy();
  });

  it("double-click Confirm spawns exactly once (re-entry guard)", async () => {
    const repoPath = "/repo/ftac-double-click";
    mockGetRepoConfig.mockResolvedValue(unconfirmedNewRepoConfig());
    // seedNewRepoDefaults
    mockPutRepoConfig.mockResolvedValueOnce(unconfirmedNewRepoConfig());

    // confirmAutomation: use a deferred promise so both clicks arrive before it resolves
    let resolveConfirm!: (
      v: RepoConfig & { automationConfirmed: boolean; automationRowExists: boolean },
    ) => void;
    const confirmPromise = new Promise<
      RepoConfig & { automationConfirmed: boolean; automationRowExists: boolean }
    >((res) => {
      resolveConfirm = res;
    });
    mockPutRepoConfig.mockReturnValueOnce(confirmPromise);

    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: { onsubmit, initialRepoPath: repoPath } });

    await expect.poll(() => planGateSwitch()).toBeTruthy();
    await fillPromptAndClickRun();

    // Confirm step must appear
    await expect.poll(() => document.querySelector(".ftac")).toBeTruthy();

    // Find the Confirm button by its text content (it has no aria-label — text node only)
    const confirmBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".ftac button"),
    ).find((b) => b.textContent?.trim() === m.firsttask_confirm_cta())!;
    // Click Confirm twice in rapid succession before the promise resolves
    confirmBtn.click();
    confirmBtn.click();

    // Now resolve the confirm promise
    resolveConfirm(confirmedRepoConfig());

    // onsubmit must be called at most once (not twice)
    await expect.poll(() => onsubmit.mock.calls.length, { timeout: 3000 }).toBe(1);
    expect(onsubmit.mock.calls.length).toBe(1);
  });

  it("settle race: ensure resolving to confirmed repo spawns directly with no spurious step", async () => {
    const repoPath = "/repo/ftac-settle-race";

    let resolveConfig!: (v: RepoConfig) => void;
    const configPromise = new Promise<RepoConfig>((res) => {
      resolveConfig = res;
    });
    mockGetRepoConfig.mockReturnValue(configPromise);

    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, { props: { onsubmit, initialRepoPath: repoPath } });

    // Fill prompt while config is still in flight
    const promptField = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    promptField.value = "do the thing";
    promptField.dispatchEvent(new Event("input", { bubbles: true }));

    // Click Run while config is still loading (submitting guard: not yet enabled, but
    // the submit() gate only checks prompt+repoPath+submitting, so we wait for the
    // store to settle via ensure() before it reads confirmed state — we resolve AFTER click)
    // We need to wait for the run button to NOT be disabled (prompt is filled).
    const runBtn = () => document.querySelector<HTMLButtonElement>("button.run");
    await expect.poll(() => runBtn()?.disabled).toBe(false);
    runBtn()!.click();

    // Before config settles — neither step is active yet (submit is awaiting ensure())
    // Now resolve with a confirmed config
    resolveConfig(confirmedRepoConfig());

    // Because ensure() awaited, reads happen AFTER it resolves → confirmed → spawn directly
    await expect.poll(() => onsubmit.mock.calls.length, { timeout: 3000 }).toBe(1);
    // Confirm step must NOT have appeared
    expect(document.querySelector(".ftac")).toBeNull();
  });
});

// ── FirstTaskAutomationConfirm component tests ──────────────────────────────

describe("FirstTaskAutomationConfirm", () => {
  it("renders title, intro with repo basename, and both buttons", async () => {
    const onconfirm = vi.fn();
    const oncancel = vi.fn();
    render(FirstTaskAutomationConfirm, {
      props: { active: true, repoPath: "/home/user/my-project", onconfirm, oncancel },
    });

    await expect.element(page.getByText(m.firsttask_confirm_title())).toBeInTheDocument();
    // intro interpolates the basename ("my-project")
    const intro = document.querySelector(".ftac-intro");
    expect(intro?.textContent).toContain("my-project");
    await expect
      .element(page.getByRole("button", { name: m.firsttask_confirm_cta() }))
      .toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: m.common_cancel() })).toBeInTheDocument();
  });

  it("Confirm button calls onconfirm", async () => {
    const onconfirm = vi.fn();
    const oncancel = vi.fn();
    render(FirstTaskAutomationConfirm, {
      props: { active: true, repoPath: "/repo/test", onconfirm, oncancel },
    });

    await page.getByRole("button", { name: m.firsttask_confirm_cta() }).click();
    expect(onconfirm).toHaveBeenCalledOnce();
    expect(oncancel).not.toHaveBeenCalled();
  });

  it("Cancel button calls oncancel", async () => {
    const onconfirm = vi.fn();
    const oncancel = vi.fn();
    render(FirstTaskAutomationConfirm, {
      props: { active: true, repoPath: "/repo/test", onconfirm, oncancel },
    });

    await page.getByRole("button", { name: m.common_cancel() }).click();
    expect(oncancel).toHaveBeenCalledOnce();
    expect(onconfirm).not.toHaveBeenCalled();
  });

  it("offers the autonomy level choice instead of every setting (#3445)", async () => {
    // a brand-new repo after seedNewRepoDefaults
    mockGetRepoConfig.mockResolvedValue({
      ...unconfirmedNewRepoConfig(),
      planGateEnabled: true,
      autoAddressEnabled: true,
      autopilotEnabled: true,
      buildQueueEnabled: true,
    });
    render(FirstTaskAutomationConfirm, {
      props: { active: true, repoPath: "/repo/ftac-levels", onconfirm: vi.fn(), oncancel: vi.fn() },
    });

    await expect
      .element(page.getByRole("radiogroup", { name: m.reposettings_autonomy_name() }))
      .toBeVisible();
    // the seeded posture is With review
    await expect
      .element(page.getByRole("radio", { name: m.reposettings_autonomy_review(), exact: true }))
      .toBeChecked();
    expect(document.querySelector(".ftac [role='switch']")).toBeNull();
    expect(document.querySelector(".ftac .stack-head")).toBeNull();
  });

  it("Confirm button is disabled when submitting=true", async () => {
    const onconfirm = vi.fn();
    const oncancel = vi.fn();
    render(FirstTaskAutomationConfirm, {
      props: { active: true, repoPath: "/repo/test", onconfirm, oncancel, submitting: true },
    });

    const confirmBtn = document.querySelector<HTMLButtonElement>(`button[disabled]`);
    expect(confirmBtn).toBeTruthy();
    expect(confirmBtn?.textContent?.trim()).toContain(m.firsttask_confirm_cta());
  });
});

describe("NewTask — hidden repos excluded from keyboard selection paths", () => {
  // The bold name in the repo picker's trigger reflects the currently-selected repo.
  const selectedRepo = () => document.querySelector(".rs-trigger b")?.textContent ?? "";

  // The repo Alt-tier shortcuts listen on the dialog <form> (keydown bubbles up from the
  // prompt textarea), keyed on physical e.code. Dispatch there to drive them in a test.
  function altChord(code: string) {
    document
      .querySelector("form")!
      .dispatchEvent(new KeyboardEvent("keydown", { code, altKey: true, bubbles: true }));
  }

  it("default selection skips a hidden repo even when it's the most-recently-used", async () => {
    const visible: RepoEntry = {
      name: "visible",
      path: "/repo/hh-default-visible",
      display: "visible",
      realPath: "/repo/hh-default-visible",
      lastUsedAt: 100,
    };
    const secret: RepoEntry = {
      name: "secret",
      path: "/repo/hh-default-secret",
      display: "secret",
      realPath: "/repo/hh-default-secret",
      lastUsedAt: 999, // most-recently-used, but hidden → must not be auto-selected
      hidden: true,
    };
    mockListRepos.mockResolvedValue({ repos: [secret, visible], recentWindowDays: 30 });
    render(NewTask, { props: base() });

    await expect.poll(() => selectedRepo()).toBe("visible");
  });

  it("Alt+] cycle steps over a hidden repo instead of surfacing it", async () => {
    const a: RepoEntry = {
      name: "aaa",
      path: "/repo/hh-cyc-a",
      display: "aaa",
      realPath: "/repo/hh-cyc-a",
    };
    const hidden: RepoEntry = {
      name: "hhh",
      path: "/repo/hh-cyc-hidden",
      display: "hhh",
      realPath: "/repo/hh-cyc-hidden",
      hidden: true,
    };
    const c: RepoEntry = {
      name: "ccc",
      path: "/repo/hh-cyc-c",
      display: "ccc",
      realPath: "/repo/hh-cyc-c",
    };
    mockListRepos.mockResolvedValue({ repos: [a, hidden, c], recentWindowDays: 30 });
    render(NewTask, { props: base({ initialRepoPath: a.path }) });

    await expect.poll(() => selectedRepo()).toBe("aaa");
    altChord("BracketRight");
    // The cycle skips the hidden "hhh" between aaa and ccc and lands on ccc.
    await expect.poll(() => selectedRepo()).toBe("ccc");
  });

  it("Alt+1 no longer moves the repo selection at all (it selects Code mode)", async () => {
    // Regression guard for the retired digit tier: the hidden-repo protection
    // that used to live here is still covered by the Alt+] cycle test above.
    const secret: RepoEntry = {
      name: "secret",
      path: "/repo/hh-dig-secret",
      display: "secret",
      realPath: "/repo/hh-dig-secret",
      recentAgentCount: 9,
      hidden: true,
    };
    const realtop: RepoEntry = {
      name: "realtop",
      path: "/repo/hh-dig-top",
      display: "realtop",
      realPath: "/repo/hh-dig-top",
      recentAgentCount: 5,
    };
    const other: RepoEntry = {
      name: "other",
      path: "/repo/hh-dig-other",
      display: "other",
      realPath: "/repo/hh-dig-other",
    };
    mockListRepos.mockResolvedValue({ repos: [secret, realtop, other], recentWindowDays: 30 });
    render(NewTask, { props: base({ initialRepoPath: other.path }) });

    await expect.poll(() => selectedRepo()).toBe("other");
    altChord("Digit1");
    await expect.poll(() => segActive("Code")).toBe(true);
    expect(selectedRepo()).toBe("other");
  });
  it("cycle from a hidden current repo enters the visible subset at its boundary", async () => {
    const vis1: RepoEntry = {
      name: "vis1",
      path: "/repo/hh-bnd-1",
      display: "vis1",
      realPath: "/repo/hh-bnd-1",
    };
    const hiddenCur: RepoEntry = {
      name: "hcur",
      path: "/repo/hh-bnd-hidden",
      display: "hcur",
      realPath: "/repo/hh-bnd-hidden",
      hidden: true,
    };
    const vis2: RepoEntry = {
      name: "vis2",
      path: "/repo/hh-bnd-2",
      display: "vis2",
      realPath: "/repo/hh-bnd-2",
    };
    mockListRepos.mockResolvedValue({ repos: [vis1, hiddenCur, vis2], recentWindowDays: 30 });
    // Seeded selection is the hidden repo (still shown in the trigger), so cur === -1 in
    // the visible subset [vis1, vis2].
    render(NewTask, { props: base({ initialRepoPath: hiddenCur.path }) });

    await expect.poll(() => selectedRepo()).toBe("hcur");
    // Forward enters at the FIRST visible repo (not the second).
    altChord("BracketRight");
    await expect.poll(() => selectedRepo()).toBe("vis1");
  });

  it("backward cycle from a hidden current repo enters at the last visible repo", async () => {
    const vis1: RepoEntry = {
      name: "vis1",
      path: "/repo/hh-bnd-b1",
      display: "vis1",
      realPath: "/repo/hh-bnd-b1",
    };
    const hiddenCur: RepoEntry = {
      name: "hcur",
      path: "/repo/hh-bnd-b-hidden",
      display: "hcur",
      realPath: "/repo/hh-bnd-b-hidden",
      hidden: true,
    };
    const vis2: RepoEntry = {
      name: "vis2",
      path: "/repo/hh-bnd-b2",
      display: "vis2",
      realPath: "/repo/hh-bnd-b2",
    };
    mockListRepos.mockResolvedValue({ repos: [vis1, hiddenCur, vis2], recentWindowDays: 30 });
    render(NewTask, { props: base({ initialRepoPath: hiddenCur.path }) });

    await expect.poll(() => selectedRepo()).toBe("hcur");
    // Backward enters at the LAST visible repo.
    altChord("BracketLeft");
    await expect.poll(() => selectedRepo()).toBe("vis2");
  });
});

describe("NewTask issue steer inject (context menu)", () => {
  const issueSteer: Steer = {
    id: "st1",
    label: "Fix it",
    text: "/fix please",
    inSteerBar: false,
    onIssues: true,
  };

  beforeEach(() => {
    steers.list = [issueSteer];
    mockListIssues.mockResolvedValue({
      slug: "o/r",
      webUrl: "https://gh/o/r",
      viewer: null,
      issues: [
        {
          number: 55,
          title: "Add widget",
          body: "the widget body",
          url: "https://gh/o/r/issues/55",
          labels: [],
          createdAt: 0,
          assignees: [],
          author: "bob",
        },
      ],
    });
  });
  afterEach(() => {
    steers.list = [];
  });

  // Right-click the (only) issue row and wait for the context menu to open. A mouse
  // pointerdown first pins lastPointerType away from "touch" so the contextmenu opens.
  async function openIssueMenu() {
    await page.getByRole("button", { name: m.promptsources_issues_tab(), exact: true }).click();
    await expect.poll(() => document.querySelectorAll(".ps-body .issue-source-row").length).toBe(1);
    const row = document.querySelector<HTMLElement>(".ps-body .issue-source-row")!;
    window.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse" }));
    row.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
    );
    await expect.poll(() => document.querySelector(".ctx-menu")).not.toBeNull();
  }

  it("picking a steer injects its text into an EMPTY prompt (no #N template) and does NOT spawn", async () => {
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: "/repo" } });
    await openIssueMenu();

    await page
      .getByRole("menuitem", { name: m.issuemenu_inject_aria({ label: "Fix it" }) })
      .click();

    const prompt = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    await expect.poll(() => prompt.value).toBe("/fix please");
    // Injected, not launched.
    expect(onsubmit).not.toHaveBeenCalled();
    // The issue got attached as a reference (rides out-of-band, not dumped in the prompt).
    await expect
      .poll(() => document.querySelector(".issue-ref-link")?.textContent?.trim())
      .toBe("#55 Add widget");
  });

  it("picking a steer APPENDS its text to a non-empty prompt", async () => {
    render(NewTask, {
      props: { onsubmit: vi.fn(), initialRepoPath: "/repo", initialPrompt: "draft" },
    });
    await openIssueMenu();

    await page
      .getByRole("menuitem", { name: m.issuemenu_inject_aria({ label: "Fix it" }) })
      .click();

    const prompt = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    await expect.poll(() => prompt.value).toBe("draft\n/fix please");
  });

  it("Show details closes the menu and opens the details popover with the issue body", async () => {
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo" } });
    await openIssueMenu();

    await page.getByRole("menuitem", { name: m.issuemenu_details() }).click();

    await expect.poll(() => document.querySelector(".ctx-menu")).toBeNull();
    const pop = await vi.waitFor(() => {
      const el = document.querySelector(".issue-details");
      if (!el) throw new Error("popover not yet open");
      return el;
    });
    expect(pop.textContent).toContain("the widget body");
  });

  it("Open on GitHub opens the forge URL in a new tab (no spawn)", async () => {
    const onsubmit = vi.fn();
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    render(NewTask, { props: { onsubmit, initialRepoPath: "/repo" } });
    await openIssueMenu();

    await page.getByRole("menuitem", { name: m.ctxmenu_open_github() }).click();

    expect(openSpy).toHaveBeenCalledWith("https://gh/o/r/issues/55", "_blank", "noopener");
    expect(onsubmit).not.toHaveBeenCalled();
    openSpy.mockRestore();
  });
});

describe("NewTask assigned-to-others notice (#1694)", () => {
  const attachedIssue = (assignees: string[]): Issue => ({
    number: 77,
    title: "Fix the thing",
    body: "",
    url: "https://gh/o/r/issues/77",
    labels: [],
    createdAt: 0,
    assignees,
  });

  const notice = () => document.querySelector(".issue-assigned-notice");

  it("shows the soft notice for an attached issue assigned to someone else", async () => {
    // Cache + listIssues agree on the viewer (PromptSources warms the cache to the same
    // value, so its async write can't clobber the seed).
    viewerCache.set("/repo-notice", "octocat");
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [],
      viewer: "octocat",
    });
    render(NewTask, {
      props: base({
        initialRepoPath: "/repo-notice",
        initialIssue: attachedIssue(["someone-else"]),
      }),
    });

    await expect.poll(() => notice()).toBeTruthy();
    expect(notice()!.textContent).toContain(m.issuerow_assigned_notice({ who: "someone-else" }));
  });

  it("shows no notice for the viewer's own assigned issue", async () => {
    viewerCache.set("/repo-own", "octocat");
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [],
      viewer: "octocat",
    });
    render(NewTask, {
      props: base({ initialRepoPath: "/repo-own", initialIssue: attachedIssue(["octocat"]) }),
    });

    // The attachment renders; the notice must not (it's mine, not someone else's).
    await expect.poll(() => document.querySelector(".issue-ref-link")).toBeTruthy();
    expect(notice()).toBeNull();
  });

  it("shows no notice when the viewer is unknown (cache cold → fail closed)", async () => {
    // No viewerCache seed and listIssues returns a null viewer → assignedOthers is [].
    mockListIssues.mockResolvedValue({ slug: null, webUrl: null, issues: [], viewer: null });
    render(NewTask, {
      props: base({ initialRepoPath: "/repo-cold", initialIssue: attachedIssue(["someone-else"]) }),
    });

    await expect.poll(() => document.querySelector(".issue-ref-link")).toBeTruthy();
    expect(notice()).toBeNull();
  });
});

describe("NewTask open-blocker notice (#2622)", () => {
  const attachedIssue = (blockedBy?: number[]): Issue => ({
    number: 78,
    title: "Epic child",
    body: "",
    url: "https://gh/o/r/issues/78",
    labels: [],
    createdAt: 0,
    assignees: [],
    blockedBy,
  });
  const notice = () => document.querySelector(".issue-blocked-notice");

  it("warns that an attached issue still waits on open blockers", async () => {
    mockListIssues.mockResolvedValue({ slug: null, webUrl: null, issues: [], viewer: null });
    render(NewTask, {
      props: base({ initialRepoPath: "/repo-blocked", initialIssue: attachedIssue([21, 22]) }),
    });

    await expect.poll(() => notice()).toBeTruthy();
    expect(notice()!.textContent).toContain(m.newtask_issue_blocked_notice({ deps: "#21, #22" }));
  });

  it("shows no notice without open blockers", async () => {
    mockListIssues.mockResolvedValue({ slug: null, webUrl: null, issues: [], viewer: null });
    render(NewTask, {
      props: base({ initialRepoPath: "/repo-free", initialIssue: attachedIssue([]) }),
    });

    await expect.poll(() => document.querySelector(".issue-ref-link")).toBeTruthy();
    expect(notice()).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Redesign integration coverage (cross-component wiring + payload + geometry).
// Component-level behavior lives in the focused suites (InstrumentToggle,
// EngineCapacityLine, MobileEngineSheet); unit rules live in readiness/run-config/
// issue-trigger/issue-data tests.
// ─────────────────────────────────────────────────────────────────────────────

function typePrompt(text: string) {
  const el = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
  el.value = text;
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function pressCmdEnter(target?: HTMLElement) {
  (target ?? document.querySelector<HTMLElement>("form.card")!).dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", code: "Enter", ctrlKey: true, bubbles: true }),
  );
}

function seedIssues(issues: Issue[]) {
  mockListIssues.mockResolvedValue({ slug: "owner/repo", webUrl: null, issues, viewer: null });
}

function mkIssue(n: number, title = `Issue ${n}`): Issue {
  return {
    number: n,
    title,
    body: "issue body",
    url: `https://example.com/issues/${n}`,
    labels: [],
    createdAt: 0,
    assignees: [],
  };
}

describe("NewTask form-level ⌘↵ guard (readiness)", () => {
  it("blocks with an empty prompt from outside the textarea, submits once typed", async () => {
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: "/repo/kbd-guard" } });
    await expect.poll(() => document.querySelector("form.card")).toBeTruthy();

    // Focus is NOT in the textarea: dispatch on the form itself. Blocker active →
    // no submission.
    pressCmdEnter();
    await new Promise((r) => setTimeout(r, 150));
    expect(onsubmit).not.toHaveBeenCalled();
    // The footer explains the blocker.
    expect(document.querySelector(".readiness")?.textContent).toContain(
      m.newtask_readiness_empty_prompt(),
    );

    typePrompt("do the thing");
    await expect
      .poll(() => document.querySelector<HTMLButtonElement>("button.run")?.disabled)
      .toBe(false);
    pressCmdEnter();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    // Ready state shows the branch preview line.
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ prompt: "do the thing" });
  });
});

describe("NewTask issue-seeded submission (repo-aware activeIssue predicate)", () => {
  it("attach issue → clear prompt → CTA enabled, ⌘↵ submits template + issueRef", async () => {
    const issue = mkIssue(42, "Fix the flux capacitor");
    const onsubmit = vi.fn();
    render(NewTask, {
      props: { onsubmit, initialRepoPath: "/repo/seeded", initialIssue: issue },
    });
    // The seeded template prefills the prompt; the user deletes it all.
    await expect
      .poll(() => document.querySelector<HTMLTextAreaElement>("#nt-prompt")?.value ?? "")
      .not.toBe("");
    typePrompt("");
    // CTA stays enabled: the seeded issue satisfies the prompt rule.
    await expect
      .poll(() => document.querySelector<HTMLButtonElement>("button.run")?.disabled)
      .toBe(false);
    pressCmdEnter();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    const payload = onsubmit.mock.calls[0]![0];
    // An empty prompt materializes as the issue template; issueRef rides out-of-band.
    expect(payload.prompt).toBe(
      m.newtask_issue_prompt_template({ number: issue.number, title: issue.title }),
    );
    expect(payload.issueRef).toMatchObject({ number: 42 });
  });

  it("repo A issue → empty prompt → switch to repo B: both submit paths blocked", async () => {
    const repoA: RepoEntry = {
      name: "alpha",
      path: "/repo/seed-a",
      display: "alpha",
      realPath: "/repo/seed-a",
    };
    const repoB: RepoEntry = {
      name: "bravo",
      path: "/repo/seed-b",
      display: "bravo",
      realPath: "/repo/seed-b",
    };
    mockListRepos.mockResolvedValue({ repos: [repoA, repoB], recentWindowDays: 30 });
    const onsubmit = vi.fn();
    render(NewTask, {
      props: { onsubmit, initialRepoPath: repoA.path, initialIssue: mkIssue(7) },
    });
    await expect
      .poll(() => document.querySelector<HTMLTextAreaElement>("#nt-prompt")?.value ?? "")
      .not.toBe("");
    typePrompt("");
    await expect
      .poll(() => document.querySelector<HTMLButtonElement>("button.run")?.disabled)
      .toBe(false);

    // Switch to repo B via ⌥] (mutates repoPath directly).
    document
      .querySelector<HTMLElement>("form.card")!
      .dispatchEvent(
        new KeyboardEvent("keydown", { code: "BracketRight", altKey: true, bubbles: true }),
      );
    // The stale cross-repo attachment no longer satisfies the prompt rule.
    await expect
      .poll(() => document.querySelector<HTMLButtonElement>("button.run")?.disabled)
      .toBe(true);
    // Native form submit: blocked.
    document
      .querySelector<HTMLFormElement>("form.card")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    // Form-level shortcut: blocked.
    pressCmdEnter();
    await new Promise((r) => setTimeout(r, 150));
    expect(onsubmit).not.toHaveBeenCalled();
  });

  it("a non-empty repo-B submission does NOT carry the stale repo-A issueRef", async () => {
    const repoA: RepoEntry = {
      name: "alpha",
      path: "/repo/stale-a",
      display: "alpha",
      realPath: "/repo/stale-a",
    };
    const repoB: RepoEntry = {
      name: "bravo",
      path: "/repo/stale-b",
      display: "bravo",
      realPath: "/repo/stale-b",
    };
    mockListRepos.mockResolvedValue({ repos: [repoA, repoB], recentWindowDays: 30 });
    const onsubmit = vi.fn();
    render(NewTask, {
      props: { onsubmit, initialRepoPath: repoA.path, initialIssue: mkIssue(7) },
    });
    await expect
      .poll(() => document.querySelector<HTMLTextAreaElement>("#nt-prompt")?.value ?? "")
      .not.toBe("");
    document
      .querySelector<HTMLElement>("form.card")!
      .dispatchEvent(
        new KeyboardEvent("keydown", { code: "BracketRight", altKey: true, bubbles: true }),
      );
    typePrompt("ship it in bravo");
    await expect
      .poll(() => document.querySelector<HTMLButtonElement>("button.run")?.disabled)
      .toBe(false);
    pressCmdEnter();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    const payload = onsubmit.mock.calls[0]![0];
    expect(payload.repoPath).toBe(repoB.path);
    expect(payload.issueRef).toBeUndefined();
  });
});

describe("NewTask inline # issue search", () => {
  it("typing #4 filters and Enter attaches the issue + seeds the prompt", async () => {
    seedIssues([mkIssue(42, "Fix the flux capacitor"), mkIssue(7, "Other thing")]);
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: "/repo/hash-pick" } });

    const promptEl = () => document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    await expect.poll(() => promptEl()).toBeTruthy();
    promptEl().focus();
    promptEl().value = "#4";
    promptEl().setSelectionRange(2, 2);
    promptEl().dispatchEvent(new Event("input", { bubbles: true }));

    // The menu opens filtered to #42.
    await expect.poll(() => document.querySelectorAll(".ism-row").length).toBe(1);
    expect(document.querySelector(".ism-row")?.textContent).toContain("#42");

    promptEl().dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    // Token removed → prompt empty → the issue template seeds it; issueRef attached.
    await expect
      .poll(() => promptEl().value)
      .toBe(m.newtask_issue_prompt_template({ number: 42, title: "Fix the flux capacitor" }));
    await expect.poll(() => document.querySelector(".issue-ref")).toBeTruthy();
    expect(document.querySelector(".issue-ref")?.textContent).toContain("#42");
  });

  it("relaunch mode: # stays plain text (allowIssues = !relaunch parity)", async () => {
    seedIssues([mkIssue(42)]);
    render(NewTask, {
      props: base({ initialRepoPath: "/repo/hash-relaunch", relaunch: true }),
    });
    const promptEl = () => document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    await expect.poll(() => promptEl()).toBeTruthy();
    promptEl().focus();
    promptEl().value = "#4";
    promptEl().setSelectionRange(2, 2);
    promptEl().dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 200));
    expect(document.querySelector(".ism-panel")).toBeNull();
    expect(promptEl().value).toBe("#4");
  });

  it("a non-matching #token submits as plain prompt text", async () => {
    seedIssues([mkIssue(42)]);
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: "/repo/hash-fallback" } });
    const promptEl = () => document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    await expect.poll(() => promptEl()).toBeTruthy();
    typePrompt("tint it color #fff please");
    await expect
      .poll(() => document.querySelector<HTMLButtonElement>("button.run")?.disabled)
      .toBe(false);
    pressCmdEnter();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ prompt: "tint it color #fff please" });
    expect(onsubmit.mock.calls[0]![0].issueRef).toBeUndefined();
  });
});

describe("NewTask mode segments payload parity", () => {
  it("epic mode submits epicAuthoring:true and back to code resets both flags", async () => {
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: "/repo/mode-epic" } });
    await expect.poll(() => segButton(m.newtask_mode_epic())).toBeTruthy();

    segButton(m.newtask_mode_epic()).click();
    await expect.poll(() => segActive(m.newtask_mode_epic())).toBe(true);
    typePrompt("shape an epic");
    await expect
      .poll(() => document.querySelector<HTMLButtonElement>("button.run")?.disabled)
      .toBe(false);
    pressCmdEnter();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ epicAuthoring: true, research: false });
  });

  it("research → code leaves the guards pinned off (checkbox parity), payload explicit false", async () => {
    const onsubmit = vi.fn();
    mockGetRepoConfig.mockResolvedValue(repoConfig(true)); // gate-ON repo
    render(NewTask, { props: { onsubmit, initialRepoPath: "/repo/mode-roundtrip" } });
    await expect.poll(() => isOn(planGateSwitch())).toBe(true);

    segButton(m.newtask_mode_research()).click();
    await expect.poll(() => guardsGroup()).toBeUndefined();
    segButton(m.newtask_mode_code()).click();
    await expect.poll(() => segActive(m.newtask_mode_code())).toBe(true);
    // Parity with unchecking the old Research checkbox: the guards stay off + pinned.
    expect(isOn(planGateSwitch())).toBe(false);

    typePrompt("do the thing");
    await expect
      .poll(() => document.querySelector<HTMLButtonElement>("button.run")?.disabled)
      .toBe(false);
    pressCmdEnter();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({
      research: false,
      epicAuthoring: false,
      planGateEnabled: false, // pinned explicit false, not null-inherit
    });
  });
});

describe("NewTask manual provider change (preserved reset semantics)", () => {
  it("resets a touched model to the new provider default on CLI-select change", async () => {
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: "/repo/manual-reset" } });
    const modelSel = () => document.querySelector<HTMLSelectElement>("#nt-model")!;
    const providerSel = () => document.querySelector<HTMLSelectElement>("#nt-agent-provider")!;
    await expect.poll(() => modelSel()).toBeTruthy();

    // Touch the model by hand.
    modelSel().value = "opus";
    modelSel().dispatchEvent(new Event("change", { bubbles: true }));
    await expect.poll(() => modelSel().value).toBe("opus");

    // Manual provider change: unconditional reset to the new provider's default.
    providerSel().value = "codex";
    providerSel().dispatchEvent(new Event("change", { bubbles: true }));
    await expect.poll(() => modelSel().value).toBe("gpt-5.6-sol");
  });
});

describe("NewTask geometry (measurable handoff criteria)", () => {
  function expectReadableRepoIdentity(container: HTMLElement) {
    const name = container.querySelector<HTMLElement>(".rs-name")!;
    const path = container.querySelector<HTMLElement>(".rs-path")!;
    const owner = container.querySelector<HTMLElement>(".rs-owner")!;
    const nameRect = name.getBoundingClientRect();
    const pathRect = path.getBoundingClientRect();
    const ownerRect = owner.getBoundingClientRect();

    expect(name.textContent).toBe("mein-repository");
    expect(owner.textContent).toBe("Erwins-Enkel");
    expect(nameRect.right).toBeLessThanOrEqual(pathRect.left);
    expect(pathRect.right).toBeLessThanOrEqual(ownerRect.left);
    expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth);
    expect(owner.scrollWidth).toBeLessThanOrEqual(owner.clientWidth);
    expectMinPx(pathRect.width, 40, "repo path visible width");
    expect(path.scrollWidth).toBeGreaterThan(path.clientWidth);
    expect(getComputedStyle(path).textOverflow).toBe("ellipsis");
    expect(getComputedStyle(owner).color).toBe(getComputedStyle(path).color);
  }

  it("keeps repo name and owner visible around an ellipsized path in trigger and panel", async () => {
    await page.viewport(1280, 800);
    const repo: RepoEntry = {
      name: "mein-repository-local-copy",
      remoteSlug: "Erwins-Enkel/mein-repository",
      path: "/repo/mein-repository-local-copy",
      display:
        "~/projects/client-work/active/very-long-local-checkout-name/mein-repository-local-copy",
      realPath: "/repo/mein-repository-local-copy",
    };
    mockListRepos.mockResolvedValue({ repos: [repo], recentWindowDays: 30 });
    render(NewTask, { props: base({ initialRepoPath: repo.path }) });

    await expect
      .poll(() => document.querySelector(".repo-chip .rs-owner")?.textContent)
      .toBe("Erwins-Enkel");
    const card = document.querySelector<HTMLElement>("form.card")!;
    const trigger = document.querySelector<HTMLElement>(".repo-chip .rs-trigger")!;
    expectReadableRepoIdentity(trigger);

    trigger.click();
    await expect.poll(() => document.querySelector(".repo-chip .rs-panel")).toBeTruthy();
    const panel = document.querySelector<HTMLElement>(".repo-chip .rs-panel")!;
    const row = panel.querySelector<HTMLElement>(".rs-row")!;
    expectReadableRepoIdentity(row);

    expect(Math.round(panel.getBoundingClientRect().width)).toBe(560);
    expect(Math.round(card.getBoundingClientRect().width)).toBe(880);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(1280);
  });

  // Fixture A (desktop, Claude): autogrow-capped prompt + 8 chips + diverged notice +
  // submit error + hold-likely dual CTA — every state individually realizable together.
  it("fixture A: desktop 1280×800 — card 880, rail 300, surface + no overflow", async () => {
    await page.viewport(1280, 800);
    mockBranchStatus.mockResolvedValue({
      behind: 3,
      ahead: 2,
      diverged: true,
      hasUpstream: true,
      localExists: true,
    });
    const onsubmit = vi.fn().mockRejectedValue(new Error("spawn failed"));
    render(NewTask, {
      props: {
        onsubmit,
        initialRepoPath: "/repo/geo-a",
        holdLikely: true,
        initialImages: Array.from({ length: 8 }, (_, i) => ({
          path: `/staged/f${i}.png`,
          name: `file-with-a-longish-name-${i}.png`,
        })),
      },
    });
    typePrompt(Array.from({ length: 60 }, (_, i) => `long prompt line ${i}`).join("\n"));

    const card = document.querySelector<HTMLElement>("form.card")!;
    // Modal surface: exactly 880 wide, square corners, bright border, brackets, no shadow.
    await expect.poll(() => Math.round(card.getBoundingClientRect().width)).toBe(880);
    const cs = getComputedStyle(card);
    expect(cs.borderRadius).toBe("0px");
    expect(cs.boxShadow).toBe("none");
    const brackets = [getComputedStyle(card, "::before"), getComputedStyle(card, "::after")];
    for (const b of brackets) {
      expect(b.width).toBe("10px");
      expect(b.height).toBe("10px");
    }
    // Two-column grid: right rail exactly 300px.
    expect(
      Math.round(document.querySelector<HTMLElement>(".rail")!.getBoundingClientRect().width),
    ).toBe(300);
    // Prompt hero ≥132px; the toolbar row keeps its 28px rhythm. Width is no longer the
    // square 28: the attach button carries a visible label beside its glyph, so it sizes
    // to its content while staying on the same baseline as the inline mic.
    expectMinPx(
      document.querySelector<HTMLElement>("#nt-prompt")!.getBoundingClientRect().height,
      132,
      "prompt hero min-height",
    );
    const tool = document.querySelector<HTMLElement>(".tool-btn")!.getBoundingClientRect();
    expect(Math.round(tool.height)).toBe(28);
    expect(tool.width).toBeGreaterThan(28);

    // Dual CTA present (hold-likely, Claude) and fully inside the viewport.
    await expect.poll(() => document.querySelector("button.run-hold")).toBeTruthy();
    const foot = document.querySelector<HTMLElement>(".cfoot")!.getBoundingClientRect();
    expect(foot.bottom).toBeLessThanOrEqual(800);
    expect(foot.top).toBeGreaterThanOrEqual(0);
    // No horizontal document overflow.
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(1280);
    // The left column scrolls internally rather than displacing the footer.
    const left = document.querySelector<HTMLElement>(".left")!;
    expect(left.scrollHeight).toBeGreaterThan(left.clientHeight);
  });

  // Fixture B (desktop, Codex relaunch): constraint callout + relaunch note.
  it("fixture B: codex relaunch with constraint callout keeps the footer in-viewport", async () => {
    await page.viewport(1280, 800);
    mockGetCommands.mockResolvedValue({ commands: [slashCommand("codex-skill", ["codex"])] });
    render(NewTask, {
      props: base({ initialRepoPath: "/repo/geo-b", relaunch: true, initialPrompt: "again" }),
    });
    // Relaunch opens the panel on the Commands tab, whose filter autofocuses at first
    // flush (existing behavior) — settle first, then take focus back for the prompt.
    await expect.poll(() => document.querySelector(".cmd-filter")).toBeTruthy();
    const promptEl = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    promptEl.focus();
    promptEl.value = "$cod";
    promptEl.setSelectionRange(4, 4);
    promptEl.dispatchEvent(new Event("input", { bubbles: true }));
    await expect.element(page.getByText("$codex-skill")).toBeVisible();
    await page.getByText("$codex-skill").click();
    // Constraint callout renders in the rail; relaunch note in the left column.
    await expect.element(page.getByText(m.newtask_provider_constraint_title())).toBeVisible();
    expect(document.querySelector(".relaunch-note")).toBeTruthy();
    const foot = document.querySelector<HTMLElement>(".cfoot")!.getBoundingClientRect();
    expect(foot.bottom).toBeLessThanOrEqual(800);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(1280);
  });

  // Fixture C (mobile): the sheet fills the viewport; 44px targets; 16px prompt.
  it("fixture C: mobile 390×844 — sheet fills viewport, safe-area declared, 44px targets", async () => {
    await page.viewport(390, 844);
    const onsubmit = vi.fn();
    render(NewTask, {
      props: {
        onsubmit,
        initialRepoPath: "/repo/geo-c",
        initialImages: [{ path: "/staged/a.png", name: "a.png" }],
      },
    });
    const card = document.querySelector<HTMLElement>("form.card")!;
    await expect.poll(() => Math.round(card.getBoundingClientRect().width)).toBe(390);
    const rect = card.getBoundingClientRect();
    expect(Math.round(rect.height)).toBe(844);
    expect(Math.round(rect.top)).toBe(0);
    expect(Math.round(rect.left)).toBe(0);
    // Footer flush to the viewport bottom; safe-area declared on its padding.
    const foot = document.querySelector<HTMLElement>(".cfoot")!;
    expect(Math.round(foot.getBoundingClientRect().bottom)).toBe(844);
    // env() resolves to 0 in test browsers — assert the declaration carries it.
    const sheet = Array.from(document.styleSheets).some((ss) => {
      try {
        return Array.from(ss.cssRules).some((r) => r.cssText.includes("safe-area-inset-bottom"));
      } catch {
        return false;
      }
    });
    expect(sheet).toBe(true);
    // 44px targets: toolbar buttons, close ✕, mode segments, CTA; 16px prompt.
    expectMinPx(
      document.querySelector<HTMLElement>(".tool-btn")!.getBoundingClientRect().height,
      44,
      "toolbar button tap-target",
    );
    expectMinPx(
      document.querySelector<HTMLElement>(".x")!.getBoundingClientRect().height,
      44,
      "close ✕ tap-target",
    );
    expectMinPx(
      document.querySelector<HTMLElement>(".seg-btn")!.getBoundingClientRect().height,
      44,
      "mode segment tap-target",
    );
    expectMinPx(
      document.querySelector<HTMLElement>("button.run")!.getBoundingClientRect().height,
      44,
      "CTA tap-target",
    );
    expect(getComputedStyle(document.querySelector("#nt-prompt")!).fontSize).toBe("16px");
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  });
});

describe("NewTask mobile ready footer", () => {
  it("shows the selected engine's compact capacity when ready (handoff: CX·WK 92% free)", async () => {
    await page.viewport(390, 844);
    const RESET = new Date(2100, 6, 18, 20, 0).getTime();
    const limits = {
      session5h: { pct: 16, resetAt: RESET },
      week: { pct: 31, resetAt: RESET },
      perModelWeek: [],
      credits: null,
      stale: false,
      calibratedAt: null,
      subscriptionOnly: false,
    };
    render(NewTask, {
      props: { onsubmit: vi.fn(), initialRepoPath: "/repo/mob-cap", usageLimits: limits },
    });
    typePrompt("go");
    // Claude WK is the hottest window (31% used → 69% free).
    await expect.poll(() => document.querySelector(".readiness")?.textContent).toContain("CC·WK");
    expect(document.querySelector(".readiness")?.textContent).toContain(
      m.newtask_provider_capacity_free({ pct: 69 }),
    );
  });
});

describe("NewTask mobile sheets + shortcuts", () => {
  async function renderMobile(extra: Record<string, unknown> = {}) {
    await page.viewport(390, 844);
    const repoA: RepoEntry = {
      name: "alpha",
      path: "/repo/mob-a",
      display: "alpha",
      realPath: "/repo/mob-a",
    };
    const repoB: RepoEntry = {
      name: "bravo",
      path: "/repo/mob-b",
      display: "bravo",
      realPath: "/repo/mob-b",
    };
    mockListRepos.mockResolvedValue({ repos: [repoA, repoB], recentWindowDays: 30 });
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: repoA.path, ...extra } });
    await expect.poll(() => document.querySelector(".ctx-chip")).toBeTruthy();
    return { onsubmit, repoA, repoB };
  }

  it("combined chip names both values, opens the context sheet, edits independently", async () => {
    const { onsubmit, repoB } = await renderMobile();
    const chip = () => document.querySelector<HTMLButtonElement>(".ctx-chip")!;
    await expect.poll(() => chip().textContent).toContain("alpha");
    expect(chip().getAttribute("aria-haspopup")).toBe("dialog");
    expect(chip().getAttribute("aria-expanded")).toBe("false");
    expect(chip().getAttribute("aria-label")).toContain("alpha");
    expect(chip().getAttribute("aria-label")).toContain("main");

    chip().focus();
    chip().click();
    await expect.poll(() => document.querySelector(".ctx-sheet")).toBeTruthy();
    expect(chip().getAttribute("aria-expanded")).toBe("true");

    // Branch FIRST: a repo pick ends the sheet's life, so the independent branch edit
    // has to happen while the sheet is still up. (Input fallback or select — the mock
    // lists main only.) The chip tap already opened the repo panel, so the branch
    // control is behind it; the trigger toggle collapses the panel to reach it.
    document.querySelector<HTMLButtonElement>(".ctx-sheet .rs-trigger")!.click();
    await expect.poll(() => document.querySelector(".rs-panel")).toBeNull();
    const branchCtl = document.querySelector<HTMLSelectElement | HTMLInputElement>(
      ".ctx-sheet .ctx-branch-select",
    )!;
    branchCtl.value = "main";
    branchCtl.dispatchEvent(new Event("change", { bubbles: true }));

    // Now the repo: chip + payload repoPath update; base re-derives.
    document.querySelector<HTMLButtonElement>(".ctx-sheet .rs-trigger")!.click();
    await expect
      .poll(() =>
        Array.from(document.querySelectorAll<HTMLLIElement>('[role="option"]')).find((el) =>
          el.textContent?.includes("bravo"),
        ),
      )
      .toBeTruthy();
    Array.from(document.querySelectorAll<HTMLLIElement>('[role="option"]'))
      .find((el) => el.textContent?.includes("bravo"))!
      .click();
    await expect.poll(() => chip().textContent).toContain("bravo");
    // The pick ends the flow: sheet gone, caret back in the prompt.
    expect(document.querySelector(".ctx-sheet")).toBeNull();
    expect(document.activeElement).toBe(document.querySelector("#nt-prompt"));

    typePrompt("mobile task");
    await expect
      .poll(() => document.querySelector<HTMLButtonElement>("button.run")?.disabled)
      .toBe(false);
    document.querySelector<HTMLButtonElement>("button.run")!.click();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ repoPath: repoB.path, baseBranch: "main" });
  });

  it("typing in the repo search keeps the top result in view below the pinned filter", async () => {
    await page.viewport(390, 844);
    const repos: RepoEntry[] = Array.from({ length: 40 }, (_, i) => ({
      name: `repo${String(i).padStart(2, "0")}`,
      path: `/repo/r${i}`,
      display: `repo${i}`,
      realPath: `/repo/r${i}`,
    }));
    mockListRepos.mockResolvedValue({ repos, recentWindowDays: 30 });
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo/r38" } });
    await expect.poll(() => document.querySelector(".ctx-chip")?.textContent).toContain("repo38");

    document.querySelector<HTMLButtonElement>(".ctx-chip")!.click();
    const body = document.querySelector<HTMLElement>(".sheet-body")!;
    // Opening scrolls the sheet down to the selected (near-last) repo.
    await expect.poll(() => body.scrollTop).toBeGreaterThan(0);

    const filter = document.querySelector<HTMLInputElement>(".ctx-sheet .rs-filter")!;
    filter.value = "repo";
    filter.dispatchEvent(new Event("input", { bubbles: true }));

    const firstOption = () =>
      document.querySelector<HTMLElement>('.ctx-sheet [role="option"]')!.getBoundingClientRect();
    await expect
      .poll(() => firstOption().top)
      .toBeGreaterThanOrEqual(filter.getBoundingClientRect().bottom - 1);
    expect(firstOption().bottom).toBeLessThanOrEqual(body.getBoundingClientRect().bottom);
  });

  it("one tap on the chip opens the sheet, the repo panel and focuses the filter", async () => {
    await renderMobile();
    const chip = () => document.querySelector<HTMLButtonElement>(".ctx-chip")!;
    // `renderMobile` resolves as soon as the chip exists — which is BEFORE `listRepos`
    // populates the list. Fence on the repo name so the tap below races nothing.
    await expect.poll(() => chip().textContent).toContain("alpha");

    chip().click();

    // Asserted synchronously — no await, no poll. `openRepoPicker` flushes both renders
    // inside the click handler precisely so the focus stays in the gesture's own call
    // stack (iOS Safari raises the software keyboard only for an in-stack focus()).
    // If someone reintroduces an async hop there, these three fail rather than silently
    // costing the keyboard on a device no CI lane can observe.
    expect(document.querySelector(".ctx-sheet")).toBeTruthy();
    expect(document.querySelector(".ctx-sheet .rs-panel")).toBeTruthy();
    expect(document.activeElement).toBe(document.querySelector(".ctx-sheet .rs-filter"));

    // The typeahead is live: typing narrows the options…
    const filter = document.querySelector<HTMLInputElement>(".ctx-sheet .rs-filter")!;
    filter.value = "brav";
    filter.dispatchEvent(new Event("input", { bubbles: true }));
    await expect.poll(() => document.querySelectorAll('.ctx-sheet [role="option"]').length).toBe(1);

    // …and picking ends the flow in one tap: sheet closed, caret back in the prompt.
    // Asserted synchronously for the same reason as above — selectRepo flushSync's the
    // unmount so the focus() lands in the tap's own call stack and the soft keyboard
    // comes straight back. An `await tick()` there would fail these three.
    document.querySelector<HTMLLIElement>('.ctx-sheet [role="option"]')!.click();
    expect(document.querySelector(".ctx-sheet")).toBeNull();
    expect(document.querySelector(".rs-panel")).toBeNull();
    expect(document.activeElement).toBe(document.querySelector("#nt-prompt"));
    await expect.poll(() => chip().textContent).toContain("bravo");
  });

  it("pulling down on the card opens the repo picker; a pull from the prompt does not", async () => {
    await renderMobile();
    await expect
      .poll(() => document.querySelector<HTMLButtonElement>(".ctx-chip")!.textContent)
      .toContain("alpha");
    const fire = (target: Element, type: string, y: number) => {
      const touches =
        type === "touchend" ? [] : [new Touch({ identifier: 1, target, clientX: 100, clientY: y })];
      target.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches }));
    };
    const pullFrom = (target: Element) => {
      fire(target, "touchstart", 20);
      fire(target, "touchmove", 120);
      fire(target, "touchmove", 220);
      fire(target, "touchend", 220);
    };

    pullFrom(document.querySelector("#nt-prompt")!);
    expect(document.querySelector(".ctx-sheet")).toBeNull();

    const head = document.querySelector(".chead-title")!;
    fire(head, "touchstart", 20);
    fire(head, "touchmove", 220);
    await expect
      .poll(() => document.querySelector(".pull")?.textContent)
      .toContain(m.newtask_release_repo());
    fire(head, "touchend", 220);
    // Synchronous, like the chip: the focus must land inside the touchend's call stack.
    expect(document.querySelector(".ctx-sheet .rs-panel")).toBeTruthy();
    expect(document.activeElement).toBe(document.querySelector(".ctx-sheet .rs-filter"));
  });

  it("a drag down on a scrolled card scrolls it back instead of opening the repo picker", async () => {
    await renderMobile();
    await expect
      .poll(() => document.querySelector<HTMLButtonElement>(".ctx-chip")!.textContent)
      .toContain("alpha");
    const card = document.querySelector<HTMLElement>("form.card")!;
    card.style.height = card.style.maxHeight = "200px"; // short region: keyboard up / landscape
    card.scrollTop = 50;
    await expect.poll(() => card.scrollTop).toBeGreaterThan(0);
    const head = document.querySelector(".chead-title")!;
    const fire = (type: string, y: number) => {
      const touches =
        type === "touchend"
          ? []
          : [new Touch({ identifier: 1, target: head, clientX: 100, clientY: y })];
      const e = new TouchEvent(type, { bubbles: true, cancelable: true, touches });
      head.dispatchEvent(e);
      return e;
    };
    fire("touchstart", 20);
    expect(fire("touchmove", 220).defaultPrevented).toBe(false);
    fire("touchend", 220);
    expect(document.querySelector(".ctx-sheet")).toBeNull();
  });

  it("three-press Escape: repo panel → focus in-sheet trigger; sheet → focus chip", async () => {
    await renderMobile();
    const chip = document.querySelector<HTMLButtonElement>(".ctx-chip")!;
    // A real pointer/keyboard activation focuses the chip; JS .click() alone doesn't.
    chip.focus();
    chip.click();
    await expect.poll(() => document.querySelector(".ctx-sheet")).toBeTruthy();

    // The chip tap opens the repo panel too, so the ladder starts one level deep already.
    await expect.poll(() => document.querySelector(".rs-panel")).toBeTruthy();
    const filter = document.querySelector<HTMLInputElement>(".rs-filter")!;
    filter.focus();

    // Esc 1: RepoSelect consumes it (preventDefault) → panel closes, focus lands on
    // the in-sheet trigger, the sheet stays open.
    filter.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await expect.poll(() => document.querySelector(".rs-panel")).toBeNull();
    expect(document.querySelector(".ctx-sheet")).toBeTruthy();
    await expect.poll(() => document.activeElement?.classList.contains("rs-trigger")).toBe(true);

    // Esc 2: the sheet's dialog action consumes it → sheet closes, focus back on chip.
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await expect.poll(() => document.querySelector(".ctx-sheet")).toBeNull();
    await expect.poll(() => document.activeElement?.classList.contains("ctx-chip")).toBe(true);
    // The modal itself is still open (Esc was consumed by the sheet level).
    expect(document.querySelector("form.card")).toBeTruthy();
  });

  it("⌥R opens the context sheet with the repo panel; ⌥] cycles without opening; engine sheet switches", async () => {
    await renderMobile();
    const form = document.querySelector<HTMLElement>("form.card")!;

    // ⌥] cycles the repo with the sheet closed — chip label updates, nothing opens.
    form.dispatchEvent(
      new KeyboardEvent("keydown", { code: "BracketRight", altKey: true, bubbles: true }),
    );
    await expect.poll(() => document.querySelector(".ctx-chip")?.textContent).toContain("bravo");
    expect(document.querySelector(".ctx-sheet")).toBeNull();

    // Open the ENGINE sheet, then ⌥R: single-sheet invariant switches to the context
    // sheet and opens the repo panel once mounted.
    document.querySelector<HTMLButtonElement>(".engine-summary")!.click();
    await expect.poll(() => document.querySelector(".sheet .group")).toBeTruthy();
    form.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyR", altKey: true, bubbles: true }));
    await expect.poll(() => document.querySelector(".ctx-sheet")).toBeTruthy();
    expect(document.querySelector(".sheet .guards")).toBeNull(); // engine sheet closed
    await expect.poll(() => document.querySelector(".rs-panel")).toBeTruthy();
  });

  it("no-sheet normalization: a Codex-only command flips the provider and submits valid values", async () => {
    mockGetCommands.mockResolvedValue({ commands: [slashCommand("codex-skill", ["codex"])] });
    const { onsubmit } = await renderMobile();

    const promptEl = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    promptEl.focus();
    promptEl.value = "$cod";
    promptEl.setSelectionRange(4, 4);
    promptEl.dispatchEvent(new Event("input", { bubbles: true }));
    await expect.element(page.getByText("$codex-skill")).toBeVisible();
    await page.getByText("$codex-skill").click();

    // The engine summary reflects the flip WITHOUT the sheet ever opening.
    await expect
      .poll(() => document.querySelector(".engine-summary")?.textContent)
      .toContain(m.agent_provider_codex());
    await expect
      .poll(() => document.querySelector<HTMLButtonElement>("button.run")?.disabled)
      .toBe(false);
    document.querySelector<HTMLButtonElement>("button.run")!.click();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    const payload = onsubmit.mock.calls[0]![0];
    expect(payload.agentProvider).toBe("codex");
    // Normalized: never a Claude-only model on a codex submission.
    expect(payload.model === null || payload.model.startsWith("gpt")).toBe(true);
  });

  it("breakpoint change with the engine sheet open: sheet closes, rail takes over, values survive", async () => {
    await renderMobile();
    document.querySelector<HTMLButtonElement>(".engine-summary")!.click();
    await expect.poll(() => document.querySelector(".sheet .guards")).toBeTruthy();

    // Toggle plan gate ON inside the sheet.
    planGateSwitch().click();
    await expect.poll(() => isOn(planGateSwitch())).toBe(true);

    // Cross to desktop: the sheet closes, the rail renders, the toggled value survives.
    await page.viewport(1280, 900);
    await expect.poll(() => document.querySelector(".sheet")).toBeNull();
    await expect.poll(() => document.querySelector(".rail")).toBeTruthy();
    expect(isOn(planGateSwitch())).toBe(true);
  });
});

// iOS Safari overlays the soft keyboard WITHOUT shrinking the layout viewport, so a
// bottom-anchored sheet (and the footer) hide behind it. NewTask mirrors visualViewport
// onto the overlay to keep content above the keyboard. The harness can't raise a real
// keyboard, so we substitute a mutable fake visualViewport and drive its events; the
// real iOS geometry is validated manually on-device.
describe("NewTask keyboard-aware viewport (mobile)", () => {
  class FakeVisualViewport extends EventTarget {
    height: number;
    offsetTop: number;
    scale = 1; // real VisualViewport always reports scale; the 7A occlusion gate reads it
    constructor(height: number, offsetTop = 0) {
      super();
      this.height = height;
      this.offsetTop = offsetTop;
    }
  }

  function installFakeViewport(height: number, offsetTop = 0) {
    const fake = new FakeVisualViewport(height, offsetTop);
    const prev = Object.getOwnPropertyDescriptor(window, "visualViewport");
    Object.defineProperty(window, "visualViewport", { configurable: true, value: fake });
    const restore = () => {
      if (prev) Object.defineProperty(window, "visualViewport", prev);
      else delete (window as unknown as { visualViewport?: unknown }).visualViewport;
    };
    return { fake, restore };
  }

  function makeRepos(n: number): RepoEntry[] {
    return Array.from({ length: n }, (_, i) => {
      const id = String(i).padStart(2, "0");
      return {
        name: `repo-${id}`,
        path: `/repo/kbd-${id}`,
        display: `repo-${id}`,
        realPath: `/repo/kbd-${id}`,
      };
    });
  }

  const overlay = () => document.querySelector<HTMLElement>(".overlay")!;

  it("mirrors visualViewport height/offsetTop onto the overlay and resets on breakpoint change", async () => {
    const { fake, restore } = installFakeViewport(380, 0);
    try {
      await page.viewport(390, 844);
      mockListRepos.mockResolvedValue({ repos: makeRepos(3), recentWindowDays: 30 });
      render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo/kbd-00" } });

      // Mobile: the overlay is sized to the visible region above the keyboard.
      await expect.poll(() => overlay()?.style.height).toBe("380px");

      // Keyboard grows + iOS scrolls the layout viewport → both are mirrored.
      fake.height = 300;
      fake.offsetTop = 12;
      fake.dispatchEvent(new Event("resize"));
      await expect.poll(() => overlay().style.height).toBe("300px");
      expect(overlay().style.transform).toBe("translateY(12px)");

      // Reset-on-breakpoint: crossing to desktop detaches the listener AND clears the
      // inline geometry, so no stale height/transform survives onto the desktop layout.
      await page.viewport(1280, 900);
      await expect.poll(() => overlay().style.height).toBe("");
      expect(overlay().style.transform).toBe("");
    } finally {
      restore();
    }
  });

  // iOS reports the visible-viewport edge a few px above the keyboard's real top, so the
  // strip between the (keyboard-fitted) overlay and the keyboard showed raw, unblurred app
  // content. A full-screen backdrop sits under the overlay to cover it. The band simulated
  // here is far wider than the real ~13px — the outcome under test is coverage + hit, not
  // the size of the offset, which is checked on-device.
  it("covers the strip below the keyboard-fitted overlay and closes when it is tapped", async () => {
    const KB_TOP = 380; // simulated top edge of the keyboard (visible viewport height)
    const { restore } = installFakeViewport(KB_TOP, 0);
    try {
      await page.viewport(390, 844);
      const onclose = vi.fn();
      mockListRepos.mockResolvedValue({ repos: makeRepos(3), recentWindowDays: 30 });
      render(NewTask, { props: { onsubmit: vi.fn(), onclose, initialRepoPath: "/repo/kbd-00" } });

      // Precondition: the overlay — and with it the opaque card — stops at the keyboard
      // line, leaving 380→844 as the band that used to show the herd list unobscured.
      await expect.poll(() => overlay()?.style.height).toBe(`${KB_TOP}px`);

      // The backdrop really covers that band AND receives the hit there: nothing in the
      // stacking order (or a stray pointer-events) keeps a tap from landing on it.
      const hit = document.elementFromPoint(195, KB_TOP + 60);
      expect(hit).toBe(document.querySelector(".nt-backdrop"));

      // …and the node that takes the tap is the node that closes — not a lookalike beside it.
      (hit as HTMLElement).click();
      expect(onclose).toHaveBeenCalledTimes(1);

      // It stays strictly below the modal: inside the overlay the hit is still the card,
      // so the overlay's own backdrop-click path is untouched.
      const inside = document.elementFromPoint(195, 40);
      expect(document.querySelector("form.card")!.contains(inside)).toBe(true);
    } finally {
      restore();
    }
  });

  it("renders no extra backdrop on the desktop layout", async () => {
    await page.viewport(1280, 900);
    mockListRepos.mockResolvedValue({ repos: makeRepos(3), recentWindowDays: 30 });
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo/kbd-00" } });

    await expect.poll(() => document.querySelector(".rail")).toBeTruthy();
    expect(document.querySelector(".nt-backdrop")).toBeNull();
  });

  it("keeps the repo filter and the results reachable above the keyboard in the context sheet", async () => {
    const KB_TOP = 380; // simulated top edge of the keyboard (visible viewport height)
    const { restore } = installFakeViewport(KB_TOP, 0);
    try {
      // Smallest supported portrait: a long repo list forces the panel to overflow.
      await page.viewport(375, 667);
      mockListRepos.mockResolvedValue({ repos: makeRepos(20), recentWindowDays: 30 });
      // ≥2 branches, overriding the suite default of `["main"]`: with a single option
      // `.ctx-branch-select` cannot change value, so the branch assertion below would
      // pass against a completely dead control.
      mockListBranches.mockResolvedValue({
        current: "main",
        branches: ["main", "release"],
        default: null,
      });
      render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo/kbd-00" } });
      // Wait for the repo list to land (the chip renders before `listRepos` resolves).
      await expect
        .poll(() => document.querySelector(".ctx-chip")?.textContent)
        .toContain("repo-00");
      await expect.poll(() => overlay()?.style.height).toBe("380px");

      // One tap opens the context sheet AND the repo dropdown with its filter.
      document.querySelector<HTMLButtonElement>(".ctx-chip")!.click();
      await expect.poll(() => document.querySelector(".ctx-sheet")).toBeTruthy();
      await expect.poll(() => document.querySelector(".ctx-sheet .rs-filter")).toBeTruthy();

      const filter = document.querySelector<HTMLInputElement>(".ctx-sheet .rs-filter")!;
      const sheetBody = document.querySelector<HTMLElement>(".sheet-body")!;

      // The filter sits fully above the simulated keyboard line.
      const fr0 = filter.getBoundingClientRect();
      expect(fr0.top).toBeGreaterThanOrEqual(0);
      expect(fr0.bottom).toBeLessThanOrEqual(KB_TOP + 1);

      // The sheet-body is the single scroller and the long list overflows it.
      expect(sheetBody.scrollHeight).toBeGreaterThan(sheetBody.clientHeight);
      sheetBody.scrollTop = sheetBody.scrollHeight;

      // After scrolling to the bottom, the deepest result is reachable above the
      // keyboard (not stuck behind it)…
      const opts = document.querySelectorAll<HTMLElement>('.ctx-sheet [role="option"]');
      const last = opts[opts.length - 1]!;
      await expect.poll(() => last.getBoundingClientRect().bottom).toBeLessThanOrEqual(KB_TOP + 1);

      // …and the sticky filter is still pinned in view (it never scrolls behind the keyboard).
      const fr1 = filter.getBoundingClientRect();
      expect(fr1.top).toBeGreaterThanOrEqual(0);
      expect(fr1.bottom).toBeLessThanOrEqual(KB_TOP + 1);

      // Branch reachability: the auto-opened list puts 20 rows between the filter and the
      // branch control. Rewind the scroller to the top first, so the scroll below is a
      // real one — at rest the control is genuinely past the fold, which is the whole
      // cost this one-tap change accepts.
      const branchCtl = document.querySelector<HTMLSelectElement>(".ctx-sheet .ctx-branch-select")!;
      expect(branchCtl).toBeTruthy();
      // Two real options, and we start on the first — otherwise the flip asserted below
      // proves nothing (the suite-wide mock lists "main" alone, which cannot change).
      expect(branchCtl.options.length).toBe(2);
      expect(branchCtl.value).toBe("main");
      sheetBody.scrollTop = 0;
      await expect.poll(() => branchCtl.getBoundingClientRect().top).toBeGreaterThan(KB_TOP);

      // …and scrolling to it brings it fully above the keyboard line, not stranded behind it.
      branchCtl.scrollIntoView({ block: "nearest" });
      await expect
        .poll(() => branchCtl.getBoundingClientRect().bottom)
        .toBeLessThanOrEqual(KB_TOP + 1);
      expect(branchCtl.getBoundingClientRect().top).toBeGreaterThanOrEqual(0);

      // Tapping the branch control collapses the repo list: RepoSelect's capture-phase
      // outside-click handler fires because `.ctx-branch-select` is outside `.rs-root`.
      // Documented, accepted behavior — the tap still lands on the branch control (hit
      // testing precedes the reflow) and the sheet stays open, so the edit succeeds.
      branchCtl.click();
      branchCtl.value = "release";
      branchCtl.dispatchEvent(new Event("change", { bubbles: true }));
      await expect
        .poll(() => document.querySelector(".ctx-chip")?.textContent)
        .toContain("release");
      await expect.poll(() => document.querySelector(".rs-panel")).toBeNull();
      expect(document.querySelector(".ctx-sheet")).toBeTruthy();
    } finally {
      restore();
    }
  });

  it("runs the mobile layout + keyboard handling in wide-but-short TOUCH landscape", async () => {
    // Keyboard already open on a landscape phone (coarse pointer): width > 768 (would be
    // the desktop rail under a width-only gate) but short-and-touch must still get the
    // mobile layout AND the overlay mirror, else content hides behind the keyboard.
    const { restore } = installFakeViewport(200, 0);
    try {
      mockPointer(true); // coarse pointer = phone/tablet with a soft keyboard
      await page.viewport(852, 393);
      mockListRepos.mockResolvedValue({ repos: makeRepos(3), recentWindowDays: 30 });
      render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo/kbd-00" } });
      // Coarse + occluded + autofocused prompt is the 7A compose state (which swaps the
      // chip for the read-only context line); this test targets the plain mobile layout.
      await expect.poll(() => document.querySelector("#nt-prompt")).toBeTruthy();
      document.querySelector<HTMLTextAreaElement>("#nt-prompt")!.blur();
      // The combined repo·branch chip only renders in the mobile layout.
      await expect.poll(() => document.querySelector(".ctx-chip")).toBeTruthy();
      expect(document.querySelector(".rail")).toBeNull();
      // The overlay is mirrored to the visible region above the keyboard.
      await expect.poll(() => overlay()?.style.height).toBe("200px");
    } finally {
      restore();
    }
  });

  it("leaves a short DESKTOP window (fine pointer) on the desktop layout, overlay untouched", async () => {
    // Same short-and-wide viewport, but a fine pointer = hardware keyboard: it must stay
    // on the desktop rail with the overlay never mutated — the no-desktop-change boundary
    // (the height gate is touch-only, so a resized desktop window doesn't flip to mobile).
    const { restore } = installFakeViewport(200, 0);
    try {
      mockPointer(false);
      await page.viewport(852, 393);
      mockListRepos.mockResolvedValue({ repos: makeRepos(3), recentWindowDays: 30 });
      render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo/kbd-00" } });
      await expect.poll(() => document.querySelector(".rail")).toBeTruthy();
      expect(document.querySelector(".ctx-chip")).toBeNull();
      expect(overlay().style.height).toBe("");
    } finally {
      restore();
    }
  });
});

// The #1854 redesign let the prompt field grow without bound on mobile (autogrow writes an
// inline height that beats the mobile `height:100%`, and mobile drops the 40vh cap), so the
// Mode/Engine controls and the in-field toolbar scrolled out of reach while typing. The fix
// pins them by stopping `.left` scrolling as a whole (only `.nt-notices` scrolls) and making
// the hero the flexible box with the textarea taken out of flow (so a long prompt can't
// re-inflate it). These fixtures reuse the fake visualViewport to simulate the keyboard-shrunk
// region; the real Android keyboard is validated on-device.
describe("NewTask mobile controls stay reachable while typing", () => {
  class FakeVisualViewport extends EventTarget {
    height: number;
    offsetTop: number;
    scale = 1; // real VisualViewport always reports scale; the 7A occlusion gate reads it
    constructor(height: number, offsetTop = 0) {
      super();
      this.height = height;
      this.offsetTop = offsetTop;
    }
  }
  function installFakeViewport(height: number, offsetTop = 0) {
    const fake = new FakeVisualViewport(height, offsetTop);
    const prev = Object.getOwnPropertyDescriptor(window, "visualViewport");
    Object.defineProperty(window, "visualViewport", { configurable: true, value: fake });
    const restore = () => {
      if (prev) Object.defineProperty(window, "visualViewport", prev);
      else delete (window as unknown as { visualViewport?: unknown }).visualViewport;
    };
    return { fake, restore };
  }

  const LONG_PROMPT = Array.from({ length: 60 }, (_, i) => `line ${i} of a very long prompt`).join(
    "\n",
  );
  const textarea = () => document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;

  // `elementFromPoint` at an element's centre resolves to itself or a descendant — proving it
  // is actually on-screen and not occluded, clipped, or crushed to 0 (a bare rect check can't:
  // a crushed-to-0 or ancestor-clipped element still returns a rect).
  function hitTestsToSelf(el: HTMLElement): boolean {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && (hit === el || el.contains(hit));
  }

  it("keeps autogrow inert on mobile so the field never grows unbounded", async () => {
    await page.viewport(390, 844);
    mockListRepos.mockResolvedValue({ repos: [], recentWindowDays: 30 });
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo", initialPrompt: "x" } });
    await expect.poll(() => textarea()).toBeTruthy();

    // Type a long prompt: on today's code autogrow would write an inline height here.
    const ta = textarea();
    ta.value = LONG_PROMPT;
    ta.dispatchEvent(new Event("input", { bubbles: true }));

    // Inert on mobile → no inline height; the CSS governs and the textarea scrolls its own
    // content instead of growing the block.
    await expect.poll(() => ta.style.height).toBe("");
    expect(ta.scrollHeight).toBeGreaterThan(ta.clientHeight);
  });

  it("clears a stale inline height inherited from desktop across the breakpoint (both ways)", async () => {
    // Desktop first: the seeded long prompt autogrows → an inline height is written.
    await page.viewport(1280, 900);
    mockListRepos.mockResolvedValue({ repos: [], recentWindowDays: 30 });
    render(NewTask, {
      props: { onsubmit: vi.fn(), initialRepoPath: "/repo", initialPrompt: LONG_PROMPT },
    });
    await expect.poll(() => textarea()).toBeTruthy();
    await expect.poll(() => textarea().style.height).not.toBe("");
    expect(parseFloat(textarea().style.height)).toBeGreaterThan(132); // grown past the base

    // Cross to mobile: the same element persists (single mount point), so the stale inline
    // height must be cleared or it would beat `height:100%` and recreate the unbounded field.
    await page.viewport(390, 844);
    await expect.poll(() => textarea().style.height).toBe("");

    // Cross back to desktop: the persisting element is re-autogrown (onMount's call won't
    // re-fire), so it does not sit scrolled at its 132px base.
    await page.viewport(1280, 900);
    await expect.poll(() => textarea().style.height).not.toBe("");
    expect(parseFloat(textarea().style.height)).toBeGreaterThan(132);
  });

  // A realistic keyboard-up portrait region (~half of an 844-tall phone) shows every control
  // AT REST at default text size. --ui-scale 1.5 (iOS Dynamic Type) inflates the chrome enough
  // that the same region needs a few px of card scroll — the ladder's documented behavior — so
  // there we assert REACHABLE (scroll-to-reveal). Split per scale so per-test cleanup runs
  // between them (two stacked NewTask instances would break elementFromPoint).
  it.each([
    { scale: "1", atRest: true },
    { scale: "1.5", atRest: false },
  ])(
    "keeps Mode, Engine, the toolbar and the CTA reachable with a long prompt (--ui-scale $scale)",
    async ({ scale, atRest }) => {
      const { restore } = installFakeViewport(440, 0);
      try {
        document.documentElement.style.setProperty("--ui-scale", scale);
        await page.viewport(390, 844);
        mockListRepos.mockResolvedValue({ repos: [], recentWindowDays: 30 });
        render(NewTask, {
          props: { onsubmit: vi.fn(), initialRepoPath: "/repo", initialPrompt: LONG_PROMPT },
        });
        await expect.poll(() => document.querySelector(".seg-row")).toBeTruthy();

        const left = document.querySelector<HTMLElement>(".left")!;
        // `.left` is not itself a scroll container on mobile — that is what let the
        // controls scroll away. The notices wrapper is the only scroller.
        expect(getComputedStyle(left).overflow).toBe("visible");
        expect(
          getComputedStyle(document.querySelector<HTMLElement>(".nt-notices")!).overflowY,
        ).toBe("auto");
        // `.toolbar` is structurally outside the (only) scroller.
        expect(
          document.querySelector(".nt-notices")?.contains(document.querySelector(".toolbar")),
        ).toBe(false);

        for (const sel of [".seg-row", ".engine-summary", ".toolbar", "button.run"]) {
          const el = document.querySelector<HTMLElement>(sel)!;
          // Scroll-allowed (1.5) case: re-reveal on every poll tick so revealing a later
          // control can't leave this one scrolled off.
          await expect
            .poll(
              () => {
                if (!atRest) el.scrollIntoView({ block: "nearest" });
                return hitTestsToSelf(el);
              },
              { timeout: 2000 },
            )
            .toBe(true);
        }
      } finally {
        document.documentElement.style.removeProperty("--ui-scale");
        restore();
      }
    },
  );

  it("keeps the prompt controls reachable regardless of a tall notices column", async () => {
    const { restore } = installFakeViewport(360, 0);
    try {
      await page.viewport(375, 667);
      // Diverged upstream renders a notice into the (scrollable) notices column.
      mockBranchStatus.mockResolvedValue({
        behind: 9,
        ahead: 4,
        diverged: true,
        hasUpstream: true,
        localExists: true,
      });
      mockListRepos.mockResolvedValue({ repos: [], recentWindowDays: 30 });
      render(NewTask, {
        props: { onsubmit: vi.fn(), initialRepoPath: "/repo", initialPrompt: LONG_PROMPT },
      });
      await expect.poll(() => document.querySelector(".nt-upstream")).toBeTruthy();

      // The notice lives in the notices scroller, not among the pinned controls.
      const notices = document.querySelector<HTMLElement>(".nt-notices")!;
      expect(notices.contains(document.querySelector(".nt-upstream"))).toBe(true);
      expect(notices.contains(document.querySelector(".seg-row"))).toBe(false);
      // Controls remain reachable regardless of the notices.
      document.querySelector<HTMLElement>(".seg-row")!.scrollIntoView({ block: "nearest" });
      await expect
        .poll(() => hitTestsToSelf(document.querySelector<HTMLElement>(".seg-row")!))
        .toBe(true);
    } finally {
      restore();
    }
  });

  it("keeps the field bounded and never overlapping the toolbar with a long prompt", async () => {
    const { restore } = installFakeViewport(300, 0);
    try {
      await page.viewport(390, 844);
      mockListRepos.mockResolvedValue({ repos: [], recentWindowDays: 30 });
      render(NewTask, {
        props: { onsubmit: vi.fn(), initialPrompt: LONG_PROMPT, initialRepoPath: "/repo" },
      });
      await expect.poll(() => document.querySelector(".prompt-block")).toBeTruthy();

      const block = document.querySelector<HTMLElement>(".prompt-block")!;
      const ta = textarea();
      const toolbar = document.querySelector<HTMLElement>(".toolbar")!;
      // The block is not clipped — the menus that render inside it must not be cut off.
      expect(getComputedStyle(block).overflow).toBe("visible");
      // The textarea scrolls its own content (bounded), rather than growing the block.
      expect(ta.scrollHeight).toBeGreaterThan(ta.clientHeight);
      // The textarea never overlaps the pinned toolbar below it.
      expect(ta.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        toolbar.getBoundingClientRect().top + 1,
      );
    } finally {
      restore();
    }
  });

  it("never clips the CTA away at the worst geometry", async () => {
    const { restore } = installFakeViewport(200, 0);
    try {
      mockPointer(true);
      document.documentElement.style.setProperty("--ui-scale", "1.5");
      await page.viewport(852, 393);
      mockListRepos.mockResolvedValue({ repos: [], recentWindowDays: 30 });
      render(NewTask, {
        props: {
          onsubmit: vi.fn(),
          initialRepoPath: "/repo",
          initialPrompt: LONG_PROMPT,
          holdLikely: true,
        },
      });
      await expect.poll(() => document.querySelector(".run-dual")).toBeTruthy();
      // Coarse pointer + occluded viewport + focused prompt is the 7A COMPOSE state,
      // which intentionally folds the CTA behind Next →. This test asserts the
      // scroll-backstop of the NON-compose pinned layout, so drop prompt focus.
      document.querySelector<HTMLTextAreaElement>("#nt-prompt")!.blur();
      await expect.poll(() => document.querySelector(".card.composing")).toBeNull();

      // Dual CTA lays out in a ROW in the short-and-touch branch (buys back vertical space).
      const hold = document.querySelector<HTMLElement>("button.run-hold")!;
      const anyway = document.querySelector<HTMLElement>("button.run-anyway")!;
      expect(
        Math.abs(hold.getBoundingClientRect().top - anyway.getBoundingClientRect().top),
      ).toBeLessThan(2);

      // At a 200px region the pinned set can exceed it — the card scrolls so the CTA stays
      // REACHABLE (not clipped away). Reveal it, then hit-test.
      anyway.scrollIntoView({ block: "nearest" });
      await expect.poll(() => hitTestsToSelf(anyway)).toBe(true);
    } finally {
      document.documentElement.style.removeProperty("--ui-scale");
      restore();
    }
  });

  it("keeps the notices column at zero height when no notice fires (keyboard down)", async () => {
    await page.viewport(390, 844);
    mockListRepos.mockResolvedValue({ repos: [], recentWindowDays: 30 });
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo" } });
    await expect.poll(() => document.querySelector(".nt-notices")).toBeTruthy();

    const notices = document.querySelector<HTMLElement>(".nt-notices")!;
    const block = document.querySelector<HTMLElement>(".prompt-block")!;
    // Empty notices cost no height (poll: the upstream check briefly shows a "checking"
    // line before it settles to no notice); the hero takes the card's free space.
    await expect.poll(() => notices.getBoundingClientRect().height).toBeLessThan(1);
    expect(block.getBoundingClientRect().height).toBeGreaterThan(300);
  });

  it("leaves the desktop layout scrolling as a whole column", async () => {
    await page.viewport(1280, 900);
    mockListRepos.mockResolvedValue({ repos: [], recentWindowDays: 30 });
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo" } });
    await expect.poll(() => document.querySelector(".rail")).toBeTruthy();
    // Desktop keeps the rail, the notices wrapper is transparent (display:contents), and
    // `.left` remains the scroller.
    expect(getComputedStyle(document.querySelector<HTMLElement>(".nt-notices")!).display).toBe(
      "contents",
    );
    expect(getComputedStyle(document.querySelector<HTMLElement>(".left")!).overflowY).toBe("auto");
  });
});

// #1854 dropped the issue/command picker (PromptSources) on mobile — the only path left was
// typing `#`. These fixtures cover the restored mobile sources sheet: the toolbar trigger, the
// sheet's scroll chain, the focus contract, and a11y floors.
describe("NewTask mobile sources sheet", () => {
  class FakeVisualViewport extends EventTarget {
    height: number;
    offsetTop: number;
    scale = 1; // real VisualViewport always reports scale; the 7A occlusion gate reads it
    constructor(height: number, offsetTop = 0) {
      super();
      this.height = height;
      this.offsetTop = offsetTop;
    }
  }
  function installFakeViewport(height: number, offsetTop = 0) {
    const fake = new FakeVisualViewport(height, offsetTop);
    const prev = Object.getOwnPropertyDescriptor(window, "visualViewport");
    Object.defineProperty(window, "visualViewport", { configurable: true, value: fake });
    const restore = () => {
      if (prev) Object.defineProperty(window, "visualViewport", prev);
      else delete (window as unknown as { visualViewport?: unknown }).visualViewport;
    };
    return { fake, restore };
  }
  const srcBtn = () => document.querySelector<HTMLButtonElement>(".sources-btn");
  const psWrap = () => document.querySelector<HTMLElement>(".ps-wrap");

  it("scrolls on a touch swipe in landscape without selecting or opening the context menu", async () => {
    const session = cdp();
    // Touch events can be dispatched without changing Chromium's pointer/hover capabilities.
    mockPointer(true);
    await page.viewport(852, 393);
    seedIssues(Array.from({ length: 50 }, (_, i) => mkIssue(i + 1)));
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo" } });
    await expect.poll(() => srcBtn()).toBeTruthy();
    await page.elementLocator(srcBtn()!).click();
    await expect.poll(() => document.querySelectorAll(".sheet .issue-list-row").length).toBe(50);
    const body = document.querySelector<HTMLElement>(".sheet .ps-body")!;
    const r = body.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.bottom - 20;
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y }],
    });
    for (const dy of [20, 40, 60, 80]) {
      await session.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x, y: y - dy }],
      });
    }
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(() => body.scrollTop).toBeGreaterThan(0);
    expect(psWrap()).not.toBeNull();
    expect(document.querySelector(".issue-ref, [role=menu]")).toBeNull();
    expect(window.matchMedia("(hover: hover) and (pointer: fine)").matches).toBe(true);
  });

  it("keeps the command search visible while the keyboard-shortened list scrolls", async () => {
    const { restore } = installFakeViewport(320);
    try {
      await page.viewport(375, 667);
      seedIssues([mkIssue(1)]);
      mockGetCommands.mockResolvedValue({
        commands: Array.from({ length: 50 }, (_, i) => ({
          name: `command-${i}`,
          description: "Description",
          scope: "project",
        })),
      });
      render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo" } });
      await expect.poll(() => srcBtn()).toBeTruthy();
      await page.elementLocator(srcBtn()!).click();
      await page.getByRole("button", { name: m.promptsources_commands_tab(), exact: true }).click();
      await expect.poll(() => document.querySelectorAll(".sheet .ps-body .row").length).toBe(50);
      const body = document.querySelector<HTMLElement>(".sheet .ps-body")!;
      const search = document.querySelector<HTMLElement>(".sheet .ps-filter-bar")!;
      const top = search.getBoundingClientRect().top;
      body.scrollTop = body.scrollHeight;
      await expect.poll(() => body.scrollTop).toBeGreaterThan(0);
      expect(search.getBoundingClientRect().top).toBeCloseTo(top, 0);
      expect(body.getBoundingClientRect().bottom).toBeLessThanOrEqual(320);
      await page
        .getByRole("textbox", { name: m.promptsources_commands_filter() })
        .fill("command-49");
      await expect.poll(() => document.querySelectorAll(".sheet .ps-body .row").length).toBe(1);
    } finally {
      restore();
    }
  });

  it.each([
    [320, 568],
    [375, 667],
    [430, 932],
  ])("browses every issue with an unclipped German header at %i×%i", async (width, height) => {
    overwriteGetLocale(() => "de");
    await page.viewport(width, height);
    seedIssues(Array.from({ length: 50 }, (_, i) => mkIssue(i + 1, `scroll-issue-${i + 1}`)));
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo" } });
    await expect.poll(() => srcBtn()).toBeTruthy();
    await page.elementLocator(srcBtn()!).click();
    await expect.poll(() => document.querySelectorAll(".sheet .issue-list-row").length).toBe(50);

    const head = document.querySelector<HTMLElement>(".sheet .ps-head")!;
    const body = document.querySelector<HTMLElement>(".sheet .ps-body")!;
    expect(head.scrollWidth).toBeLessThanOrEqual(head.clientWidth + 1);
    for (const control of head.querySelectorAll<HTMLElement>(".tab, .filter-chip")) {
      const r = control.getBoundingClientRect();
      expect(r.left).toBeGreaterThanOrEqual(0);
      expect(r.right).toBeLessThanOrEqual(width);
      expectMinPx(r.height, 44, "source control");
    }
    expect(body.clientHeight).toBeGreaterThanOrEqual(44);
    expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
    const headTop = head.getBoundingClientRect().top;
    body.scrollTop = body.scrollHeight;
    await expect.poll(() => body.scrollTop).toBeGreaterThan(0);
    const last = body.querySelector<HTMLElement>(".issue-list-row:last-child")!;
    expect(last.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      body.getBoundingClientRect().bottom + 1,
    );
    expect(head.getBoundingClientRect().top).toBeCloseTo(headTop, 0);
    await page.elementLocator(last).click();
    await expect.poll(() => psWrap()).toBeNull();
    expect(document.querySelector(".issue-ref")?.textContent).toContain("scroll-issue-50");
  });

  it("opens the sheet from the toolbar trigger and lists issues", async () => {
    await page.viewport(390, 844);
    seedIssues([mkIssue(1, "alpha"), mkIssue(2, "bravo")]);
    mockListRepos.mockResolvedValue({ repos: [], recentWindowDays: 30 });
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo" } });
    await expect.poll(() => srcBtn()).toBeTruthy();

    srcBtn()!.click();
    await expect.poll(() => psWrap()).toBeTruthy();
    await expect.poll(() => document.querySelector(".sheet")?.textContent).toContain("alpha");
  });

  it("attaches an issue on pick and closes the sheet (issue-ref visible)", async () => {
    const { restore } = installFakeViewport(440, 0);
    try {
      await page.viewport(390, 844);
      seedIssues([mkIssue(7, "charlie")]);
      mockListRepos.mockResolvedValue({ repos: [], recentWindowDays: 30 });
      render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo" } });
      await expect.poll(() => srcBtn()).toBeTruthy();
      srcBtn()!.click();
      await expect.poll(() => document.querySelector(".sheet .issue-list-row")).toBeTruthy();

      document.querySelector<HTMLElement>(".sheet .issue-list-row")!.click();
      // Sheet closes and the issue attaches.
      await expect.poll(() => document.querySelector(".ps-wrap")).toBeNull();
      const ref = document.querySelector<HTMLElement>(".issue-ref");
      expect(ref?.textContent).toContain("charlie");
      // The attached-issue row is visible in the keyboard-shrunk region (rect-based).
      const r = ref!.getBoundingClientRect();
      expect(r.top).toBeGreaterThanOrEqual(0);
      expect(r.bottom).toBeLessThanOrEqual(440 + 1);
    } finally {
      restore();
    }
  });

  it("honors the single-active-sheet invariant", async () => {
    await page.viewport(390, 844);
    seedIssues([mkIssue(1)]);
    mockListRepos.mockResolvedValue({ repos: [], recentWindowDays: 30 });
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo" } });
    await expect.poll(() => document.querySelector(".engine-summary")).toBeTruthy();

    document.querySelector<HTMLButtonElement>(".engine-summary")!.click();
    await expect.poll(() => document.querySelector(".sheet")).toBeTruthy();
    // Opening the sources sheet replaces the engine sheet — never two at once.
    srcBtn()!.click();
    await expect.poll(() => document.querySelector(".ps-wrap")).toBeTruthy();
    expect(document.querySelectorAll(".sheet").length).toBe(1);
  });

  it("follows the focus contract: prompt-writing pick focuses the prompt, issue pick does not", async () => {
    await page.viewport(390, 844);
    mockGetCommands.mockResolvedValue({
      commands: [{ name: "plan", description: "make a plan", scope: "project" }],
    });
    seedIssues([mkIssue(3, "delta")]);
    mockListRepos.mockResolvedValue({ repos: [], recentWindowDays: 30 });
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo" } });
    await expect.poll(() => srcBtn()).toBeTruthy();

    // Issue pick: focus is NOT stolen — use:dialog restores it to the trigger button.
    // Focus the trigger first (a real tap focuses it; a synthetic click does not).
    srcBtn()!.focus();
    srcBtn()!.click();
    await expect.poll(() => document.querySelector(".sheet .issue-list-row")).toBeTruthy();
    document.querySelector<HTMLElement>(".sheet .issue-list-row")!.click();
    await expect.poll(() => document.activeElement?.classList.contains("sources-btn")).toBe(true);

    // Command pick: seeds the prompt and focuses the textarea with the caret at the end.
    srcBtn()!.focus();
    srcBtn()!.click();
    await expect
      .poll(() => document.querySelectorAll(".sheet .tab").length)
      .toBeGreaterThanOrEqual(2);
    // Switch to the Commands tab, then pick the command row.
    const tabs = document.querySelectorAll<HTMLButtonElement>(".sheet .tab");
    tabs[tabs.length - 1].click();
    await expect
      .poll(() => document.querySelector<HTMLElement>(".sheet .ps-body .row"))
      .toBeTruthy();
    document.querySelector<HTMLElement>(".sheet .ps-body .row")!.click();
    await expect.poll(() => document.activeElement?.id).toBe("nt-prompt");
    const ta = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    expect(ta.selectionStart).toBe(ta.value.length);
  });

  it("makes .ps-body the sole scroller with a sticky head", async () => {
    // Short region so the issue list overflows `.ps-body` regardless of how many rows the
    // persisted "mine & unassigned" filter leaves.
    const { restore } = installFakeViewport(240, 0);
    try {
      await page.viewport(375, 667);
      seedIssues(Array.from({ length: 12 }, (_, i) => mkIssue(i + 1, `issue-${i}`)));
      mockListRepos.mockResolvedValue({ repos: [], recentWindowDays: 30 });
      render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo" } });
      await expect.poll(() => srcBtn()).toBeTruthy();
      srcBtn()!.click();
      await expect
        .poll(() => document.querySelectorAll(".sheet .issue-list-row").length)
        .toBeGreaterThan(2);

      const sheetBody = document.querySelector<HTMLElement>(".sheet-body")!;
      const psBody = document.querySelector<HTMLElement>(".ps-body")!;
      const psHead = document.querySelector<HTMLElement>(".ps-head")!;
      // Structural: `.ps-body` is the scroller; `.sheet-body` is not (the override
      // reversed the default so `.ps-filter-bar`'s sticky sticks to a moving box).
      expect(getComputedStyle(psBody).overflowY).toBe("auto");
      expect(getComputedStyle(sheetBody).overflow).toBe("hidden");
      // Functional: the list overflows `.ps-body`, not `.sheet-body`.
      await expect.poll(() => psBody.scrollHeight > psBody.clientHeight).toBe(true);
      expect(sheetBody.scrollHeight).toBeLessThanOrEqual(sheetBody.clientHeight + 1);

      // The head (tabs + filter) stays put when the rows scroll.
      const headTop = psHead.getBoundingClientRect().top;
      psBody.scrollTop = psBody.scrollHeight;
      await expect.poll(() => psBody.scrollTop).toBeGreaterThan(0);
      expect(Math.abs(psHead.getBoundingClientRect().top - headTop)).toBeLessThan(1);
    } finally {
      restore();
    }
  });

  it("keeps the engine sheet's own .sheet-body scroller (the :has scope did not leak)", async () => {
    await page.viewport(390, 640);
    mockListRepos.mockResolvedValue({ repos: [], recentWindowDays: 30 });
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo" } });
    await expect.poll(() => document.querySelector(".engine-summary")).toBeTruthy();
    document.querySelector<HTMLButtonElement>(".engine-summary")!.click();
    await expect.poll(() => document.querySelector(".sheet-body")).toBeTruthy();
    // No .ps-wrap here, so the override must not apply — the sheet-body stays the scroller.
    expect(document.querySelector(".ps-wrap")).toBeNull();
    expect(getComputedStyle(document.querySelector<HTMLElement>(".sheet-body")!).overflowY).toBe(
      "auto",
    );
  });

  it("meets the 44px tap-target floor for the sheet's primary controls", async () => {
    await page.viewport(390, 844);
    seedIssues([mkIssue(1, "echo")]);
    mockListRepos.mockResolvedValue({ repos: [], recentWindowDays: 30 });
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo" } });
    await expect.poll(() => srcBtn()).toBeTruthy();
    // The trigger button itself.
    expectMinPx(srcBtn()!.getBoundingClientRect().height, 44, "sources-btn");
    srcBtn()!.click();
    await expect.poll(() => document.querySelector(".sheet .tab")).toBeTruthy();
    for (const sel of [".tab", ".issue-list-row", ".filter-chip"]) {
      const el = document.querySelector<HTMLElement>(`.sheet ${sel}`)!;
      expectMinPx(el.getBoundingClientRect().height, 44, sel);
    }
  });

  it("does not wrap the toolbar with the trigger + an attachment chip at 375px", async () => {
    await page.viewport(375, 667);
    mockListRepos.mockResolvedValue({ repos: [], recentWindowDays: 30 });
    render(NewTask, {
      props: {
        onsubmit: vi.fn(),
        initialRepoPath: "/repo",
        initialImages: [{ path: "/staged/a.png", name: "a.png" }],
      },
    });
    await expect.poll(() => srcBtn()).toBeTruthy();
    // Single row: the trigger sits on the same line as the attach button (no wrap).
    const attach = document.querySelector<HTMLElement>(".tool-btn")!;
    expect(
      Math.abs(srcBtn()!.getBoundingClientRect().top - attach.getBoundingClientRect().top),
    ).toBeLessThan(8);
  });

  it("shows plain hint text (not a button) when no repo is selected", async () => {
    await page.viewport(390, 844);
    mockListRepos.mockResolvedValue({ repos: [], recentWindowDays: 30 });
    render(NewTask, { props: { onsubmit: vi.fn() } });
    await expect.poll(() => document.querySelector(".char-count")).toBeTruthy();
    expect(document.querySelector(".sources-btn")).toBeNull();
  });

  it("positions the filter popover inside the keyboard-visible region", async () => {
    const REGION = 420;
    const { restore } = installFakeViewport(REGION, 0);
    try {
      await page.viewport(375, 667);
      seedIssues([mkIssue(1, "foxtrot"), mkIssue(2, "golf")]);
      mockListRepos.mockResolvedValue({ repos: [], recentWindowDays: 30 });
      render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo" } });
      await expect.poll(() => srcBtn()).toBeTruthy();
      srcBtn()!.click();
      await expect.poll(() => document.querySelector(".filter-chip")).toBeTruthy();
      document.querySelector<HTMLButtonElement>(".filter-chip")!.click();
      await expect.poll(() => document.querySelector(".filter-popover")).toBeTruthy();

      const panel = document.querySelector<HTMLElement>(".filter-popover")!;
      await expect.poll(() => panel.getBoundingClientRect().height).toBeGreaterThan(0);
      const r = panel.getBoundingClientRect();
      expect(r.top).toBeGreaterThanOrEqual(0);
      expect(r.bottom).toBeLessThanOrEqual(REGION + 1);
    } finally {
      restore();
    }
  });
});

// ── 7A keyboard-compose state ────────────────────────────────────────────────
// While the keyboard is REALLY up (visualViewport occlusion > 100 CSS px at
// scale-corrected geometry) on a coarse-pointer mobile layout with the prompt
// focused, the modal collapses to the compose state: confirmed controls fold
// away and a pinned action row (attach · hide keyboard · Next →) appears. The
// harness can't raise a real keyboard, so a mutable fake visualViewport (with
// scale, for the pinch-zoom exclusion) drives the gate.
describe("NewTask 7A keyboard-compose state", () => {
  class FakeVisualViewport extends EventTarget {
    height: number;
    offsetTop: number;
    scale: number;
    constructor(height: number, offsetTop = 0, scale = 1) {
      super();
      this.height = height;
      this.offsetTop = offsetTop;
      this.scale = scale;
    }
  }

  function installFakeViewport(height: number) {
    const fake = new FakeVisualViewport(height);
    const prev = Object.getOwnPropertyDescriptor(window, "visualViewport");
    Object.defineProperty(window, "visualViewport", { configurable: true, value: fake });
    const restore = () => {
      if (prev) Object.defineProperty(window, "visualViewport", prev);
      else delete (window as unknown as { visualViewport?: unknown }).visualViewport;
    };
    return { fake, restore };
  }

  const composingCard = () => document.querySelector(".card.composing");
  const promptField = () => document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
  const hideKbButton = () =>
    document.querySelector<HTMLButtonElement>(
      `.compose-actions [aria-label="${m.newtask_compose_hide_keyboard_aria()}"]`,
    )!;
  const nextButton = () => document.querySelector<HTMLButtonElement>(".ca-next")!;
  /** Computed display of the first match — compose folds content via CSS, not unmounts. */
  const displayOf = (sel: string) => {
    const el = document.querySelector<HTMLElement>(sel);
    return el ? getComputedStyle(el).display : "(absent)";
  };
  const pointerdown = (el: HTMLElement) =>
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
  /** Two animation frames — lets a state flip that ISN'T supposed to happen surface. */
  const settle = () =>
    new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));

  const composeRepo = {
    name: "compose-repo",
    path: "/repo/compose",
    display: "compose-repo",
    realPath: "/repo/compose",
  };
  /** Second repo, so the compose-state repo switch has somewhere to go. */
  const otherRepo = {
    name: "other-repo",
    path: "/repo/other",
    display: "other-repo",
    realPath: "/repo/other",
  };

  async function mountMobile(
    extra: Record<string, unknown> = {},
    coarse = true,
    repos: RepoEntry[] = [composeRepo],
  ) {
    mockPointer(coarse);
    await page.viewport(390, 844);
    const { fake, restore } = installFakeViewport(window.innerHeight);
    mockListRepos.mockResolvedValue({ repos, recentWindowDays: 30 });
    render(NewTask, { props: base({ initialRepoPath: "/repo/compose", ...extra }) });
    await expect.poll(() => document.querySelector(".ctx-chip")).toBeTruthy();
    return { fake, restore };
  }

  function setOcclusion(fake: FakeVisualViewport, occlusion: number, scale = 1) {
    // occlusion is the CSS-px height hidden by the keyboard at scale 1; for the
    // pinch-zoom case pass the visual height directly via scale ≠ 1 semantics.
    fake.height = (window.innerHeight - occlusion) / scale;
    fake.scale = scale;
    fake.dispatchEvent(new Event("resize"));
  }

  async function enterCompose(fake: FakeVisualViewport) {
    promptField().focus();
    setOcclusion(fake, 300);
    await expect.poll(() => composingCard()).toBeTruthy();
  }

  it("collapses to compose only when focused AND the keyboard is open, folding confirmed controls", async () => {
    const { fake, restore } = await mountMobile();
    try {
      // Focus alone (the modal autofocuses on open) must not fold anything.
      promptField().focus();
      await settle();
      expect(composingCard()).toBeNull();
      expect(displayOf(".cfoot")).not.toBe("none");

      setOcclusion(fake, 300);
      await expect.poll(() => composingCard()).toBeTruthy();
      // Confirmed controls fold away…
      expect(displayOf(".seg-row")).toBe("none");
      expect(displayOf(".engine-summary")).toBe("none");
      expect(displayOf(".cfoot")).toBe("none");
      expect(displayOf(".toolbar")).toBe("none");
      // …the pinned action row and the in-field meta line appear…
      expect(document.querySelectorAll(".compose-actions button").length).toBe(3);
      expect(displayOf(".compose-meta")).not.toBe("none");
      // …and the header compresses to the read-only context line.
      expect(document.querySelector(".ctx-line")).toBeTruthy();
      expect(document.querySelector(".ctx-chip")).toBeNull();
      expect(document.querySelector(".ctx-line")?.textContent).toContain("compose-repo");
      expect(document.querySelector(".ctx-line")?.textContent).toContain(m.newtask_gate_off());
    } finally {
      restore();
    }
  });

  it("Next → blurs the prompt back to the full modal without submitting", async () => {
    const onsubmit = vi.fn();
    const { fake, restore } = await mountMobile({ onsubmit });
    try {
      await enterCompose(fake);
      pointerdown(nextButton());
      await expect.poll(() => composingCard()).toBeNull();
      expect(document.activeElement).not.toBe(promptField());
      // iOS drops the keys on blur; once the viewport restores, everything is back.
      setOcclusion(fake, 0);
      await expect.poll(() => displayOf(".cfoot")).not.toBe("none");
      expect(displayOf(".seg-row")).not.toBe("none");
      expect(displayOf(".engine-summary")).not.toBe("none");
      expect(document.querySelector(".ctx-chip")).toBeTruthy();
      expect(onsubmit).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("exits compose when the keyboard closes even while the prompt stays focused", async () => {
    const { fake, restore } = await mountMobile();
    try {
      await enterCompose(fake);
      setOcclusion(fake, 0);
      await expect.poll(() => composingCard()).toBeNull();
      expect(document.activeElement).toBe(promptField());
    } finally {
      restore();
    }
  });

  it("never composes on a fine-pointer device, even at mobile width with a shrunken viewport", async () => {
    const { fake, restore } = await mountMobile({}, false);
    try {
      promptField().focus();
      setOcclusion(fake, 300);
      // The overlay mirror still runs (mobile width) — proves the resize was seen…
      await expect
        .poll(() => document.querySelector<HTMLElement>(".overlay")!.style.height)
        .toBe(`${window.innerHeight - 300}px`);
      await settle();
      // …but compose never activates without a coarse pointer.
      expect(composingCard()).toBeNull();
      expect(displayOf(".cfoot")).not.toBe("none");
    } finally {
      restore();
    }
  });

  it("treats pinch zoom and sub-threshold shrink as keyboard-closed; the 100px bound is strict", async () => {
    const { fake, restore } = await mountMobile();
    try {
      promptField().focus();

      // Pure pinch zoom: vv.height halves but scale doubles → occlusion ≈ 0.
      setOcclusion(fake, 0, 2);
      await settle();
      expect(composingCard()).toBeNull();

      // Browser-chrome-equivalent shrink (80 px) stays below the threshold.
      setOcclusion(fake, 80);
      await settle();
      expect(composingCard()).toBeNull();

      // Exactly 100 px is still closed (strictly-greater contract) …
      setOcclusion(fake, 100);
      await settle();
      expect(composingCard()).toBeNull();

      // … 101 px is open.
      setOcclusion(fake, 101);
      await expect.poll(() => composingCard()).toBeTruthy();
    } finally {
      restore();
    }
  });

  it("resets the keyboard state on breakpoint change and re-enters mobile non-composing", async () => {
    const { fake, restore } = await mountMobile();
    try {
      await enterCompose(fake);

      // Crossing to desktop tears the viewport effect down: compose and the stale
      // keyboard-open flag must both clear.
      await page.viewport(1280, 900);
      await expect.poll(() => document.querySelector(".rail")).toBeTruthy();
      expect(composingCard()).toBeNull();

      // Back to mobile with an UNshrunken viewport: focus alone stays non-compose.
      fake.height = 844;
      fake.scale = 1;
      await page.viewport(390, 844);
      await expect.poll(() => document.querySelector(".ctx-chip")).toBeTruthy();
      promptField().focus();
      await settle();
      expect(composingCard()).toBeNull();
    } finally {
      restore();
    }
  });

  it("attach in the action row keeps the prompt focused and opens the file picker", async () => {
    const { fake, restore } = await mountMobile();
    try {
      await enterCompose(fake);
      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!;
      const clickSpy = vi.spyOn(fileInput, "click").mockImplementation(() => {});
      const attach = document.querySelector<HTMLButtonElement>(".compose-actions .ca-btn")!;
      await page.elementLocator(attach).click();
      await expect.poll(() => clickSpy.mock.calls.length).toBe(1);
      // The trusted pointerdown was prevented: focus never left the textarea.
      expect(document.activeElement).toBe(promptField());
      expect(composingCard()).toBeTruthy();
    } finally {
      restore();
    }
  });

  it("live char count in the compose meta line", async () => {
    const { fake, restore } = await mountMobile();
    try {
      await enterCompose(fake);
      expect(document.querySelector(".cm-count")?.textContent).toBe(
        m.newtask_char_count({ count: 0 }),
      );
      promptField().value = "hello";
      promptField().dispatchEvent(new Event("input", { bubbles: true }));
      await expect
        .poll(() => document.querySelector(".cm-count")?.textContent)
        .toBe(m.newtask_char_count({ count: 5 }));
    } finally {
      restore();
    }
  });

  it("keeps an upload error visible inside the compose layout", async () => {
    mockUploadFile.mockRejectedValue(new Error("boom"));
    const { fake, restore } = await mountMobile();
    try {
      await enterCompose(fake);
      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!;
      const file = new File(["x"], "broken.txt", { type: "text/plain" });
      Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));

      await expect.poll(() => document.querySelector(".err")).toBeTruthy();
      // Retained by design: attach is usable during compose, so its failure must show.
      expect(composingCard()).toBeTruthy();
      expect(displayOf(".err")).not.toBe("none");
      const err = document.querySelector<HTMLElement>(".err")!.getBoundingClientRect();
      const hero = document.querySelector<HTMLElement>(".hero")!.getBoundingClientRect();
      const actions = document
        .querySelector<HTMLElement>(".compose-actions")!
        .getBoundingClientRect();
      expect(err.top).toBeGreaterThanOrEqual(hero.top);
      expect(err.bottom).toBeLessThanOrEqual(actions.bottom);
    } finally {
      restore();
    }
  });

  it("folds the relaunch notes during compose and restores them on exit", async () => {
    const { fake, restore } = await mountMobile({ relaunch: true, initialPrompt: "retry this" });
    try {
      await expect.poll(() => document.querySelector(".relaunch-note")).toBeTruthy();
      await enterCompose(fake);
      expect(displayOf(".relaunch-note")).toBe("none");
      expect(displayOf(".field-note")).toBe("none");
      setOcclusion(fake, 0);
      await expect.poll(() => displayOf(".relaunch-note")).not.toBe("none");
      expect(displayOf(".field-note")).not.toBe("none");
    } finally {
      restore();
    }
  });

  it("slash-command pick keeps focus and compose active", async () => {
    mockGetCommands.mockResolvedValue({ commands: [slashCommand("review", ["claude"])] });
    const { fake, restore } = await mountMobile();
    try {
      await enterCompose(fake);
      promptField().value = "/rev";
      promptField().dispatchEvent(new Event("input", { bubbles: true }));
      await expect.element(page.getByText("/review")).toBeVisible();
      await page.getByText("/review").click(); // mousedown-pick, preventDefault keeps focus
      await expect.poll(() => promptField().value).toBe("/review ");
      expect(document.activeElement).toBe(promptField());
      expect(composingCard()).toBeTruthy();
      expect(document.querySelector(".sc-panel")).toBeNull();
    } finally {
      restore();
    }
  });

  it("issue pick keeps compose active and defers the ref row until Next →", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [
        {
          number: 42,
          title: "Fix crash",
          body: "",
          url: "https://example.com/i/42",
          labels: [],
          createdAt: 0,
          assignees: [],
        },
      ],
      viewer: null,
    });
    const { fake, restore } = await mountMobile();
    try {
      await enterCompose(fake);
      promptField().value = "#4";
      promptField().dispatchEvent(new Event("input", { bubbles: true }));
      await expect.element(page.getByText("Fix crash")).toBeVisible();
      await page.getByText("Fix crash").click(); // mousedown-pick
      // The ref is attached but its confirmation row stays folded while composing.
      await expect.poll(() => document.querySelector(".issue-ref")).toBeTruthy();
      expect(displayOf(".issue-ref")).toBe("none");
      expect(document.activeElement).toBe(promptField());
      expect(composingCard()).toBeTruthy();

      pointerdown(nextButton());
      await expect.poll(() => composingCard()).toBeNull();
      setOcclusion(fake, 0);
      await expect.poll(() => displayOf(".issue-ref")).not.toBe("none");
      expect(document.querySelector(".issue-ref")?.textContent).toContain("#42");
    } finally {
      restore();
    }
  });

  it("a real blur with a menu open dismisses menu and compose together, without a pick", async () => {
    mockGetCommands.mockResolvedValue({ commands: [slashCommand("review", ["claude"])] });
    const { fake, restore } = await mountMobile();
    try {
      await enterCompose(fake);
      promptField().value = "/rev";
      promptField().dispatchEvent(new Event("input", { bubbles: true }));
      await expect.element(page.getByText("/review")).toBeVisible();

      pointerdown(hideKbButton());
      await expect.poll(() => composingCard()).toBeNull();
      expect(document.querySelector(".sc-panel")).toBeNull();
      expect(promptField().value).toBe("/rev"); // no pick was applied
    } finally {
      restore();
    }
  });

  // Switching repo mid-compose used to cost five taps and drop the soft keyboard twice:
  // the context line was inert (tap 1 only blurred), a pick left the sheet open (tap 4
  // dismissed it) and the prompt unfocused (tap 5). These pin the two-tap replacement.
  describe("compose-state repo switching", () => {
    const repoSeg = () => document.querySelector<HTMLButtonElement>(".ctx-seg-repo")!;
    const engineSeg = () => document.querySelector<HTMLButtonElement>(".ctx-seg-engine")!;

    async function mountTwoRepos() {
      return mountMobile({ initialRepoPath: composeRepo.path }, true, [composeRepo, otherRepo]);
    }

    it("one tap on the repo segment opens the sheet, the repo panel and focuses the filter", async () => {
      const { fake, restore } = await mountTwoRepos();
      try {
        await enterCompose(fake);
        expect(repoSeg().getAttribute("aria-expanded")).toBe("false");
        expect(repoSeg().getAttribute("aria-haspopup")).toBe("dialog");

        repoSeg().click();

        // Asserted synchronously — no await, no poll. openRepoPicker flushes both
        // renders inside the click handler so the focus stays in the gesture's own call
        // stack (a soft keyboard only rises for an in-stack focus()). An async hop here
        // fails these rather than silently costing the keyboard on a real device.
        expect(document.querySelector(".ctx-sheet")).toBeTruthy();
        expect(document.querySelector(".ctx-sheet .rs-panel")).toBeTruthy();
        expect(document.activeElement).toBe(document.querySelector(".ctx-sheet .rs-filter"));
      } finally {
        restore();
      }
    });

    it("a repo pick closes the sheet and puts the caret back in the prompt", async () => {
      const { fake, restore } = await mountTwoRepos();
      try {
        await enterCompose(fake);
        promptField().value = "half a thought";
        promptField().dispatchEvent(new Event("input", { bubbles: true }));
        repoSeg().click();
        await expect
          .poll(() =>
            Array.from(document.querySelectorAll<HTMLLIElement>('.ctx-sheet [role="option"]')).find(
              (el) => el.textContent?.includes("other-repo"),
            ),
          )
          .toBeTruthy();

        Array.from(document.querySelectorAll<HTMLLIElement>('.ctx-sheet [role="option"]'))
          .find((el) => el.textContent?.includes("other-repo"))!
          .click();

        // Synchronous again: selectRepo flushSync's the unmount so its focus() lands in
        // the tap's own stack and the keyboard comes straight back. Caret at the end, so
        // dictation resumes where it left off rather than at position 0.
        expect(document.querySelector(".ctx-sheet")).toBeNull();
        expect(document.activeElement).toBe(promptField());
        expect(promptField().selectionStart).toBe("half a thought".length);
      } finally {
        restore();
      }
    });

    it("the engine segment opens the engine sheet", async () => {
      const { fake, restore } = await mountTwoRepos();
      try {
        await enterCompose(fake);
        expect(engineSeg().getAttribute("aria-expanded")).toBe("false");

        engineSeg().click();

        await expect.poll(() => document.querySelector(".sheet .group")).toBeTruthy();
        expect(document.querySelector(".ctx-sheet")).toBeNull();
      } finally {
        restore();
      }
    });

    // The blur guards are the whole keyboard contract, and a bare `.click()` dispatches
    // NO pointer events — every other test here would pass with the guards deleted. So
    // these two drive real CDP input, where pointerdown's default focus action actually
    // runs: unguarded, the focused element blurs mid-tap and the flow breaks outright.
    it("real taps do not blur their field: the segment survives, the filter keeps focus", async () => {
      const { fake, restore } = await mountTwoRepos();
      try {
        await enterCompose(fake);

        // The guard is declared…
        const down = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
        repoSeg().dispatchEvent(down);
        expect(down.defaultPrevented).toBe(true);

        // …and it is what keeps the segment alive long enough to be clicked. Without it
        // the pointerdown blurs the prompt, `composing` flips false, the whole .ctx-line
        // unmounts before pointerup, and the click never lands on anything.
        await page.elementLocator(repoSeg()).click();
        await expect.poll(() => document.querySelector(".ctx-sheet")).toBeTruthy();

        // Same story one level down: the option row is tabindex="-1", so an unguarded
        // tap focuses it and blurs .rs-filter — retracting the keyboard before pick().
        const filter = document.querySelector<HTMLInputElement>(".ctx-sheet .rs-filter")!;
        expect(document.activeElement).toBe(filter);
        const row = Array.from(
          document.querySelectorAll<HTMLLIElement>('.ctx-sheet [role="option"]'),
        ).find((el) => el.textContent?.includes("other-repo"))!;
        const rowDown = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
        row.dispatchEvent(rowDown);
        expect(rowDown.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(filter);
      } finally {
        restore();
      }
    });
  });
});

// ── compose steer chips ──────────────────────────────────────────────────────
// Issue steers ride the compose action row between hide-keyboard and Next, in a strip
// that scrolls sideways. Click-only: a pointerdown starts every swipe-to-scroll, so it
// only guards focus (keeping the keyboard up) and never inserts.
describe("NewTask compose steer chips", () => {
  class FakeVisualViewport extends EventTarget {
    height: number;
    offsetTop = 0;
    scale = 1;
    constructor(height: number) {
      super();
      this.height = height;
    }
  }
  const mkSteer = (id: string, extra: Partial<Steer> = {}): Steer => ({
    id,
    label: `Steer ${id}`,
    emoji: "🔍",
    text: `/do ${id}`,
    inSteerBar: false,
    onIssues: true,
    ...extra,
  });
  const composeRepo = {
    name: "compose-repo",
    path: "/repo/compose",
    display: "compose-repo",
    realPath: "/repo/compose",
  };
  const promptField = () => document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
  const chips = () => Array.from(document.querySelectorAll<HTMLButtonElement>(".ca-steer"));
  let restoreVv = () => {};

  async function mountCompose(extra: Record<string, unknown> = {}) {
    mockPointer(true);
    await page.viewport(390, 844);
    const fake = new FakeVisualViewport(window.innerHeight);
    const prev = Object.getOwnPropertyDescriptor(window, "visualViewport");
    Object.defineProperty(window, "visualViewport", { configurable: true, value: fake });
    restoreVv = () => {
      if (prev) Object.defineProperty(window, "visualViewport", prev);
      else delete (window as unknown as { visualViewport?: unknown }).visualViewport;
    };
    mockListRepos.mockResolvedValue({ repos: [composeRepo], recentWindowDays: 30 });
    render(NewTask, { props: base({ initialRepoPath: "/repo/compose", ...extra }) });
    await expect.poll(() => document.querySelector(".ctx-chip")).toBeTruthy();
    promptField().focus();
    fake.height = window.innerHeight - 300;
    fake.dispatchEvent(new Event("resize"));
    await expect.poll(() => document.querySelector(".card.composing")).toBeTruthy();
  }

  afterEach(() => {
    restoreVv();
    steers.list = [];
  });

  it("renders repo-scoped issue steers between hide-keyboard and Next", async () => {
    steers.list = [
      mkSteer("a"),
      mkSteer("b", { repos: ["other-repo"] }),
      mkSteer("c", { onIssues: false, inSteerBar: true }),
      mkSteer("d", { repos: ["compose-repo"], emoji: undefined }),
    ];
    await mountCompose();
    await expect.poll(() => chips().length).toBe(2);
    expect(chips().map((c) => c.textContent?.trim())).toEqual(["🔍 Steer a", "⇥ Steer d"]);
    const order = Array.from(document.querySelectorAll(".compose-actions button")).map(
      (b) => b.getAttribute("aria-label") ?? b.className,
    );
    expect(order.indexOf(m.newtask_compose_hide_keyboard_aria())).toBeLessThan(
      order.indexOf(m.newtask_compose_steer_aria({ label: "Steer a" })),
    );
    expect(document.querySelector(".compose-actions > :last-child")?.classList).toContain(
      "ca-next",
    );
  });

  it("renders no strip without issue steers", async () => {
    await mountCompose();
    expect(document.querySelector(".ca-steers")).toBeNull();
  });

  it("pointerdown alone inserts nothing; click appends once and keeps the keyboard up", async () => {
    steers.list = [mkSteer("a")];
    await mountCompose();
    await expect.poll(() => chips().length).toBe(1);
    const down = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
    chips()[0]!.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    expect(promptField().value).toBe("");
    chips()[0]!.click();
    await expect.poll(() => promptField().value).toBe("/do a");
    expect(document.activeElement).toBe(promptField());
    expect(document.querySelector(".card.composing")).toBeTruthy();
  });

  it("with an issue attached, appends after the prompt and keeps the issue", async () => {
    steers.list = [mkSteer("a")];
    const issue: Issue = {
      number: 77,
      title: "Gap",
      body: "",
      url: "https://gh/o/r/issues/77",
      labels: [],
      createdAt: 0,
      assignees: [],
      author: "bob",
    };
    await mountCompose({ initialIssue: issue });
    await expect.poll(() => chips().length).toBe(1);
    const before = promptField().value;
    chips()[0]!.click();
    await expect.poll(() => promptField().value).toBe(before.trim() ? `${before}\n/do a` : "/do a");
    expect(document.querySelector(".issue-ref-link")?.textContent).toContain("#77");
    expect(document.activeElement).toBe(promptField());
  });

  it("overflowing steers scroll sideways while Next stays fully visible", async () => {
    steers.list = Array.from({ length: 8 }, (_, i) =>
      mkSteer(`s${i}`, { label: `Long steer ${i}` }),
    );
    await mountCompose();
    await expect.poll(() => chips().length).toBe(8);
    const strip = document.querySelector<HTMLElement>(".ca-steers")!;
    expect(strip.scrollWidth).toBeGreaterThan(strip.clientWidth);
    expect(getComputedStyle(strip).overflowX).toBe("auto");
    const row = document.querySelector<HTMLElement>(".compose-actions")!.getBoundingClientRect();
    const next = document.querySelector<HTMLElement>(".ca-next")!.getBoundingClientRect();
    expect(next.right).toBeLessThanOrEqual(row.right);
    expect(next.left).toBeGreaterThan(strip.getBoundingClientRect().right - 1);
  });
});

// ── "shape this": the optional pre-spawn clarifying round (#2158) ────────────
// The whole feature is inert until the button is clicked — these tests pin both halves: it does
// nothing on its own, and when used it replaces the rough prompt with the composed brief.
describe("NewTask shape round", () => {
  const round = {
    draft: { problem: "leaks", outcome: "no leaks", constraints: [], nonGoals: [] },
    block: {
      type: "question-form" as const,
      id: "shape-questions",
      questions: [
        { id: "q1", prompt: "Which reaper?", kind: "single" as const, options: ["tab", "other"] },
      ],
    },
  };
  const shapeBtn = () =>
    document.querySelector<HTMLButtonElement>(`button[aria-label="${m.newtask_shape_aria()}"]`);

  beforeEach(() => {
    mockListRepos.mockResolvedValue({ repos: [], recentWindowDays: 30 });
  });

  const PRESCRIBING = "Change parseConfig() in src/config.ts to cache the result in a Map.";

  it("hints at Shape when the judge reads a settled prompt as prescribing", async () => {
    mockPromptHint.mockResolvedValue("prescribing");
    render(NewTask, { props: base({ initialRepoPath: "/repo", initialPrompt: PRESCRIBING }) });
    await expect
      .poll(() => document.querySelector(".coach-hint")?.textContent, { timeout: 4000 })
      .toContain(m.newtask_coach_hint());
    expect(mockPromptHint).toHaveBeenCalledWith(PRESCRIBING, expect.any(AbortSignal));
  });

  it("shows no hint when the judge has none", async () => {
    render(NewTask, { props: base({ initialRepoPath: "/repo", initialPrompt: PRESCRIBING }) });
    await expect.poll(() => mockPromptHint.mock.calls.length, { timeout: 4000 }).toBe(1);
    expect(document.querySelector(".coach-hint")).toBeNull();
  });

  it("is offered in epic mode", async () => {
    render(NewTask, {
      props: base({ initialRepoPath: "/repo", initialPrompt: "plan the rework" }),
    });
    await expect.poll(() => segButton(m.newtask_mode_epic())).toBeTruthy();
    segButton(m.newtask_mode_epic()).click();
    await expect.poll(() => segActive(m.newtask_mode_epic())).toBe(true);
    await expect.poll(() => shapeBtn()?.disabled).toBe(false);
  });

  it("hints at Shape in epic mode too, where Shape runs", async () => {
    mockPromptHint.mockResolvedValue("prescribing");
    render(NewTask, {
      props: base({
        initialRepoPath: "/repo",
        initialPrompt: PRESCRIBING,
        initialEpicAuthoring: true,
      }),
    });
    await expect
      .poll(() => document.querySelector(".coach-hint")?.textContent, { timeout: 4000 })
      .toContain(m.newtask_coach_hint());
  });

  it("shapes an epic idea and the brief still starts an epic-authoring task", async () => {
    mockShapeTask.mockResolvedValue({ round });
    mockComposeTaskBrief.mockResolvedValue("## Problem\nleaks\n");
    const onsubmit = vi.fn();
    render(NewTask, {
      props: base({
        onsubmit,
        initialRepoPath: "/repo",
        initialPrompt: "an epic idea",
        initialEpicAuthoring: true,
      }),
    });
    await expect.poll(() => shapeBtn()).toBeTruthy();
    // Shape sits beside epic mode's own Next epic control, not in place of it.
    expect(
      document.querySelector(`button[aria-label="${m.newtask_epic_next_aria()}"]`),
    ).toBeTruthy();
    shapeBtn()!.click();
    await expect.poll(() => mockShapeTask.mock.calls.length).toBe(1);
    expect(mockShapeTask.mock.calls[0]![1]).toBe("an epic idea");

    const radios = () => document.querySelectorAll<HTMLInputElement>('.shape input[type="radio"]');
    await expect.poll(() => radios().length).toBe(2);
    radios()[0]!.click();
    await page.getByRole("button", { name: m.shape_use_brief() }).click();
    await expect
      .poll(() => document.querySelector<HTMLTextAreaElement>("#nt-prompt")!.value)
      .toContain("## Problem");

    await expect
      .poll(() => document.querySelector<HTMLButtonElement>("button.run")?.disabled)
      .toBe(false);
    pressCmdEnter();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({
      epicAuthoring: true,
      prompt: "## Problem\nleaks",
    });
  });

  it("is disabled until there is a prompt to shape, and never runs by itself", async () => {
    render(NewTask, { props: base({ initialRepoPath: "/repo" }) });
    await expect.poll(() => shapeBtn()).toBeTruthy();
    expect(shapeBtn()!.disabled).toBe(true);
    expect(mockShapeTask).not.toHaveBeenCalled();
  });

  it("runs the round and replaces the prompt with the composed brief", async () => {
    mockShapeTask.mockResolvedValue({ round });
    mockComposeTaskBrief.mockResolvedValue(
      "## Problem\nleaks\n\n## Clarifications\n- Which reaper?\n  → tab\n",
    );
    render(NewTask, { props: base({ initialRepoPath: "/repo", initialPrompt: "stop the leak" }) });
    await expect.poll(() => shapeBtn()).toBeTruthy();
    shapeBtn()!.click();

    await expect.poll(() => document.querySelector(".shape")).toBeTruthy();
    await expect.poll(() => mockShapeTask.mock.calls.length).toBe(1);
    expect(mockShapeTask.mock.calls[0]![0]).toBe("/repo");
    expect(mockShapeTask.mock.calls[0]![1]).toBe("stop the leak");
    // The picker's literal "default" must never reach the CLI as `--model default`.
    expect(mockShapeTask.mock.calls[0]![3]).not.toBe("default");

    const radios = () => document.querySelectorAll<HTMLInputElement>('.shape input[type="radio"]');
    await expect.poll(() => radios().length).toBe(2);
    radios()[0]!.click();
    await page.getByRole("button", { name: m.shape_use_brief() }).click();

    const textarea = () => document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    await expect.poll(() => textarea().value).toContain("## Problem");
    // The round closes once its brief has been taken.
    expect(document.querySelector(".shape")).toBeNull();
    // The field grows to fit the brief: autogrow must run AFTER the bind:value flush, or it sizes
    // the textarea against the one-line prompt the brief replaced.
    await expect
      .poll(() => parseFloat(textarea().style.height || "0"))
      .toBeGreaterThan(textarea().clientHeight - 1);
    await expect.poll(() => textarea().scrollHeight - textarea().clientHeight).toBeLessThan(2);
  });

  it("surfaces a failed round without touching the operator's prompt", async () => {
    mockShapeTask.mockResolvedValue({ error: "spawn-failed" });
    render(NewTask, { props: base({ initialRepoPath: "/repo", initialPrompt: "stop the leak" }) });
    await expect.poll(() => shapeBtn()).toBeTruthy();
    shapeBtn()!.click();
    await expect
      .poll(() => document.querySelector(".shape")?.textContent)
      .toContain(m.shape_err_spawn_failed());
    expect(document.querySelector<HTMLTextAreaElement>("#nt-prompt")!.value).toBe("stop the leak");
  });

  it("reports a failed compose without silently keeping the rough prompt's place", async () => {
    mockShapeTask.mockResolvedValue({ round });
    mockComposeTaskBrief.mockResolvedValue(null);
    render(NewTask, { props: base({ initialRepoPath: "/repo", initialPrompt: "stop the leak" }) });
    await expect.poll(() => shapeBtn()).toBeTruthy();
    shapeBtn()!.click();
    const radios = () => document.querySelectorAll<HTMLInputElement>('.shape input[type="radio"]');
    await expect.poll(() => radios().length).toBe(2);
    radios()[0]!.click();
    await page.getByRole("button", { name: m.shape_use_brief() }).click();
    await expect
      .poll(() => document.querySelector(".shape")?.textContent)
      .toContain(m.shape_err_compose());
    expect(document.querySelector<HTMLTextAreaElement>("#nt-prompt")!.value).toBe("stop the leak");
  });

  it("drops a dismissed round's late result instead of reopening the panel", async () => {
    let release: (v: { round: typeof round }) => void = () => {};
    mockShapeTask.mockReturnValue(
      new Promise<{ round: typeof round }>((r) => (release = r)) as ReturnType<typeof shapeTask>,
    );
    render(NewTask, { props: base({ initialRepoPath: "/repo", initialPrompt: "stop the leak" }) });
    await expect.poll(() => shapeBtn()).toBeTruthy();
    shapeBtn()!.click();
    await expect.poll(() => document.querySelector(".shape")).toBeTruthy();
    // A running round is cancelled, not discarded: there is nothing to discard yet.
    const cancel = document.querySelector<HTMLButtonElement>(".shape-dismiss")!;
    expect(cancel.textContent?.trim()).toBe(m.common_cancel());
    cancel.click();
    await expect.poll(() => document.querySelector(".shape")).toBeNull();
    release({ round });
    await new Promise((r) => setTimeout(r, 20));
    expect(document.querySelector(".shape")).toBeNull();
  });

  it("shows the running round: a busy button, the engine it runs on, and where to change it", async () => {
    mockShapeTask.mockReturnValue(new Promise(() => {}) as ReturnType<typeof shapeTask>);
    render(NewTask, { props: base({ initialRepoPath: "/repo", initialPrompt: "stop the leak" }) });
    await expect.poll(() => shapeBtn()).toBeTruthy();
    shapeBtn()!.click();

    await expect.poll(() => shapeBtn()!.getAttribute("aria-busy")).toBe("true");
    expect(shapeBtn()!.textContent).toContain(m.newtask_shape_running_label());
    expect(document.querySelector(".prompt-reading")?.textContent).toContain(
      m.newtask_prompt_reading(),
    );
    // The engine group in the rail says it is the one doing the shaping.
    expect(document.querySelector(".engine-shaping")?.textContent).toContain(
      m.newtask_engine_shaping(),
    );
    // The chip names the CLI the round was started on; its click lands on the engine picker.
    const chip = document.querySelector<HTMLButtonElement>(".shape-engine")!;
    expect(chip.textContent).toContain(m.agent_provider_claude());
    chip.click();
    await expect.poll(() => document.activeElement?.id).toBe("nt-agent-provider");
  });

  it("starts with the rough prompt when the round timed out", async () => {
    mockShapeTask.mockResolvedValue({ error: "timeout" });
    mockGetRepoConfig.mockResolvedValue(confirmedRepoConfig());
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, {
      props: base({ onsubmit, initialRepoPath: "/repo", initialPrompt: "stop the leak" }),
    });
    await expect.poll(() => shapeBtn()).toBeTruthy();
    shapeBtn()!.click();
    await expect
      .poll(() => document.querySelector(".shape")?.textContent)
      .toContain(m.shape_err_timeout());

    await page.getByRole("button", { name: m.shape_start_plain() }).click();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({ prompt: "stop the leak" });
    expect(document.querySelector(".shape")).toBeNull();
  });

  it("is not offered for research tasks (no brief to write)", async () => {
    render(NewTask, {
      props: base({ initialRepoPath: "/repo", initialPrompt: "x", initialResearch: true }),
    });
    await expect.poll(() => document.querySelector("#nt-prompt")).toBeTruthy();
    expect(shapeBtn()).toBeNull();
  });
});

describe("NewTask spawn progress", () => {
  // The dialog generates one spawn id per attempt; pinning it lets a test hand the component the
  // matching `spawn:progress` payload up front instead of racing the submit to read it back.
  const SPAWN_ID = "11111111-2222-3333-4444-555555555555" as ReturnType<typeof crypto.randomUUID>;
  let uuidSpy: ReturnType<typeof vi.spyOn> | undefined;

  function pinSpawnId() {
    uuidSpy = vi.spyOn(crypto, "randomUUID").mockReturnValue(SPAWN_ID);
  }

  afterEach(() => {
    uuidSpy?.mockRestore();
    uuidSpy = undefined;
  });

  function progress(
    phase: SpawnPhase,
    completed: { phase: SpawnPhase; ms: number }[] = [],
  ): SpawnProgress {
    return { spawnId: SPAWN_ID, phase, startedAt: Date.now(), completed };
  }

  /** Fill the prompt and press Run; resolves once the component has called onsubmit. */
  async function submitTask(onsubmit: ReturnType<typeof vi.fn>) {
    const promptField = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    promptField.value = "flatten it";
    promptField.dispatchEvent(new Event("input", { bubbles: true }));
    const run = document.querySelector<HTMLButtonElement>("button.run")!;
    await expect.poll(() => run.disabled).toBe(false);
    run.click();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
  }

  it("names the running phase in the footer instead of a bare 'spawning'", async () => {
    pinSpawnId();
    const onsubmit = vi.fn(() => deferred<void>().promise);
    render(NewTask, {
      props: base({
        onsubmit,
        initialRepoPath: "/repo/spawn",
        spawnProgress: progress("agent", [{ phase: "base", ms: 1200 }]),
      }),
    });

    await submitTask(onsubmit);

    await expect
      .poll(() => document.querySelector(".readiness")?.textContent ?? "")
      .toContain(m.newtask_spawn_phase_agent());
  });

  it("passes the spawn id to onsubmit so the create can be correlated and cancelled", async () => {
    pinSpawnId();
    let submittedInput: { spawnId?: string } | null = null;
    const onsubmit = vi.fn((input: { spawnId?: string }) => {
      submittedInput = input;
      return deferred<void>().promise;
    });
    render(NewTask, { props: base({ onsubmit, initialRepoPath: "/repo/spawn" }) });

    await submitTask(onsubmit);

    expect(submittedInput).toMatchObject({ spawnId: SPAWN_ID });
  });

  it("stays quiet on a normal start and only explains itself once the wait drags on", async () => {
    pinSpawnId();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-24T12:00:00Z"));
    const onsubmit = vi.fn(() => deferred<void>().promise);
    render(NewTask, {
      props: base({
        onsubmit,
        initialRepoPath: "/repo/spawn",
        spawnProgress: progress("agent", [
          { phase: "base", ms: 1200 },
          { phase: "worktree", ms: 400 },
        ]),
      }),
    });

    await submitTask(onsubmit);
    expect(document.querySelector(".spawn")).toBeNull();

    vi.setSystemTime(new Date("2026-07-24T12:00:11Z"));
    await expect.poll(() => document.querySelector(".spawn")).toBeTruthy();

    const panel = document.querySelector<HTMLElement>(".spawn")!;
    expect(panel.textContent).toContain(m.newtask_spawn_slow());
    // Why this phase is slow, plus what already finished and how long each took.
    expect(panel.textContent).toContain(m.newtask_spawn_why_agent());
    expect(panel.textContent).toContain(m.newtask_spawn_phase_base());
    expect(panel.textContent).toContain(m.newtask_spawn_seconds({ seconds: "1.2" }));
    expect(panel.textContent).toContain(m.newtask_spawn_seconds({ seconds: "0.4" }));
  });

  it("says the answer may be stuck in transit once the wait outlives the server bound", async () => {
    pinSpawnId();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-24T12:00:00Z"));
    const onsubmit = vi.fn(() => deferred<void>().promise);
    render(NewTask, {
      props: base({ onsubmit, initialRepoPath: "/repo/spawn", spawnProgress: progress("agent") }),
    });

    await submitTask(onsubmit);
    vi.setSystemTime(new Date("2026-07-24T12:00:40Z"));
    await expect.poll(() => document.querySelector(".spawn")).toBeTruthy();
    expect(document.querySelector(".spawn-stale")).toBeNull();

    vi.setSystemTime(new Date("2026-07-24T12:00:46Z"));
    await expect
      .poll(() => document.querySelector(".spawn-stale")?.textContent)
      .toBe(m.newtask_spawn_stale());
  });

  it("cancels the in-flight spawn by its id", async () => {
    pinSpawnId();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-24T12:00:00Z"));
    const onsubmit = vi.fn(() => deferred<void>().promise);
    render(NewTask, {
      props: base({ onsubmit, initialRepoPath: "/repo/spawn", spawnProgress: progress("agent") }),
    });

    await submitTask(onsubmit);
    vi.setSystemTime(new Date("2026-07-24T12:00:11Z"));
    await expect.poll(() => document.querySelector(".spawn-cancel")).toBeTruthy();

    document.querySelector<HTMLButtonElement>(".spawn-cancel")!.click();

    await expect.poll(() => mockCancelSpawn.mock.calls.length).toBe(1);
    expect(mockCancelSpawn).toHaveBeenCalledWith(SPAWN_ID);
  });

  it("re-arms the cancel button when the agent came up first", async () => {
    pinSpawnId();
    mockCancelSpawn.mockResolvedValue(false);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-24T12:00:00Z"));
    const onsubmit = vi.fn(() => deferred<void>().promise);
    render(NewTask, {
      props: base({ onsubmit, initialRepoPath: "/repo/spawn", spawnProgress: progress("agent") }),
    });

    await submitTask(onsubmit);
    vi.setSystemTime(new Date("2026-07-24T12:00:11Z"));
    await expect.poll(() => document.querySelector(".spawn-cancel")).toBeTruthy();
    document.querySelector<HTMLButtonElement>(".spawn-cancel")!.click();

    await expect
      .poll(() => document.querySelector<HTMLButtonElement>(".spawn-cancel")?.disabled)
      .toBe(false);
  });

  it("keeps the draft and offers herdr repair for a protocol conflict", async () => {
    const onsubmit = vi
      .fn()
      .mockRejectedValue(
        new ApiError(409, "raw protocol_mismatch", "herdr_restart_required", true),
      );
    const onherdrrepair = vi.fn();
    render(NewTask, {
      props: base({
        onsubmit,
        onherdrrepair,
        initialRepoPath: "/repo/spawn",
        initialImages: [{ path: "/saved/draft.png", name: "draft.png" }],
      }),
    });
    await submitTask(onsubmit);
    await expect.element(page.getByText(m.newtask_herdr_restart())).toBeVisible();
    expect(document.querySelector(".err")!.textContent).not.toContain("protocol_mismatch");
    await page.getByRole("button", { name: m.diagnostics_herdr_repair() }).click();
    expect(onherdrrepair).toHaveBeenCalledTimes(1);
    expect(onsubmit).toHaveBeenCalledTimes(1);
    expect(document.querySelector<HTMLTextAreaElement>("#nt-prompt")!.value).toBe("flatten it");
    expect(document.body.textContent).toContain("draft.png");
  });

  it("treats a cancelled start as a neutral outcome, keeping the prompt and raising no error", async () => {
    pinSpawnId();
    const onsubmit = vi
      .fn()
      .mockRejectedValue(new ApiError(409, "spawn canceled", "spawn_canceled", true));
    render(NewTask, { props: base({ onsubmit, initialRepoPath: "/repo/spawn" }) });

    await submitTask(onsubmit);

    await expect.poll(() => document.querySelector(".spawn-canceled")).toBeTruthy();
    expect(document.querySelector(".spawn-canceled")!.textContent).toContain(
      m.newtask_spawn_canceled(),
    );
    expect(document.querySelector(".err")).toBeNull();
    expect(document.querySelector<HTMLTextAreaElement>("#nt-prompt")!.value).toBe("flatten it");
    // Buttons are live again, so the operator can just press Run once more.
    await expect
      .poll(() => document.querySelector<HTMLButtonElement>("button.run")?.disabled)
      .toBe(false);
  });

  it("still counts up when no progress event arrives (dropped WS connection)", async () => {
    pinSpawnId();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-24T12:00:00Z"));
    const onsubmit = vi.fn(() => deferred<void>().promise);
    render(NewTask, { props: base({ onsubmit, initialRepoPath: "/repo/spawn" }) });

    await submitTask(onsubmit);
    vi.setSystemTime(new Date("2026-07-24T12:00:11Z"));

    await expect.poll(() => document.querySelector(".spawn")).toBeTruthy();
    const panel = document.querySelector<HTMLElement>(".spawn")!;
    // No phase name to show, but the elapsed clock and the escape hatch are still there.
    expect(panel.textContent).toContain("0:11");
    expect(panel.querySelector(".spawn-cancel")).toBeTruthy();
    expect(panel.querySelector(".spawn-why")).toBeNull();
  });
});

describe("NewTask bootstrap mode (#3109)", () => {
  const bootSeg = () => segButton(m.newtask_mode_bootstrap());

  it("submits bootstrap:true, drops the guards and unlocks no autonomous sandbox", async () => {
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: "/repo/mode-bootstrap" } });
    await expect.poll(() => bootSeg()).toBeTruthy();
    expect(guardsGroup()).toBeTruthy();
    bootSeg().click();
    await expect.poll(() => segActive(m.newtask_mode_bootstrap())).toBe(true);
    await expect.poll(() => guardsGroup()).toBeUndefined();
    typePrompt("a todo app");
    await expect
      .poll(() => document.querySelector<HTMLButtonElement>("button.run")?.disabled)
      .toBe(false);
    pressCmdEnter();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({
      bootstrap: true,
      plain: false,
      research: false,
      epicAuthoring: false,
      planGateEnabled: false,
      autopilotEnabled: false,
    });
    expect(onsubmit.mock.calls[0]![0].launchUiState).toMatchObject({ bootstrapChecked: true });
  });

  it("names the House Stack failure instead of a raw error", async () => {
    const onsubmit = vi
      .fn()
      .mockRejectedValue(
        new ApiError(
          502,
          "house stack unresolved: npm:svelte (timed out)",
          "house_stack_unresolved",
          true,
        ),
      );
    render(NewTask, { props: { onsubmit, initialRepoPath: "/repo/mode-bootstrap-fail" } });
    await expect.poll(() => bootSeg()).toBeTruthy();
    bootSeg().click();
    typePrompt("a todo app");
    await expect
      .poll(() => document.querySelector<HTMLButtonElement>("button.run")?.disabled)
      .toBe(false);
    pressCmdEnter();
    await expect
      .poll(() => document.body.textContent)
      .toContain(m.newtask_house_stack_unresolved({ detail: "npm:svelte (timed out)" }));
  });
});

describe("NewTask bootstrap mode offer", () => {
  const bootSeg = () => segButton(m.newtask_mode_bootstrap());
  const codeSeg = () => segButton(m.newtask_mode_code());

  it.each([
    ["established (off, manifest)", { state: "off", suggested: false }, "/repo/boot-established"],
    ["finished bootstrap", { state: "done", suggested: false }, "/repo/boot-done"],
  ] as const)("hides the Bootstrap segment for an %s repo", async (_, patch, repoPath) => {
    mockGetRepoBootstrap.mockResolvedValue(bootstrapView(patch));
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: repoPath } });
    await expect.poll(() => mockGetRepoBootstrap.mock.calls.length).toBeGreaterThan(0);
    await expect.poll(() => codeSeg()).toBeTruthy();
    expect(bootSeg()).toBeUndefined();
  });

  it("shows the Bootstrap segment while a bootstrap is active", async () => {
    mockGetRepoBootstrap.mockResolvedValue(bootstrapView({ state: "active", suggested: false }));
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo/boot-active" } });
    await expect.poll(() => bootSeg()).toBeTruthy();
  });

  it("hides the Bootstrap segment while the repo's bootstrap view is unknown", async () => {
    mockGetRepoBootstrap.mockRejectedValue(new Error("offline"));
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo/boot-unknown" } });
    await expect.poll(() => mockGetRepoBootstrap.mock.calls.length).toBeGreaterThan(0);
    await expect.poll(() => codeSeg()).toBeTruthy();
    expect(bootSeg()).toBeUndefined();
  });

  it("falls back to Code when a pre-selected bootstrap lands on an established repo", async () => {
    mockGetRepoBootstrap.mockResolvedValue(bootstrapView({ suggested: false }));
    render(NewTask, {
      props: {
        onsubmit: vi.fn(),
        initialRepoPath: "/repo/boot-preselected",
        initialBootstrap: true,
      },
    });
    await expect.poll(() => segActive(m.newtask_mode_code())).toBe(true);
    expect(bootSeg()).toBeUndefined();
  });
});

describe("NewTask plain mode", () => {
  const plainSeg = () => segButton(m.newtask_mode_plain());
  const guardSwitches = () =>
    Array.from(document.querySelectorAll<HTMLButtonElement>('button[role="switch"]')).filter(
      (el) => el.closest(".guards") != null,
    );

  it("submits plain:true with the other kinds false", async () => {
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: "/repo/mode-plain" } });
    await expect.poll(() => plainSeg()).toBeTruthy();
    plainSeg().click();
    await expect.poll(() => segActive(m.newtask_mode_plain())).toBe(true);
    typePrompt("just run");
    await expect
      .poll(() => document.querySelector<HTMLButtonElement>("button.run")?.disabled)
      .toBe(false);
    pressCmdEnter();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({
      plain: true,
      research: false,
      epicAuthoring: false,
    });
    expect(onsubmit.mock.calls[0]![0].launchUiState).toMatchObject({ plainChecked: true });
  });

  it("omits the whole guards block in every non-code mode", async () => {
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo/mode-plain-guards" } });
    await expect.poll(() => plainSeg()).toBeTruthy();
    expect(guardSwitches().length).toBe(2);
    expect(guardsGroup()).toBeTruthy();

    plainSeg().click();
    await expect.poll(() => guardsGroup()).toBeUndefined();
    expect(guardSwitches().length).toBe(0);

    segButton(m.newtask_mode_research()).click();
    await expect.poll(() => guardsGroup()).toBeUndefined();
    expect(guardSwitches().length).toBe(0);

    segButton(m.newtask_mode_epic()).click();
    await expect.poll(() => guardsGroup()).toBeUndefined();
    expect(guardSwitches().length).toBe(0);

    segButton(m.newtask_mode_code()).click();
    await expect.poll(() => guardsGroup()).toBeTruthy();
    expect(guardSwitches().length).toBe(2);
  });

  it("a /design prompt pre-selects plain until the operator picks a mode", async () => {
    render(NewTask, { props: { onsubmit: vi.fn(), initialRepoPath: "/repo/mode-plain-design" } });
    await expect.poll(() => plainSeg()).toBeTruthy();

    typePrompt("/design a landing page");
    await expect.poll(() => segActive(m.newtask_mode_plain())).toBe(true);
    // Dropping the command drops the pre-selection too — nothing sticks silently.
    typePrompt("fix the footer");
    await expect.poll(() => segActive(m.newtask_mode_code())).toBe(true);
    // A word that merely starts with "design" is not the command.
    typePrompt("/designer notes");
    expect(segActive(m.newtask_mode_code())).toBe(true);

    // An explicit choice pins: back to /design, then Code by hand — Code stays.
    typePrompt("/design again");
    await expect.poll(() => segActive(m.newtask_mode_plain())).toBe(true);
    segButton(m.newtask_mode_code()).click();
    await expect.poll(() => segActive(m.newtask_mode_code())).toBe(true);
    typePrompt("/design once more");
    expect(segActive(m.newtask_mode_code())).toBe(true);
  });
});

describe("NewTask dismissed-draft restore", () => {
  beforeEach(() => {
    takeDraft(); // module memory outlives each test's mount — start every test with none
  });

  const promptField = () => document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
  function type(text: string) {
    promptField().value = text;
    promptField().dispatchEvent(new Event("input", { bubbles: true }));
  }
  const closeButton = () => page.getByRole("button", { name: m.common_close() });
  const discardButton = () => page.getByRole("button", { name: m.newtask_draft_discard() });

  it("reopens a dismissed draft with its prompt and settings, marked as restored", async () => {
    const onclose = vi.fn();
    const first = await render(NewTask, { props: base({ onclose, initialRepoPath: "/repo/a" }) });
    type("A long, carefully written task");
    planGateSwitch().click();
    await expect.poll(() => isOn(planGateSwitch())).toBe(true);
    await closeButton().click();
    expect(onclose).toHaveBeenCalledTimes(1);
    await first.unmount();

    await render(NewTask, { props: base({ restoreDraft: true, initialRepoPath: "/repo/a" }) });
    expect(promptField().value).toBe("A long, carefully written task");
    expect(isOn(planGateSwitch())).toBe(true);
    await expect.element(page.getByText(m.newtask_draft_restored())).toBeVisible();
    await expect.element(discardButton()).toBeVisible();
  });

  it("Escape parks the draft too", async () => {
    const first = await render(NewTask, { props: base({ onclose: vi.fn() }) });
    type("Escaped draft");
    promptField().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await first.unmount();

    await render(NewTask, { props: base({ restoreDraft: true }) });
    expect(promptField().value).toBe("Escaped draft");
  });

  it("a seeded open ignores the draft and shows no restore marker", async () => {
    const first = await render(NewTask, { props: base({ onclose: vi.fn() }) });
    type("Parked draft");
    await closeButton().click();
    await first.unmount();

    await render(NewTask, { props: base({ initialPrompt: "Seeded prompt" }) });
    expect(promptField().value).toBe("Seeded prompt");
    expect(page.getByText(m.newtask_draft_restored()).query()).toBeNull();
    expect(discardButton().query()).toBeNull();
  });

  it("Discard & new task hands off to the parent and leaves nothing to restore", async () => {
    const first = await render(NewTask, { props: base({ onclose: vi.fn() }) });
    type("Throwaway draft");
    await closeButton().click();
    await first.unmount();

    const ondiscarddraft = vi.fn();
    const restored = await render(NewTask, { props: base({ restoreDraft: true, ondiscarddraft }) });
    await discardButton().click();
    expect(ondiscarddraft).toHaveBeenCalledTimes(1);
    await restored.unmount();

    await render(NewTask, { props: base({ restoreDraft: true }) });
    expect(promptField().value).toBe("");
    expect(page.getByText(m.newtask_draft_restored()).query()).toBeNull();
  });

  it("a dismissed relaunch is not parked as a new-task draft", async () => {
    const first = await render(NewTask, {
      props: base({ onclose: vi.fn(), relaunch: true, initialPrompt: "Relaunched task" }),
    });
    await closeButton().click();
    await first.unmount();

    await render(NewTask, { props: base({ restoreDraft: true }) });
    expect(promptField().value).toBe("");
  });
});

describe("NewTask explanation tooltips", () => {
  const tipOpen = () => !!document.querySelector("[role=tooltip]:popover-open");

  it("mode buttons and the sandbox select carry structured explanations, not native titles", async () => {
    render(NewTask, { props: base() });
    await expect.poll(() => segButton(m.newtask_mode_research())).toBeTruthy();
    const cases: [HTMLElement, string][] = [
      [segButton(m.newtask_mode_research()), tooltipText(researchModeExplanation())],
      [segButton(m.newtask_mode_epic()), tooltipText(epicModeExplanation())],
      [segButton(m.newtask_mode_plain()), tooltipText(plainModeExplanation())],
      [
        document.querySelector<HTMLSelectElement>("#nt-sandbox")!,
        tooltipText(sandboxOverrideExplanation()),
      ],
    ];
    for (const [el, text] of cases) {
      expect(el.hasAttribute("title")).toBe(false);
      expect(el.getAttribute("aria-description")).toBe(text);
    }
  });

  it("a mode tip opens only after the pointer rests, and clicking still switches mode", async () => {
    render(NewTask, { props: base() });
    await expect.poll(() => segButton(m.newtask_mode_research())).toBeTruthy();
    const research = segButton(m.newtask_mode_research());

    research.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    research.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 650));
    expect(tipOpen()).toBe(false);

    research.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 200));
    expect(tipOpen()).toBe(false);
    await expect.poll(tipOpen).toBe(true);
    expect(document.querySelector("[role=tooltip]:popover-open")?.textContent).toContain(
      m.tooltip_mode_research_title(),
    );

    research.click();
    await expect.poll(() => segActive(m.newtask_mode_research())).toBe(true);
  });
});

describe("NewTask pasted GitHub link selects the repo", () => {
  const plain: RepoEntry = {
    name: "plain",
    path: "/repo/plain",
    display: "plain",
    realPath: "/repo/plain",
  };
  const flow: RepoEntry = {
    name: "flowagent",
    path: "/repo/flowagent",
    display: "flowagent",
    realPath: "/repo/flowagent",
    remoteSlug: "murakamyadvisory/flowagent",
  };
  const fork: RepoEntry = {
    name: "proj",
    path: "/repo/proj",
    display: "proj",
    realPath: "/repo/proj",
    remoteSlug: "me/proj",
    upstreamSlug: "upstream/proj",
    isFork: true,
  };

  const triggerLabel = () => document.querySelector<HTMLElement>(".rs-trigger b")?.textContent;

  function pasteText(text: string) {
    const transfer = new DataTransfer();
    transfer.setData("text/plain", text);
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: transfer });
    window.dispatchEvent(event);
  }

  beforeEach(() => {
    for (const t of toasts.items) toasts.close(t.id);
    mockListRepos.mockResolvedValue({ repos: [plain, flow, fork], recentWindowDays: 30 });
    mockGetIssue.mockReset();
  });

  it("a PR link switches to the matching repo and toasts once", async () => {
    render(NewTask, { props: base({ initialRepoPath: plain.path }) });
    await expect.poll(triggerLabel).toBe(plain.name);

    pasteText("look at https://github.com/MurakamyAdvisory/flowagent/pull/1288 please");
    await expect.poll(triggerLabel).toBe(flow.name);
    expect(toasts.items.map((t) => t.text)).toEqual([
      m.newtask_repo_from_link({ name: flow.name }),
    ]);
    expect(mockGetIssue).not.toHaveBeenCalled();

    // Already selected: no second toast.
    pasteText("https://github.com/murakamyadvisory/flowagent/pull/1289");
    expect(toasts.items).toHaveLength(1);
  });

  it("an unmatched link leaves the repo alone", async () => {
    render(NewTask, { props: base({ initialRepoPath: plain.path }) });
    await expect.poll(triggerLabel).toBe(plain.name);

    pasteText("https://github.com/someone/else/pull/1");
    await new Promise((r) => setTimeout(r, 50));
    expect(triggerLabel()).toBe(plain.name);
    expect(toasts.items).toEqual([]);
  });

  it("an issue link on a fork's upstream selects the fork and attaches the issue", async () => {
    mockGetIssue.mockResolvedValue(mkIssue(9, "Upstream bug"));
    const onsubmit = vi.fn();
    render(NewTask, { props: { onsubmit, initialRepoPath: plain.path } });
    await expect.poll(triggerLabel).toBe(plain.name);

    pasteText("https://github.com/upstream/proj/issues/9");
    await expect.poll(triggerLabel).toBe(fork.name);
    await expect.poll(() => mockGetIssue.mock.calls).toEqual([[fork.path, 9]]);

    typePrompt("https://github.com/upstream/proj/issues/9");
    pressCmdEnter();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0].issueRef).toMatchObject({ number: 9 });
  });

  it("an issue link on a fork's own origin does not attach", async () => {
    render(NewTask, { props: base({ initialRepoPath: plain.path }) });
    await expect.poll(triggerLabel).toBe(plain.name);

    pasteText("https://github.com/me/proj/issues/3");
    await expect.poll(triggerLabel).toBe(fork.name);
    expect(mockGetIssue).not.toHaveBeenCalled();
  });
});

describe("NewTask autostart (New Project's Create & start)", () => {
  it("submits the seeded task by itself once the composer is ready", async () => {
    mockGetRepoConfig.mockResolvedValue(confirmedRepoConfig());
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, {
      props: {
        onsubmit,
        initialRepoPath: "/repo/autostart-confirmed",
        initialPrompt: "Build this project",
        autostart: true,
      },
    });
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({
      repoPath: "/repo/autostart-confirmed",
      prompt: "Build this project",
      baseBranch: "main",
    });
  });

  it("stops at the automation confirm on a brand-new repo", async () => {
    mockGetRepoConfig.mockResolvedValue(unconfirmedNewRepoConfig());
    mockPutRepoConfig.mockResolvedValue(unconfirmedNewRepoConfig());
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, {
      props: {
        onsubmit,
        initialRepoPath: "/repo/autostart-unconfirmed",
        initialPrompt: "Build this project",
        autostart: true,
      },
    });
    await expect.element(page.getByText(m.firsttask_confirm_title())).toBeInTheDocument();
    expect(onsubmit).not.toHaveBeenCalled();
    await page.getByRole("button", { name: m.firsttask_confirm_cta() }).click();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
  });

  it("leaves a likely usage hold to the operator", async () => {
    mockGetRepoConfig.mockResolvedValue(confirmedRepoConfig());
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, {
      props: {
        onsubmit,
        initialRepoPath: "/repo/autostart-hold",
        initialPrompt: "Build this project",
        autostart: true,
        holdLikely: true,
      },
    });
    await expect.poll(() => document.querySelector("button.run-hold")).toBeTruthy();
    await expect.poll(() => mockBranchStatus.mock.calls.length).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 100));
    expect(onsubmit).not.toHaveBeenCalled();
  });

  it("does not submit by itself without autostart", async () => {
    mockGetRepoConfig.mockResolvedValue(confirmedRepoConfig());
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, {
      props: { onsubmit, initialRepoPath: "/repo/no-autostart", initialPrompt: "Build this" },
    });
    await expect.poll(() => mockBranchStatus.mock.calls.length).toBeGreaterThan(0);
    await expect
      .poll(() => document.querySelector<HTMLButtonElement>("button.run")?.disabled)
      .toBe(false);
    await new Promise((r) => setTimeout(r, 100));
    expect(onsubmit).not.toHaveBeenCalled();
  });
});

// ── Epic mode's optional default prompt: draft the next epic from the PRD ────
describe("NewTask epic next-epic prompt", () => {
  const nextBtn = () =>
    document.querySelector<HTMLButtonElement>(`button[aria-label="${m.newtask_epic_next_aria()}"]`);
  const promptEl = () => document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;

  it("is offered only in epic mode", async () => {
    render(NewTask, { props: base({ initialRepoPath: "/repo/epic-next" }) });
    await expect.poll(() => segButton(m.newtask_mode_epic())).toBeTruthy();
    expect(nextBtn()).toBeNull();
    segButton(m.newtask_mode_epic()).click();
    await expect.poll(() => nextBtn()).toBeTruthy();
  });

  it("fills an empty prompt once and submits it as an epic-authoring task", async () => {
    const onsubmit = vi.fn();
    render(NewTask, {
      props: base({ onsubmit, initialRepoPath: "/repo/epic-next", initialEpicAuthoring: true }),
    });
    await expect.poll(() => nextBtn()).toBeTruthy();
    expect(nextBtn()!.disabled).toBe(false);
    nextBtn()!.click();
    await expect.poll(() => promptEl().value).toBe(m.newtask_epic_next_prompt());
    await expect.poll(() => nextBtn()!.disabled).toBe(true);
    await expect
      .poll(() => document.querySelector<HTMLButtonElement>("button.run")?.disabled)
      .toBe(false);
    pressCmdEnter();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0]).toMatchObject({
      epicAuthoring: true,
      prompt: m.newtask_epic_next_prompt(),
    });
  });

  it("appends to an existing prompt on a new line", async () => {
    render(NewTask, {
      props: base({
        initialRepoPath: "/repo/epic-next",
        initialEpicAuthoring: true,
        initialPrompt: "focus on billing",
      }),
    });
    await expect.poll(() => nextBtn()).toBeTruthy();
    nextBtn()!.click();
    await expect
      .poll(() => promptEl().value)
      .toBe(`focus on billing\n${m.newtask_epic_next_prompt()}`);
  });

  it("keeps the German epic-mode toolbar inside a mobile-width sheet", async () => {
    await page.viewport(390, 800);
    overwriteGetLocale(() => "de");
    mockPointer(false);
    render(NewTask, {
      props: base({ initialRepoPath: "/repo/attachments", initialEpicAuthoring: true }),
    });
    await expect.poll(() => nextBtn()).toBeTruthy();
    const row = document.querySelector<HTMLElement>(".toolbar")!;
    expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
    expect(nextBtn()!.querySelector(".tool-label")).toBeNull();
  });
});

for (const locale of ["en", "de"] as const) {
  it(`long task delivery hint is accessible and submission keeps the entire ${locale} prompt`, async () => {
    overwriteGetLocale(() => locale);
    const onsubmit = vi.fn().mockResolvedValue(undefined);
    render(NewTask, {
      props: base({
        onsubmit,
        initialRepoPath: "/repo/long-task",
        initialAgentProvider: locale === "de" ? "codex" : "claude",
      }),
    });
    const field = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    const type = (value: string) => {
      field.value = value;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const hint =
      locale === "de"
        ? "Wird vollständig als Datei übergeben."
        : "Will be passed in full as a file.";
    type("x".repeat(8000));
    await expect.element(page.getByText(hint, { exact: true })).not.toBeInTheDocument();
    const prompt = "x".repeat(12_349) + "FINAL REQUIREMENT";
    type(prompt);
    await expect.element(page.getByText(hint, { exact: true })).toBeVisible();
    expect(field.getAttribute("aria-describedby")).toBe("nt-prompt-delivery");
    const run = document.querySelector<HTMLButtonElement>("button.run")!;
    await expect.poll(() => run.disabled).toBe(false);
    run.click();
    await expect.poll(() => onsubmit.mock.calls.length).toBe(1);
    expect(onsubmit.mock.calls[0]![0].prompt).toBe(prompt);
    type("short");
    await expect.element(page.getByText(hint, { exact: true })).not.toBeInTheDocument();
  });
}

it("long task delivery hint stays visible without overflow during mobile composition", async () => {
  await page.viewport(390, 844);
  mockPointer(true);
  overwriteGetLocale(() => "de");
  const previous = Object.getOwnPropertyDescriptor(window, "visualViewport");
  const viewport = Object.assign(new EventTarget(), { height: 440, offsetTop: 0, scale: 1 });
  Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  try {
    render(NewTask, {
      props: base({ initialRepoPath: "/repo/long-mobile", initialPrompt: "x".repeat(12_349) }),
    });
    const hint = page.getByText("Wird vollständig als Datei übergeben.", { exact: true });
    await expect.element(hint).toBeVisible();
    const field = document.querySelector<HTMLTextAreaElement>("#nt-prompt")!;
    field.focus();
    viewport.dispatchEvent(new Event("resize"));
    await expect
      .poll(() => document.querySelector(".compose-meta #nt-prompt-delivery"))
      .toBeTruthy();
    await expect.element(hint).toBeVisible();
    expect(document.querySelectorAll("#nt-prompt-delivery")).toHaveLength(1);
    const bounds = document.querySelector("#nt-prompt-delivery")!.getBoundingClientRect();
    expect(bounds.left).toBeGreaterThanOrEqual(0);
    expect(bounds.right).toBeLessThanOrEqual(390);
  } finally {
    if (previous) Object.defineProperty(window, "visualViewport", previous);
  }
});
