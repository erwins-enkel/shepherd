import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import { tick } from "svelte";
import "../../app.css";
import type { Settings as SettingsPayload, DiagnosticCheck } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import {
  getSettings,
  getCodexSpeedOptions,
  putDefaultCodexSpeed,
  createAccessToken,
  verifyApiKey,
  putAnthropicApiKey,
  putDefaultCodexModel,
  putDefaultModel,
  fixDiagnostic,
  putSessionHousekeeping,
  putRoleEffort,
  putDefaultEffort,
  putEngineEffort,
  putUpnextQuickStart,
  putUpNextReadiness,
  putWarmRepoDays,
} from "#lib/api.js";
import { toasts } from "#lib/toasts.svelte.js";
import { roleTitle } from "#lib/settings-search.js";
import { configuredModelLabel } from "#lib/model-label.js";
import { effortLabel } from "#lib/effort-guidance.js";
import { issueRef } from "#lib/issue-ref.svelte.js";

// Mock the API so Settings never hits the network. The settings GET is seeded to
// land on api-key mode WITH a key configured, so the api-key block + Verify button
// render; each test then drives verifyApiKey / putAnthropicApiKey.
vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return {
    ...actual,
    getSettings: vi.fn(),
    getCodexSpeedOptions: vi.fn(),
    putDefaultCodexSpeed: vi.fn(),
    listAccessTokens: vi.fn(async () => ({ tokens: [] })),
    listRepos: vi.fn(async () => ({ repos: [] })),
    getRepoRunDefaults: vi.fn(async () => ({ repos: [] })),
    createAccessToken: vi.fn(),
    putRoleCli: vi.fn(async (key, value) => ({ [key]: value })),
    putRoleModel: vi.fn(async (key, value) => ({ [key]: value })),
    putRoleEffort: vi.fn(async (key, value) => ({ [key]: value })),
    putDefaultEffort: vi.fn(async (value) => ({ defaultEffort: value })),
    putEngineEffort: vi.fn(async (key, value) => ({ [key]: value })),
    putUpnextQuickStart: vi.fn(async (provider, entry) => ({
      upnextQuickStarts: { [provider]: entry },
    })),
    listDirs: vi.fn(async () => ({ path: "/repo", display: "/repo", parent: null, entries: [] })),
    getSteers: vi.fn(async () => []),
    getCommands: vi.fn(async () => ({ commands: [] })),
    getDiagnostics: vi.fn(async () => ({ checks: [] })),
    fixDiagnostic: vi.fn(),
    verifyApiKey: vi.fn(),
    putAnthropicApiKey: vi.fn(),
    putAuthMode: vi.fn(async () => ({ authMode: "api-key", hasApiKey: true })),
    putDefaultAgentProvider: vi.fn(async (provider) => ({ defaultAgentProvider: provider })),
    putDefaultModel: vi.fn(async (model) => ({ defaultModel: model })),
    putDefaultCodexModel: vi.fn(async (model) => ({ defaultCodexModel: model })),
    putSessionHousekeeping: vi.fn(async (enabled) => ({ sessionHousekeepingEnabled: enabled })),
    putUpNextReadiness: vi.fn(async (enabled) => ({ upNextReadiness: enabled })),
    putWarmRepoDays: vi.fn(async (days) => ({ warmRepoDays: days })),
    getApnsConfig: vi.fn(async () => ({
      state: "unconfigured",
      hasKey: false,
      keyId: null,
      teamId: null,
      topic: "run.shepherd.ios",
      keySavedAt: null,
      env: { key: false, keyId: false, teamId: false, topic: false },
      keyError: null,
      lastError: null,
      lastDeliveredAt: null,
    })),
    listPushDevices: vi.fn(async () => ({ devices: [] })),
    // No connection status: the Decision model panel falls back to the payload's `judgeHasKey`.
    getJudgeConnection: vi.fn(async () => {
      throw new Error("not in this test");
    }),
  };
});

// The Notifications panel probes this browser's push state on mount; stub it to a quiet,
// unsupported, unsubscribed state so no test touches navigator.serviceWorker.
vi.mock("#lib/push.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/push.js")>();
  return {
    ...actual,
    pushState: vi.fn(async () => ({
      supported: false,
      permission: "unsupported" as const,
      subscribed: false,
    })),
  };
});

const { default: Settings } = await import("./Settings.svelte");

const mockGetSettings = vi.mocked(getSettings);
const mockVerify = vi.mocked(verifyApiKey);
const mockPutKey = vi.mocked(putAnthropicApiKey);
const mockPutCodexModel = vi.mocked(putDefaultCodexModel);
const mockPutModel = vi.mocked(putDefaultModel);
const mockFix = vi.mocked(fixDiagnostic);
const mockPutHousekeeping = vi.mocked(putSessionHousekeeping);
const mockPutUpNextReadiness = vi.mocked(putUpNextReadiness);
const mockPutWarmRepoDays = vi.mocked(putWarmRepoDays);
const mockPutEngineEffort = vi.mocked(putEngineEffort);
const mockPutQuickStart = vi.mocked(putUpnextQuickStart);

function settings(over: Partial<SettingsPayload> = {}): SettingsPayload {
  return {
    repoRoot: "/repo",
    repoRootDisplay: "/repo",
    firstRunPending: false,
    remoteControlAtStartup: false,
    envTokenActive: false,
    sessionHousekeepingEnabled: true,
    autoReviveEnabled: false,
    defaultModel: "auto",
    defaultCodexModel: "gpt-5.5",
    defaultEffort: "default",
    defaultClaudeEffort: "inherit",
    defaultCodexEffort: "inherit",
    operatorLanguage: "en",
    criticCli: "inherit",
    criticModel: "default",
    criticEffort: "high",
    plannerCli: "inherit",
    plannerModel: "default",
    plannerEffort: "default",
    recapCli: "claude",
    recapModel: "sonnet",
    recapEffort: "low",
    docAgentCli: "inherit",
    docAgentModel: "default",
    docAgentEffort: "low",
    namerCli: "claude",
    namerModel: "haiku",
    namerEffort: "low",
    autopilotCli: "claude",
    autopilotModel: "haiku",
    autopilotEffort: "low",
    defaultAgentProvider: "claude",
    upnextSkipCliPicker: false,
    authMode: "api-key",
    hasApiKey: true,
    prReviewCyclesCap: 3,
    prReviewCyclesMin: 1,
    prReviewCyclesMax: 8,
    planReviewCyclesCap: 5,
    planReviewCyclesMin: 1,
    planReviewCyclesMax: 12,
    extraCreditsDrainCeiling: 0,
    sessionRetentionDays: 30,
    sessionRetentionKeep: 250,
    previewHost: null,
    usageHoldEnabled: true,
    usageHoldPct: 90,
    usageHoldAutoRelease: true,
    queueMaxWorking: null,
    queueMaxWorkingDefault: 4,
    usageDowngradeEnabled: false,
    usageDowngradePct: 80,
    usageDowngradeModel: "haiku",
    mythosAvailable: false,
    tuiFullscreen: false,
    attendedSuperpowers: false,
    reducedPushMode: false,
    docAgentEnabled: false,
    judgeEnabled: false,
    judgeHasKey: false,
    judgeDailyUsd: 1,
    blockJudgeMode: "off" as const,
    upNextReadiness: false,
    docAgentAct: true,
    ...over,
  };
}

let fontStyle: HTMLStyleElement;
beforeEach(() => {
  fontStyle = document.createElement("style");
  fontStyle.textContent = `:root {
    --font-mono: ui-monospace, monospace;
    --color-panel: #1a1a1a;
    --color-line: #333;
    --color-line-bright: #555;
    --color-inset: #111;
    --color-ink: #ccc;
    --color-ink-bright: #fff;
    --color-muted: #666;
    --color-faint: #444;
    --color-amber: #f5a623;
    --color-green: #4caf50;
    --color-red: #f44336;
    --color-blue: #2196f3;
    --color-scrim: rgba(0,0,0,0.6);
    --fs-base: 13px;
    --fs-meta: 12px;
    --fs-micro: 10px;
    --fs-lg: 15px;
    --fs-xl: 18px;
  }
  *, *::before, *::after { box-sizing: border-box; }
  body { margin: 0; }`;
  document.head.appendChild(fontStyle);
  mockGetSettings.mockReset();
  mockVerify.mockReset();
  mockPutKey.mockReset();
  mockPutCodexModel.mockReset();
  mockPutCodexModel.mockImplementation(async (model) => ({ defaultCodexModel: model }));
  mockPutModel.mockReset();
  mockPutModel.mockImplementation(async (model) => ({ defaultModel: model }));
  // The toggle-only row specs assert these were NOT called, so they must not carry
  // calls over from a neighbouring test.
  mockPutHousekeeping.mockReset();
  mockPutHousekeeping.mockImplementation(async (enabled) => ({
    sessionHousekeepingEnabled: enabled,
  }));
  mockPutUpNextReadiness.mockReset();
  mockPutUpNextReadiness.mockImplementation(async (enabled) => ({ upNextReadiness: enabled }));
  // Default seed: api-key mode, key configured → Verify button renders.
  mockGetSettings.mockResolvedValue(settings());
});
afterEach(() => {
  fontStyle.remove();
  document.body.innerHTML = "";
});

const noop = () => {};

const verifyBtn = () => page.getByRole("button", { name: m.settings_auth_key_verify() });
const saveBtn = () => page.getByRole("button", { name: m.settings_auth_key_save(), exact: true });
const keyInput = () => page.getByRole("textbox", { name: m.settings_auth_key_label() });

async function mountCodingAgents() {
  // The default vitest-browser viewport is narrow → the mobile section LIST
  // would show and the pane (with every panel) would be hidden. These suites
  // exercise the desktop pane, so pin a desktop viewport first.
  await page.viewport(1280, 900);
  return render(Settings, { initialTab: "codingAgents", onclose: noop, onsaved: noop });
}

// The api-key block lives in the always-visible Claude Code engine card.
async function mountClaudeApiKeySettings() {
  await mountCodingAgents();
}

// The Coding CLI section: GLOBAL DEFAULTS and DEFAULT PER ENGINE (one card per
// CLI) are always visible; Agent environments is a collapsed row that expands
// in place.
const codingGroupNames = () => [m.settings_role_models_title()];

function codingSectionButton(name: string) {
  return page.getByRole("button", { name, exact: true });
}

function requiredCodingSectionButton(name: string) {
  const disclosure = codingSectionButton(name);
  const button = disclosure.query() as HTMLButtonElement | null;
  expect(button, `missing Coding CLI group button named "${name}"`).not.toBeNull();
  return { disclosure, button: button! };
}

function controlledSection(button: HTMLElement): HTMLElement {
  const id = button.getAttribute("aria-controls");
  expect(id, "disclosure has aria-controls").toBeTruthy();
  const content = document.getElementById(id!);
  expect(content, `controlled content #${id} stays mounted`).not.toBeNull();
  return content!;
}

function expectInitialCodingSectionState() {
  for (const name of codingGroupNames()) {
    const { button } = requiredCodingSectionButton(name);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(controlledSection(button).hidden).toBe(true);
  }
}

describe("Settings Coding CLI sections", () => {
  it("renders GLOBAL DEFAULTS and both engine cards open, Agent environments collapsed", async () => {
    await mountCodingAgents();

    // The GLOBAL DEFAULTS rows are always visible — no disclosure gate.
    await expect
      .element(page.getByRole("combobox", { name: m.settings_default_agent_provider_title() }))
      .toBeVisible();
    await expect
      .element(page.getByRole("combobox", { name: m.settings_default_effort_title() }))
      .toBeVisible();
    await expect
      .element(page.getByRole("switch", { name: m.settings_upnext_skip_cli_picker_label() }))
      .toBeVisible();

    // Both engines are configurable whichever CLI is the default (the seed is Claude).
    await expect.element(page.getByTestId("default-claude-model")).toBeVisible();
    await expect.element(page.getByTestId("default-codex-model")).toBeVisible();
    for (const engine of [m.settings_cli_claude(), m.settings_cli_codex()]) {
      await expect
        .element(page.getByRole("combobox", { name: m.settings_engine_effort_aria({ engine }) }))
        .toBeVisible();
    }

    for (const name of codingGroupNames()) {
      const { button } = requiredCodingSectionButton(name);
      expect(button.getAttribute("aria-expanded")).toBe("false");
      expect(controlledSection(button).hidden).toBe(true);
    }
  });

  it("click toggles a collapsed group without replacing its controlled content", async () => {
    await mountCodingAgents();
    const { disclosure, button } = requiredCodingSectionButton(m.settings_role_models_title());
    const content = controlledSection(button);
    expect(content.hidden).toBe(true);

    await disclosure.click();
    await expect.poll(() => button.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(content.id)).toBe(content);
    expect(content.hidden).toBe(false);

    const roleName = { name: m.settings_role_cli_label({ role: roleTitle("critic") }) };
    const roleCliSelect = page.getByRole("combobox", roleName).element();
    expect(content.contains(roleCliSelect)).toBe(true);

    await disclosure.click();
    await expect.poll(() => button.getAttribute("aria-expanded")).toBe("false");
    expect(document.getElementById(content.id)).toBe(content);
    expect(content.hidden).toBe(true);
    expect(content.contains(roleCliSelect)).toBe(true);

    await disclosure.click();
    await expect.poll(() => button.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(content.id)).toBe(content);
    expect(content.hidden).toBe(false);
    expect(page.getByRole("combobox", roleName).element()).toBe(roleCliSelect);
  });

  it("native Enter and Space button interaction toggles a focused disclosure", async () => {
    await mountCodingAgents();
    const { button } = requiredCodingSectionButton(m.settings_role_models_title());
    button.focus();
    expect(document.activeElement).toBe(button);

    await userEvent.keyboard("{Enter}");
    await expect.poll(() => button.getAttribute("aria-expanded")).toBe("true");

    await userEvent.keyboard(" ");
    await expect.poll(() => button.getAttribute("aria-expanded")).toBe("false");
  });

  it("preserves an expanded group while switching Settings sections", async () => {
    await page.viewport(1280, 900);
    await mountCodingAgents();
    const { disclosure, button } = requiredCodingSectionButton(m.settings_role_models_title());
    await disclosure.click();
    await expect.poll(() => button.getAttribute("aria-expanded")).toBe("true");

    await page.getByRole("tab", { name: m.settings_tab_session() }).click();
    await page.getByRole("tab", { name: m.settings_tab_coding_agents() }).click();

    await expect.poll(() => button.getAttribute("aria-expanded")).toBe("true");
    expect(controlledSection(button).hidden).toBe(false);
  });

  it("resets to all groups collapsed after Settings is remounted", async () => {
    const first = await mountCodingAgents();
    const { disclosure, button } = requiredCodingSectionButton(m.settings_role_models_title());
    await disclosure.click();
    await expect.poll(() => button.getAttribute("aria-expanded")).toBe("true");

    await first.unmount();
    await mountCodingAgents();

    expectInitialCodingSectionState();
  });
});

describe("Settings default coding environment", () => {
  it("shows the saved Recap CLI, model, and effort", async () => {
    await mountCodingAgents();
    const { disclosure } = requiredCodingSectionButton(m.settings_role_models_title());
    await disclosure.click();

    const role = "Recap";
    await expect.element(page.getByText(role, { exact: true })).toBeInTheDocument();
    await expect
      .element(page.getByRole("combobox", { name: m.settings_role_cli_label({ role }) }))
      .toHaveValue("claude");
    await expect
      .element(page.getByRole("combobox", { name: m.settings_role_model_label({ role }) }))
      .toHaveValue("sonnet");
    await expect
      .element(page.getByRole("combobox", { name: m.settings_role_effort_label({ role }) }))
      .toHaveValue("low");
  });

  it("shows both engines' saved models whichever CLI is the default", async () => {
    mockGetSettings.mockResolvedValue(
      settings({
        defaultAgentProvider: "claude",
        defaultModel: "opus",
        defaultCodexModel: "gpt-5.4",
      }),
    );
    await mountCodingAgents();

    const claude = page.getByTestId("default-claude-model");
    const codex = page.getByTestId("default-codex-model");
    await expect.element(claude).toHaveValue("opus");
    await expect.element(codex).toHaveValue("gpt-5.4");
    await page
      .getByRole("combobox", { name: m.settings_default_agent_provider_title() })
      .selectOptions("codex");
    await expect.element(claude).toHaveValue("opus");
    await expect.element(codex).toHaveValue("gpt-5.4");
  });

  it("shows Fast costs and saves a Codex speed default independently of the default CLI", async () => {
    mockGetSettings.mockResolvedValue(
      settings({ defaultAgentProvider: "claude", defaultCodexSpeed: "codex" }),
    );
    vi.mocked(getCodexSpeedOptions).mockResolvedValue({ fastUnavailable: null });
    vi.mocked(putDefaultCodexSpeed).mockResolvedValue({ defaultCodexSpeed: "fast" });
    await mountCodingAgents();

    await expect.element(page.getByText(m.codex_speed_cost(), { exact: false })).toBeVisible();
    const speed = page.getByRole("combobox", { name: m.codex_speed_default_label() });
    await speed.selectOptions("fast");
    await vi.waitFor(() => expect(putDefaultCodexSpeed).toHaveBeenCalledWith("fast"));
    await expect.element(speed).toHaveValue("fast");
  });

  it("explains unavailable Codex Fast settings and reverts a rejected save", async () => {
    mockGetSettings.mockResolvedValue(settings({ defaultCodexSpeed: "fast" }));
    vi.mocked(getCodexSpeedOptions).mockResolvedValue({ fastUnavailable: "disabled" });
    vi.mocked(putDefaultCodexSpeed).mockRejectedValue(new Error("save failed"));
    await mountCodingAgents();

    await expect.element(page.getByText(m.codex_speed_unavailable_policy())).toBeVisible();
    const speed = page.getByRole("combobox", { name: m.codex_speed_default_label() });
    await speed.selectOptions("codex");
    await expect
      .element(page.getByRole("alert").filter({ hasText: m.codex_speed_save_failed() }))
      .toBeVisible();
    await expect.element(speed).toHaveValue("fast");
  });

  it("saves the Codex model while Claude Code is the default CLI", async () => {
    mockGetSettings.mockResolvedValue(
      settings({ defaultAgentProvider: "claude", defaultCodexModel: "gpt-5.4" }),
    );
    await mountCodingAgents();

    const model = page.getByTestId("default-codex-model");
    await model.selectOptions("gpt-5.6-luna");

    await vi.waitFor(() => expect(mockPutCodexModel).toHaveBeenCalledWith("gpt-5.6-luna"));
  });

  it("reverts a Codex model change when saving fails", async () => {
    toasts.items = [];
    mockGetSettings.mockResolvedValue(
      settings({ defaultAgentProvider: "codex", defaultCodexModel: "gpt-5.4" }),
    );
    mockPutCodexModel.mockRejectedValue(new Error("save failed"));
    await mountCodingAgents();

    const model = page.getByTestId("default-codex-model");
    await model.selectOptions("gpt-5.6-luna");

    await expect.element(model).toHaveValue("gpt-5.4");
    await vi.waitFor(() =>
      expect(
        toasts.items.some((toast) => toast.text === m.settings_default_codex_model_save_failed()),
      ).toBe(true),
    );
  });

  const codexEffort = () =>
    page.getByRole("combobox", {
      name: m.settings_engine_effort_aria({ engine: m.settings_cli_codex() }),
    });
  const codexCard = () => page.getByRole("region", { name: m.settings_cli_codex() });
  const codexStarts = (part: "value" | "source") =>
    codexCard().element().querySelector(`.starts-${part}`)?.textContent?.trim();

  it("saves an engine's own default effort and shows what the engine starts with", async () => {
    mockPutEngineEffort.mockClear();
    mockGetSettings.mockResolvedValue(
      settings({
        defaultCodexModel: "gpt-6.1-sol",
        defaultEffort: "high",
        defaultCodexEffort: "inherit",
      }),
    );
    await mountCodingAgents();

    await expect.element(codexEffort()).toHaveValue("inherit");
    const model = configuredModelLabel("gpt-6.1-sol");
    await expect.poll(() => codexStarts("value")).toBe(`${model} · ${effortLabel("high")}`);
    await expect.poll(() => codexStarts("source")).toBe(m.settings_engine_effort_source_inherit());

    await codexEffort().selectOptions("xhigh");
    await vi.waitFor(() =>
      expect(mockPutEngineEffort).toHaveBeenCalledWith("defaultCodexEffort", "xhigh"),
    );
    await expect.poll(() => codexStarts("value")).toBe(`${model} · ${effortLabel("xhigh")}`);
    await expect.poll(() => codexStarts("source")).toBe(m.settings_engine_effort_source_own());
  });

  it("names the global effort in each engine's follow-global option", async () => {
    mockGetSettings.mockResolvedValue(settings({ defaultEffort: "high" }));
    await mountCodingAgents();

    const inherit = (codexEffort().element() as HTMLSelectElement).options[0]!;
    expect(inherit.value).toBe("inherit");
    expect(inherit.textContent?.trim()).toBe(
      m.settings_engine_effort_inherit({ effort: effortLabel("high") }),
    );
    await page
      .getByRole("combobox", { name: m.settings_default_effort_title() })
      .selectOptions("low");
    await expect
      .poll(() => (codexEffort().element() as HTMLSelectElement).options[0]!.textContent?.trim())
      .toBe(m.settings_engine_effort_inherit({ effort: effortLabel("low") }));
  });

  it("offers Ultra for Codex but not for Claude Code", async () => {
    mockGetSettings.mockResolvedValue(settings({ defaultCodexModel: "gpt-6.1-sol" }));
    await mountCodingAgents();

    const values = (engine: string) =>
      [
        ...(
          page
            .getByRole("combobox", { name: m.settings_engine_effort_aria({ engine }) })
            .element() as HTMLSelectElement
        ).options,
      ].map((o) => o.value);
    expect(values(m.settings_cli_codex())).toContain("ultra");
    expect(values(m.settings_cli_claude())).not.toContain("ultra");
  });

  it("reverts an engine effort change when saving fails", async () => {
    toasts.items = [];
    mockGetSettings.mockResolvedValue(settings({ defaultCodexEffort: "inherit" }));
    mockPutEngineEffort.mockRejectedValueOnce(new Error("save failed"));
    await mountCodingAgents();

    await codexEffort().selectOptions("high");

    await expect.element(codexEffort()).toHaveValue("inherit");
    await vi.waitFor(() =>
      expect(
        toasts.items.some(
          (toast) =>
            toast.text === m.settings_engine_effort_save_failed({ engine: m.settings_cli_codex() }),
        ),
      ).toBe(true),
    );
  });

  describe("Quick start (#3507)", () => {
    const qsBox = (engine: string) =>
      page.getByRole("checkbox", { name: m.settings_quick_start_show_aria({ engine }) });
    const qsModel = (engine: string) =>
      page.getByRole("combobox", { name: m.settings_quick_start_model_aria({ engine }) });
    const qsEffort = (engine: string) =>
      page.getByRole("combobox", { name: m.settings_quick_start_effort_aria({ engine }) });
    const claude = () => m.settings_cli_claude();
    const codex = () => m.settings_cli_codex();

    it("shows the stored presets again after a reload", async () => {
      mockGetSettings.mockResolvedValue(
        settings({
          upnextQuickStarts: {
            claude: { enabled: true, model: "claude-opus-5-5", effort: "high" },
            codex: { enabled: false, model: null, effort: null },
          },
        }),
      );
      await mountCodingAgents();

      await expect.element(qsBox(claude())).toBeChecked();
      await expect.element(qsModel(claude())).toHaveValue("claude-opus-5-5");
      await expect.element(qsEffort(claude())).toHaveValue("high");
      await expect.element(qsBox(codex())).not.toBeChecked();
      await expect.element(qsModel(codex())).toHaveValue("default");
      await expect.element(qsEffort(codex())).toHaveValue("default");
    });

    it("sends one entry for one CLI per change, null for the CLI default", async () => {
      mockPutQuickStart.mockClear();
      mockGetSettings.mockResolvedValue(settings());
      await mountCodingAgents();

      await qsBox(codex()).click();
      await vi.waitFor(() =>
        expect(mockPutQuickStart).toHaveBeenLastCalledWith("codex", {
          enabled: true,
          model: null,
          effort: null,
        }),
      );
      await qsModel(codex()).selectOptions("gpt-6.1-sol");
      await vi.waitFor(() =>
        expect(mockPutQuickStart).toHaveBeenLastCalledWith("codex", {
          enabled: true,
          model: "gpt-6.1-sol",
          effort: null,
        }),
      );
      await qsEffort(codex()).selectOptions("ultra");
      await vi.waitFor(() =>
        expect(mockPutQuickStart).toHaveBeenLastCalledWith("codex", {
          enabled: true,
          model: "gpt-6.1-sol",
          effort: "ultra",
        }),
      );
      expect(mockPutQuickStart).toHaveBeenCalledTimes(3);
    });

    it("offers localized Codex family presets and saves the alias", async () => {
      mockPutQuickStart.mockClear();
      mockGetSettings.mockResolvedValue(
        settings({
          upnextQuickStarts: {
            codex: { enabled: true, model: "codex-latest-astra", effort: "max" },
          },
        }),
      );
      await mountCodingAgents();
      await expect.element(qsModel(codex())).toHaveValue("codex-latest-astra");
      for (const label of [
        m.model_configured_codex_astra_latest(),
        m.model_configured_codex_luna_latest(),
        m.model_configured_codex_sol_latest(),
        m.model_configured_codex_terra_latest(),
      ]) {
        await expect
          .element(qsModel(codex()).getByRole("option", { name: label }))
          .toBeInTheDocument();
      }
      await qsModel(codex()).selectOptions("codex-latest-sol");
      await vi.waitFor(() =>
        expect(mockPutQuickStart).toHaveBeenLastCalledWith("codex", {
          enabled: true,
          model: "codex-latest-sol",
          effort: "max",
        }),
      );
    });

    it("resets an effort the new model does not offer, in the same save", async () => {
      mockPutQuickStart.mockClear();
      mockGetSettings.mockResolvedValue(
        settings({
          upnextQuickStarts: { codex: { enabled: true, model: "gpt-6.1-sol", effort: "ultra" } },
        }),
      );
      await mountCodingAgents();

      await qsModel(codex()).selectOptions("gpt-5.5");
      await vi.waitFor(() =>
        expect(mockPutQuickStart).toHaveBeenLastCalledWith("codex", {
          enabled: true,
          model: "gpt-5.5",
          effort: null,
        }),
      );
      await expect.element(qsEffort(codex())).toHaveValue("default");
    });

    it("reverts the row and alerts when saving fails", async () => {
      toasts.items = [];
      mockGetSettings.mockResolvedValue(settings());
      mockPutQuickStart.mockRejectedValueOnce(new Error("save failed"));
      await mountCodingAgents();

      await qsBox(claude()).click();

      await expect.element(qsBox(claude())).not.toBeChecked();
      await vi.waitFor(() =>
        expect(
          toasts.items.some(
            (toast) => toast.text === m.settings_quick_start_save_failed({ engine: claude() }),
          ),
        ).toBe(true),
      );
    });
  });

  it("names the substitute's own default in the failover note", async () => {
    mockGetSettings.mockResolvedValue(
      settings({
        defaultAgentProvider: "codex",
        defaultCodexModel: "gpt-6.1-sol",
        defaultEffort: "high",
        defaultCodexEffort: "xhigh",
        providerFailover: { active: true, from: "claude", current: "codex" },
      }),
    );
    await mountCodingAgents();

    await expect
      .element(
        page.getByText(
          m.settings_default_cli_failover_engine({
            engine: m.settings_cli_codex(),
            model: configuredModelLabel("gpt-6.1-sol"),
            effort: effortLabel("xhigh"),
          }),
          { exact: false },
        ),
      )
      .toBeVisible();
  });

  // The role "Effective:" line states what the role WILL run on, so it must use the
  // configured label ("Opus (latest)") and match the picker above it — not the record
  // label a session card shows. Reverting resolvedRoleEnv() to modelLabel() renders a
  // bare "opus" here and fails this.
  //
  // Three preconditions, each of which would otherwise make this vacuous or wrong:
  //  - seed a CONCRETE defaultModel: the shared fixture uses "auto", which takes the
  //    provider-default branch and never reaches the model label at all;
  //  - compose the provider half from settings_cli_claude() — the panel's own
  //    providerLabel() uses it, not agent_provider_claude() (identical text today, so
  //    the wrong key would pass while pinning a key this panel never calls);
  //  - scope to ONE role row: every inherit-CLI role renders identical text, so a bare
  //    getByText matches several. Anchoring on the row's per-role CLI combobox pins the
  //    assertion to a role rather than to DOM order (which an nth/first would).
  it("shows a role's effective environment with the configured model label", async () => {
    mockGetSettings.mockResolvedValue(
      settings({ defaultAgentProvider: "claude", defaultModel: "opus", criticCli: "inherit" }),
    );
    await mountCodingAgents();

    const { disclosure, button } = requiredCodingSectionButton(m.settings_role_models_title());
    if (button.getAttribute("aria-expanded") === "false") await disclosure.click();

    const cli = page.getByRole("combobox", {
      name: m.settings_role_cli_label({ role: roleTitle("critic") }),
    });
    await expect.element(cli).toHaveValue("inherit");

    const row = (cli.query() as HTMLElement | null)?.closest(".rrow");
    expect(row, "critic role row").not.toBeNull();
    expect(row!.textContent).toContain(
      m.settings_role_model_effective({
        model: `${m.settings_cli_claude()} · ${m.model_configured_opus_latest()}`,
      }),
    );
  });

  // #2240: a settings PUT that answers 200 WITHOUT the field it owns must not poison the local
  // value. `defaultModel = undefined` throws inside SettingsCodingCliPanel's `is1mModel`
  // ($derived(defaultModel.endsWith("[1m]"))) during Svelte's flush; that abandons the batch, so
  // every effect not yet processed stays dirty forever and the whole dialog stops reacting until a
  // page reload. The visible tell was a role's guidance line frozen on the global default's copy
  // while its own "Effective:" line kept tracking — so this asserts on the guidance line.
  //
  // Both halves matter: without the toHaveValue check the role pickers could be inert for an
  // unrelated reason, and without the not.toContain the assertion would pass on a guidance line
  // that merely happens to mention several models.
  it("a settings PUT that omits its own field leaves the dialog reactive", async () => {
    mockGetSettings.mockResolvedValue(
      settings({ defaultAgentProvider: "claude", defaultModel: "opus", plannerCli: "inherit" }),
    );
    // Exactly what the demo router used to answer for every unhandled settings mutation.
    mockPutModel.mockResolvedValue({} as { defaultModel: string });
    await mountCodingAgents();

    const { disclosure, button } = requiredCodingSectionButton(m.settings_role_models_title());
    if (button.getAttribute("aria-expanded") === "false") await disclosure.click();

    await page.getByTestId("default-claude-model").selectOptions("sonnet");
    await vi.waitFor(() => expect(mockPutModel).toHaveBeenCalledWith("sonnet"));

    const cli = page.getByRole("combobox", {
      name: m.settings_role_cli_label({ role: roleTitle("planner") }),
    });
    await cli.selectOptions("codex");
    const roleModel = page.getByRole("combobox", {
      name: m.settings_role_model_label({ role: roleTitle("planner") }),
    });
    await roleModel.selectOptions("gpt-6-astra");
    await expect.element(roleModel).toHaveValue("gpt-6-astra");

    const row = (cli.query() as HTMLElement | null)?.closest(".rrow");
    expect(row, "planner role row").not.toBeNull();
    await vi.waitFor(() => {
      const guidance = row!.querySelector(".model-guidance");
      expect(guidance?.textContent).toContain(m.model_guidance_codex_6_astra());
    });
    // The frozen line reported in #2240 was the GLOBAL default's guidance.
    expect(row!.querySelector(".model-guidance")!.textContent).not.toContain(
      m.model_guidance_claude_opus(),
    );
  });
});

describe("Settings api-key verify", () => {
  it("opts the key field out of password managers", async () => {
    await mountClaudeApiKeySettings();
    await expect.element(keyInput()).toHaveAttribute("data-1p-ignore");
    await expect.element(keyInput()).toHaveAttribute("autocomplete", "new-password");
  });

  it("verify → OK renders the verified line", async () => {
    mockVerify.mockResolvedValue({ ok: true });
    await mountClaudeApiKeySettings();

    await expect.element(verifyBtn()).toBeInTheDocument();
    await verifyBtn().click();

    await expect.element(page.getByText(m.settings_auth_key_verify_ok())).toBeInTheDocument();
  });

  it("verify → failed surfaces the not-authenticated message AND the verbatim detail", async () => {
    mockVerify.mockResolvedValue({
      ok: false,
      reason: "not-authenticated",
      detail: "invalid x-api-key",
    });
    await mountClaudeApiKeySettings();

    await expect.element(verifyBtn()).toBeInTheDocument();
    await verifyBtn().click();

    // The failed line prefixes the failure header, then the resolved not-authenticated
    // message, then the verbatim server detail (surfaced as data, not translated).
    await expect
      .element(page.getByText(m.settings_auth_key_verify_not_authenticated(), { exact: false }))
      .toBeInTheDocument();
    await expect.element(page.getByText("invalid x-api-key", { exact: false })).toBeInTheDocument();
    // Not the OK state.
    await expect.element(page.getByText(m.settings_auth_key_verify_ok())).not.toBeInTheDocument();
  });

  it("verify throw → fail-closed (renders FAILED, never OK)", async () => {
    mockVerify.mockRejectedValue(new Error("boom"));
    await mountClaudeApiKeySettings();

    await expect.element(verifyBtn()).toBeInTheDocument();
    await verifyBtn().click();

    // A thrown probe must read as a failure, not silently pass.
    await expect
      .element(page.getByText(m.settings_auth_key_verify_error_generic(), { exact: false }))
      .toBeInTheDocument();
    await expect.element(page.getByText(m.settings_auth_key_verify_ok())).not.toBeInTheDocument();
  });

  it("saving a key auto-verifies it (the key gap) and renders the verdict", async () => {
    // Start with NO key so the Save flow is the thing under test.
    mockGetSettings.mockResolvedValue(settings({ hasApiKey: false }));
    mockPutKey.mockResolvedValue({ hasApiKey: true });
    mockVerify.mockResolvedValue({ ok: true });
    await mountClaudeApiKeySettings();

    await expect.element(keyInput()).toBeInTheDocument();
    await keyInput().fill("sk-ant-test");
    await saveBtn().click();

    // Auto-verify must have fired off the back of a successful save…
    await vi.waitFor(() => expect(mockVerify).toHaveBeenCalled());
    // …and its verdict renders inline.
    await expect.element(page.getByText(m.settings_auth_key_verify_ok())).toBeInTheDocument();
  });
});

// The 5b mobile layout: the tab strip / dropdown is gone. A plain open lands on
// a full-screen section LIST; tapping a row drills into that section's detail
// page (a labelled region — no tablist exists on mobile); ‹ goes back. Desktop
// keeps the tab pattern on the nav rail.
describe("Settings responsive navigation", () => {
  const onePlugin = [
    {
      id: "p1",
      name: "Demo",
      version: "1.0.0",
      health: "ok" as const,
      lastError: null,
      status: {},
      ui: null,
      gearItem: null,
    },
  ];

  afterEach(async () => {
    await page.viewport(1280, 900); // restore a sane width for other suites
  });

  it("narrow viewport → section list, drill-in detail, and back", async () => {
    await page.viewport(360, 900); // ≤768px → mobile sheet
    render(Settings, { plugins: onePlugin, onclose: noop, onsaved: noop });

    // List mode: section rows render as buttons (no tab roles, no panel region).
    const pluginsRow = page.getByRole("button", { name: m.settings_tab_plugins(), exact: false });
    await expect.element(pluginsRow).toBeVisible();
    await expect
      .element(page.getByRole("tab", { name: m.settings_tab_plugins() }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("region", { name: m.settings_tab_workspace() }))
      .not.toBeInTheDocument();

    // Drill in: the Plugins detail page is a labelled region; the list is gone.
    await pluginsRow.click();
    await expect
      .element(page.getByRole("region", { name: m.settings_tab_plugins() }))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: m.settings_tab_device(), exact: false }))
      .not.toBeInTheDocument();

    // Back returns to the list.
    await page.getByRole("button", { name: m.settings_back_aria() }).click();
    await expect
      .element(page.getByRole("button", { name: m.settings_tab_device(), exact: false }))
      .toBeVisible();
  });

  it("narrow viewport → a deep link drills straight into the section detail", async () => {
    await page.viewport(360, 900);
    render(Settings, {
      initialTab: "plugins",
      initialMobileView: "detail",
      plugins: onePlugin,
      onclose: noop,
      onsaved: noop,
    });

    await expect
      .element(page.getByRole("region", { name: m.settings_tab_plugins() }))
      .toBeInTheDocument();
  });

  it("desktop viewport → Plugins renders as a rail tab and the panel is a tabpanel", async () => {
    await page.viewport(1280, 900); // >768px → nav rail with tab semantics
    render(Settings, { plugins: onePlugin, onclose: noop, onsaved: noop });

    await expect
      .element(page.getByRole("tab", { name: m.settings_tab_plugins() }))
      .toBeInTheDocument();
    // The active panel carries the tab pattern's tabpanel role on desktop.
    await expect
      .element(page.getByRole("tabpanel", { name: m.settings_tab_workspace() }))
      .toBeInTheDocument();
  });

  it("renders Steers between Coding CLI and Plugins in its own panel", async () => {
    await page.viewport(1280, 900);
    render(Settings, { initialTab: "steers", onclose: noop, onsaved: noop });

    const tabs = [...document.querySelectorAll<HTMLElement>('[role="tab"]')];
    const labels = tabs.map((tab) => tab.querySelector(".ilabel")?.textContent?.trim());
    expect(labels.indexOf(m.settings_tab_steers())).toBe(
      labels.indexOf(m.settings_tab_coding_agents()) + 1,
    );
    expect(labels.indexOf(m.settings_tab_plugins())).toBe(
      labels.indexOf(m.settings_tab_steers()) + 1,
    );

    const steersPanel = document.querySelector<HTMLElement>("#settings-panel-steers");
    const sessionPanel = document.querySelector<HTMLElement>("#settings-panel-session");
    expect(steersPanel?.getAttribute("role")).toBe("tabpanel");
    expect(steersPanel?.querySelector(".editor")).not.toBeNull();
    expect(sessionPanel?.querySelector(".editor")).toBeNull();
  });
});

describe("Settings plugin pages", () => {
  const plug = (id: string, name: string, label: string) => ({
    id,
    name,
    version: "1.0.0",
    health: "ok" as const,
    lastError: null,
    status: null,
    bundled: true,
    ui: {
      schemaVersion: 1 as const,
      slot: "settings-panel" as const,
      root: { type: "text-input", props: { name: "field", label, value: "" } },
    },
    gearItem: null,
  });
  const two = [plug("beta", "Beta", "Webhook"), plug("alpha", "Alpha", "Threshold")];
  const tab = (name: string) => page.getByRole("tab", { name, exact: false });

  afterEach(async () => {
    await page.viewport(1280, 900);
  });

  it("the rail lists every plugin while Plugins is open, one click from its page", async () => {
    await page.viewport(1280, 900);
    render(Settings, { plugins: two, onclose: noop, onsaved: noop });
    expect(tab("Alpha").query()).toBeNull();
    await tab(m.settings_tab_plugins()).click();
    const rail = [...document.querySelectorAll(".item.child .ilabel")].map((n) => n.textContent);
    expect(rail.map((t) => t?.trim())).toEqual(["Alpha", "Beta"]);

    await tab("Beta").click();
    await expect.element(tab("Beta")).toHaveAttribute("aria-selected", "true");
    await expect.element(page.getByLabelText("Webhook")).toBeVisible();
    expect(document.getElementById("settings-plugin-page-alpha")!.hidden).toBe(true);
  });

  it("an unsaved edit survives a visit to another plugin", async () => {
    await page.viewport(1280, 900);
    render(Settings, {
      initialTab: "plugins",
      focusPluginId: "beta",
      plugins: two,
      onclose: noop,
      onsaved: noop,
    });
    await page.getByLabelText("Webhook").fill("typed");
    await tab("Alpha").click();
    await expect.element(page.getByLabelText("Threshold", { exact: true })).toBeVisible();
    await tab("Beta").click();
    await expect.element(page.getByLabelText("Webhook")).toHaveValue("typed");
  });

  it("arrow keys move through the nested entries and keep focus", async () => {
    await page.viewport(1280, 900);
    render(Settings, { initialTab: "plugins", plugins: two, onclose: noop, onsaved: noop });
    (tab(m.settings_tab_plugins()).element() as HTMLElement).focus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(tab("Alpha")).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    await vi.waitFor(() => expect(document.querySelector(".item.child")).toBeNull());
    expect(document.activeElement?.getAttribute("role")).toBe("tab");
    expect(document.activeElement?.getAttribute("aria-selected")).toBe("true");
  });

  it("a control scrolled into view lands below the sticky page header", async () => {
    await page.viewport(1280, 500);
    const long = plug("long", "Long", "Last field");
    const filler = { type: "text", props: { value: "row" } };
    const ui = {
      ...long.ui,
      root: {
        type: "stack",
        children: [
          ...Array.from({ length: 30 }, () => filler),
          long.ui.root,
          ...Array(30).fill(filler),
        ],
      },
    };
    render(Settings, {
      initialTab: "plugins",
      focusPluginId: "long",
      plugins: [{ ...long, ui }],
      onclose: noop,
      onsaved: noop,
    });
    const input = page.getByLabelText("Last field").element();
    input.scrollIntoView({ block: "start" });
    const header = document.querySelector("#settings-plugin-page-long > header")!;
    expect(header.getBoundingClientRect().top).toBeGreaterThan(0);
    expect(input.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      header.getBoundingClientRect().bottom,
    );
  });

  it("opening a plugin from the overview keeps focus in the dialog, so Escape closes it", async () => {
    await page.viewport(1280, 900);
    const onclose = vi.fn();
    render(Settings, { initialTab: "plugins", plugins: two, onclose, onsaved: noop });
    await page.getByRole("button", { name: /Beta/ }).click();
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(document.getElementById("settings-plugin-page-beta")),
    );
    await userEvent.keyboard("{Escape}");
    expect(onclose).toHaveBeenCalledOnce();
  });

  it("a deep link that scrolls inside its section keeps that position", async () => {
    await page.viewport(1280, 500);
    render(Settings, {
      initialTab: "session",
      focusCredits: true,
      onclose: noop,
      onsaved: noop,
    });
    await tick();
    expect(document.querySelector(".pbody")!.scrollTop).toBeGreaterThan(0);
  });

  it("search finds a plugin by the label of one of its fields", async () => {
    await page.viewport(1280, 900);
    render(Settings, { plugins: two, onclose: noop, onsaved: noop });
    await page.getByPlaceholder(m.settings_search_placeholder()).fill("webhook");
    await expect.element(tab("Beta")).toBeVisible();
    expect(tab("Alpha").query()).toBeNull();
  });

  it("phone: a deep link opens the page; back goes to the overview, then the list", async () => {
    await page.viewport(360, 900);
    render(Settings, {
      initialTab: "plugins",
      initialMobileView: "detail",
      focusPluginId: "beta",
      plugins: two,
      onclose: noop,
      onsaved: noop,
    });
    await expect.element(page.getByLabelText("Webhook")).toBeVisible();
    const back = page.getByRole("button", { name: m.settings_back_aria() });
    await back.click();
    await expect.element(page.getByRole("button", { name: /Alpha/ })).toBeVisible();
    await back.click();
    await expect
      .element(page.getByRole("button", { name: m.settings_tab_device(), exact: false }))
      .toBeVisible();
  });

  it("a deep link to a plugin that is not loaded shows the overview", async () => {
    await page.viewport(1280, 900);
    render(Settings, {
      initialTab: "plugins",
      focusPluginId: "gone",
      plugins: two,
      onclose: noop,
      onsaved: noop,
    });
    await expect.element(tab(m.settings_tab_plugins())).toHaveAttribute("aria-selected", "true");
    expect(document.querySelectorAll(".prow")).toHaveLength(2);
  });
});

describe("Settings phone swipe back", () => {
  // Synthetic touches: the attachment reads only clientX/clientY from `touches`. Each one lands
  // 500ms after the last, so back-to-back dispatches never read as a flick.
  let clock = 0;
  function fakeTouch(type: string, x: number, y: number): Event {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, "touches", {
      value: type === "touchend" ? [] : [{ clientX: x, clientY: y }],
      configurable: true,
    });
    Object.defineProperty(e, "timeStamp", { value: (clock += 500), configurable: true });
    return e;
  }
  function drag(el: Element, from: [number, number], to: [number, number]) {
    el.dispatchEvent(fakeTouch("touchstart", ...from));
    el.dispatchEvent(fakeTouch("touchmove", ...to));
    el.dispatchEvent(fakeTouch("touchend", ...to));
  }
  const card = () => document.querySelector<HTMLElement>(".card")!;

  afterEach(async () => {
    await page.viewport(1280, 900);
  });

  it("narrow: a section page swipes back to the list, the list swipes closed", async () => {
    await page.viewport(360, 900);
    const onclose = vi.fn();
    render(Settings, { onclose, onsaved: noop });
    const deviceRow = page.getByRole("button", { name: m.settings_tab_device(), exact: false });
    await deviceRow.click();
    await expect.element(deviceRow).not.toBeInTheDocument();
    drag(card(), [10, 300], [300, 300]);
    await expect.element(deviceRow).toBeVisible();
    expect(onclose).not.toHaveBeenCalled();
    drag(card(), [10, 300], [40, 300]); // short: stays
    expect(onclose).not.toHaveBeenCalled();
    drag(card(), [10, 300], [300, 300]);
    expect(onclose).toHaveBeenCalledOnce();
  });

  it("desktop: no swipe", async () => {
    await page.viewport(1280, 900);
    const onclose = vi.fn();
    render(Settings, { onclose, onsaved: noop });
    await expect.element(page.getByRole("dialog")).toBeInTheDocument();
    drag(card(), [10, 300], [300, 300]);
    expect(onclose).not.toHaveBeenCalled();
    expect(card().dataset.swipeBack).toBeUndefined();
  });
});

describe("Settings dialog layout stability", () => {
  afterEach(async () => {
    await page.viewport(1280, 900);
  });

  function cardMetrics() {
    const card = document.querySelector<HTMLElement>(".card");
    expect(card).not.toBeNull();
    const rect = card!.getBoundingClientRect();
    return {
      top: rect.top,
      height: rect.height,
      computedHeight: getComputedStyle(card!).height,
    };
  }

  it("desktop section switches keep the modal shell stable", async () => {
    await page.viewport(1280, 900);
    render(Settings, { onclose: noop, onsaved: noop });

    await expect
      .element(page.getByRole("tabpanel", { name: m.settings_tab_workspace() }))
      .toBeInTheDocument();
    const before = cardMetrics();

    await page.getByRole("tab", { name: m.settings_tab_session() }).click();
    await expect
      .element(page.getByRole("tabpanel", { name: m.settings_tab_session() }))
      .toBeInTheDocument();

    // One scroller for every section: the shell's pane body.
    const paneBody = document.querySelector<HTMLElement>(".pbody");
    expect(paneBody).not.toBeNull();
    expect(getComputedStyle(paneBody!).overflowY).toBe("auto");

    const after = cardMetrics();
    expect(after.computedHeight).toBe(before.computedHeight);

    if (before.height > 0 && after.height > 0) {
      expect(after.height).toBeCloseTo(before.height, 0);
      expect(after.top).toBeCloseTo(before.top, 0);
    }
  });
});

// The redesign's search: filters the rail with amber match-count badges, shows
// "N matches" in the pane header, highlights matched substrings, auto-expands
// matching collapsed groups; `/` focuses, Esc clears before it closes.
describe("Settings search", () => {
  afterEach(async () => {
    await page.viewport(1280, 900);
  });

  const searchInput = () => page.getByRole("textbox", { name: m.settings_search_aria() });

  it("typing filters: badge on the rail, header count, highlights, group auto-expand", async () => {
    await page.viewport(1280, 900);
    await mountCodingAgents();

    // "recap" hits the Recap role row inside the collapsed Agent environments
    // group, so both the badge and the auto-expand behavior are exercised.
    // Expected counts come from the same index the app derives them from, so
    // copy edits can't desync this test.
    const { matchCount, sectionSearchRows } = await import("#lib/settings-search.js");
    const query = "recap";
    const expected = matchCount(sectionSearchRows({}).codingAgents, query);
    expect(expected).toBeGreaterThan(0);

    await searchInput().fill(query);

    // Rail badge on the Coding CLI tab shows the section's match count.
    const cliTab = page
      .getByRole("tab", { name: m.settings_tab_coding_agents(), exact: false })
      .element() as HTMLElement;
    await expect.poll(() => cliTab.textContent).toContain(String(expected));

    // Pane header shows the count for the active section.
    await expect
      .element(
        page.getByText(
          expected === 1
            ? m.settings_search_match_one({ query })
            : m.settings_search_matches({ count: expected, query }),
        ),
      )
      .toBeVisible();

    // The matching collapsed group auto-expanded and the substring is marked.
    const { button } = requiredCodingSectionButton(m.settings_role_models_title());
    await expect.poll(() => button.getAttribute("aria-expanded")).toBe("true");
    await expect.poll(() => document.querySelectorAll("mark").length).toBeGreaterThan(0);
  });

  it("kept panels highlight their indexed labels too (badge ⇄ highlight parity)", async () => {
    await page.viewport(1280, 900);
    await mountCodingAgents();

    // A Device-only term: matches its indexed rows, so the Device rail badge
    // must light AND drilling in must show in-pane highlights — the four kept
    // panels receive the query even though their internals weren't rebuilt.
    const { matchCount, sectionSearchRows } = await import("#lib/settings-search.js");
    const query = "contrast";
    const expected = matchCount(sectionSearchRows({}).device, query);
    expect(expected).toBeGreaterThan(0);

    await searchInput().fill(query);

    const deviceTab = page
      .getByRole("tab", { name: m.settings_tab_device(), exact: false })
      .element() as HTMLElement;
    await expect.poll(() => deviceTab.textContent).toContain(String(expected));

    await page.getByRole("tab", { name: m.settings_tab_device(), exact: false }).click();
    const devicePanel = document.querySelector<HTMLElement>("#settings-panel-device");
    expect(devicePanel).not.toBeNull();
    await expect.poll(() => devicePanel!.querySelectorAll("mark").length).toBeGreaterThan(0);
  });

  it("counts and highlights matches in the Steers section", async () => {
    await page.viewport(1280, 900);
    await mountCodingAgents();

    const { matchCount, sectionSearchRows } = await import("#lib/settings-search.js");
    const query = "saved";
    const expected = matchCount(sectionSearchRows({}).steers, query);
    expect(expected).toBeGreaterThan(0);

    await searchInput().fill(query);

    const steersTab = page
      .getByRole("tab", { name: m.settings_tab_steers(), exact: false })
      .element() as HTMLElement;
    await expect.poll(() => steersTab.textContent).toContain(String(expected));

    await page.getByRole("tab", { name: m.settings_tab_steers(), exact: false }).click();
    const steersPanel = document.querySelector<HTMLElement>("#settings-panel-steers");
    expect(steersPanel).not.toBeNull();
    await expect.poll(() => steersPanel!.querySelectorAll("mark").length).toBeGreaterThan(0);
  });

  it("`/` focuses the search field; Esc clears the query, second Esc closes", async () => {
    await page.viewport(1280, 900);
    const onclose = vi.fn();
    render(Settings, { initialTab: "codingAgents", onclose, onsaved: noop });

    await userEvent.keyboard("/");
    const input = searchInput().element() as HTMLInputElement;
    await expect.poll(() => document.activeElement).toBe(input);

    await userEvent.keyboard("model");
    await expect.poll(() => input.value).toBe("model");

    // First Esc clears the query and must NOT close the dialog…
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => input.value).toBe("");
    expect(onclose).not.toHaveBeenCalled();

    // …the second (empty field) falls through to the dialog's close.
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(onclose).toHaveBeenCalled());
  });
});

// The 5b mobile section list surfaces live current-value summaries and the
// diagnostics ISSUE chip (red, only while issues are active).
describe("Settings mobile section list", () => {
  afterEach(async () => {
    await page.viewport(1280, 900);
  });

  it("shows the diagnostics issue chip when a check is broken", async () => {
    await page.viewport(360, 900);
    render(Settings, {
      initialDiagnostics: [
        {
          id: "bun",
          state: "error" as const,
          hintKey: "diagnostics_hint_bun_missing",
        },
      ],
      onclose: noop,
      onsaved: noop,
    });

    await expect.element(page.getByText(m.settings_diag_issue_one())).toBeVisible();
  });

  it("shows no issue chip when diagnostics are clean", async () => {
    await page.viewport(360, 900);
    render(Settings, {
      initialDiagnostics: [{ id: "bun", state: "ok" as const, hintKey: "diagnostics_hint_bun_ok" }],
      onclose: noop,
      onsaved: noop,
    });

    await expect
      .element(page.getByRole("button", { name: m.settings_tab_diagnose(), exact: false }))
      .toBeVisible();
    await expect.element(page.getByText(m.settings_diag_issue_one())).not.toBeInTheDocument();
  });
});

// Regression guard for the issue's "no false success" criterion (PR #703): the green
// "Fixed" toast must only fire when the RE-PROBED snapshot shows the targeted check ok.
// A command that exits 0 but leaves the check non-ok (e.g. installer succeeds but its
// binary isn't on the server PATH) must surface the persistent "unresolved" toast, not
// a fake success.
describe("Settings diagnose one-click fix toast", () => {
  const bunBroken = (): DiagnosticCheck => ({
    id: "bun",
    state: "error",
    hintKey: "diagnostics_hint_bun_missing",
    remediation: "curl -fsSL https://bun.sh/install | bash",
  });

  function mountDiagnose() {
    render(Settings, {
      initialTab: "diagnose",
      initialDiagnostics: [bunBroken()],
      onclose: noop,
      onsaved: noop,
    });
  }

  async function clickFixThenRun() {
    await page.getByRole("button", { name: m.diagnostics_fix(), exact: true }).click();
    await page.getByRole("button", { name: m.diagnostics_fix_confirm_run(), exact: true }).click();
  }

  beforeEach(() => {
    mockFix.mockReset();
    toasts.items = []; // singleton store — clear so each assertion sees only its own toast
  });

  it("shows the success toast when the re-probe clears the check", async () => {
    mockFix.mockResolvedValue({
      checks: [{ id: "bun", state: "ok", hintKey: "diagnostics_hint_bun_ok" }],
      generatedAt: 1,
      overall: "ok",
    });
    mountDiagnose();
    await clickFixThenRun();

    await vi.waitFor(() => expect(mockFix).toHaveBeenCalledWith("bun"));
    await vi.waitFor(() =>
      expect(toasts.items.some((t) => t.text === m.diagnostics_fix_success())).toBe(true),
    );
    expect(toasts.items.some((t) => t.text === m.diagnostics_fix_unresolved())).toBe(false);
  });

  it("shows the persistent unresolved toast (NOT success) when the check is still non-ok after exit 0", async () => {
    // Command resolved (2xx), but the re-probe still reports bun as error.
    mockFix.mockResolvedValue({
      checks: [bunBroken()],
      generatedAt: 1,
      overall: "error",
    });
    mountDiagnose();
    await clickFixThenRun();

    await vi.waitFor(() => expect(mockFix).toHaveBeenCalledWith("bun"));
    await vi.waitFor(() =>
      expect(toasts.items.some((t) => t.text === m.diagnostics_fix_unresolved())).toBe(true),
    );
    // The critical assertion: no green "Fixed" toast on an unresolved check.
    expect(toasts.items.some((t) => t.text === m.diagnostics_fix_success())).toBe(false);
    // And the unresolved toast is an assertive 12s failure — durationMs set.
    const t = toasts.items.find((x) => x.text === m.diagnostics_fix_unresolved())!;
    expect(t.durationMs).toBe(12000);
  });
});

describe("Settings Codex reasoning", () => {
  it("preserves saved ultra through reload and resets it on an explicit unsupported model change", async () => {
    mockGetSettings.mockResolvedValue(
      settings({ recapCli: "codex", recapModel: "gpt-6-astra", recapEffort: "ultra" }),
    );
    const view = await mountCodingAgents();
    await requiredCodingSectionButton(m.settings_role_models_title()).disclosure.click();
    const effort = page.getByRole("combobox", {
      name: m.settings_role_effort_label({ role: "Recap" }),
    });
    await expect.element(effort).toHaveValue("ultra");
    await effort.selectOptions("max");
    await vi.waitFor(() => expect(putRoleEffort).toHaveBeenCalledWith("recapEffort", "max"));
    await effort.selectOptions("ultra");
    await vi.waitFor(() => expect(putRoleEffort).toHaveBeenCalledWith("recapEffort", "ultra"));
    await view.unmount();
    await mountCodingAgents();
    await requiredCodingSectionButton(m.settings_role_models_title()).disclosure.click();
    await expect.element(effort).toHaveValue("ultra");
    await page
      .getByRole("combobox", { name: m.settings_role_model_label({ role: "Recap" }) })
      .selectOptions("gpt-5.5");
    await expect.element(effort).toHaveValue("default");
    expect(putRoleEffort).toHaveBeenLastCalledWith("recapEffort", "default");
  });
  it("inherits Sol's ultra options and preserves stored intent when the global model changes", async () => {
    vi.mocked(putRoleEffort).mockClear();
    mockGetSettings.mockResolvedValue(
      settings({
        defaultAgentProvider: "codex",
        defaultCodexModel: "gpt-5.6-sol",
        recapCli: "inherit",
        recapEffort: "ultra",
      }),
    );
    await mountCodingAgents();
    await requiredCodingSectionButton(m.settings_role_models_title()).disclosure.click();
    const effort = page.getByRole("combobox", {
      name: m.settings_role_effort_label({ role: "Recap" }),
    });
    await expect.element(effort).toHaveValue("ultra");
    await page.getByTestId("default-codex-model").selectOptions("gpt-5.5");
    await expect.element(effort).toHaveValue("ultra");
    expect(putRoleEffort).not.toHaveBeenCalled();
  });
});

it("saves ultra as the shared default effort", async () => {
  await mountCodingAgents();
  const effort = page.getByRole("combobox", { name: m.settings_default_effort_title() });
  await effort.selectOptions("ultra");
  await vi.waitFor(() => expect(putDefaultEffort).toHaveBeenCalledWith("ultra"));
  await expect.element(effort).toHaveValue("ultra");
});

describe("Settings workspace — warm window (#2837)", () => {
  const field = () => page.getByRole("spinbutton", { name: m.settings_warm_repo_days_title() });

  beforeEach(() => {
    mockPutWarmRepoDays.mockReset();
    mockPutWarmRepoDays.mockImplementation(async (days) => ({ warmRepoDays: days }));
  });

  it("shows the saved window and saves a change, clamped to 0–30", async () => {
    mockGetSettings.mockResolvedValue(settings({ warmRepoDays: 3 }));
    await page.viewport(1280, 900);
    render(Settings, { initialTab: "workspace", onclose: noop, onsaved: noop });

    await expect.element(field()).toHaveValue(3);
    await field().fill("7");
    (field().element() as HTMLInputElement).dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(mockPutWarmRepoDays).toHaveBeenLastCalledWith(7));

    await field().fill("99");
    (field().element() as HTMLInputElement).dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(mockPutWarmRepoDays).toHaveBeenLastCalledWith(30));
    await expect.element(field()).toHaveValue(30);
  });

  it("reverts to the saved window when saving fails", async () => {
    mockGetSettings.mockResolvedValue(settings({ warmRepoDays: 3 }));
    mockPutWarmRepoDays.mockRejectedValueOnce(new Error("boom"));
    await page.viewport(1280, 900);
    render(Settings, { initialTab: "workspace", onclose: noop, onsaved: noop });

    await expect.element(field()).toHaveValue(3);
    await field().fill("0");
    (field().element() as HTMLInputElement).dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(mockPutWarmRepoDays).toHaveBeenCalledWith(0));
    await expect.element(field()).toHaveValue(3);
  });

  it("hides the row for a server that doesn't send the setting", async () => {
    await page.viewport(1280, 900);
    render(Settings, { initialTab: "workspace", onclose: noop, onsaved: noop });
    await expect
      .element(page.getByRole("tabpanel", { name: m.settings_tab_workspace() }))
      .toBeInTheDocument();
    await expect.element(field()).not.toBeInTheDocument();
  });
});

describe("Settings device — issue number on session cards", () => {
  afterEach(() => {
    issueRef.set(true); // leave the shared singleton on its default for other suites
  });

  it("flips the per-device preference and reflects it in the switch state", async () => {
    await page.viewport(1280, 900);
    render(Settings, { initialTab: "device", onclose: noop, onsaved: noop });

    const sw = page.getByRole("switch", { name: m.settings_card_issue_ref_on() });
    await expect.element(sw).toHaveAttribute("aria-checked", "true");

    await sw.click();
    await vi.waitFor(() => expect(issueRef.shown).toBe(false));
    await expect
      .element(page.getByRole("switch", { name: m.settings_card_issue_ref_off() }))
      .toHaveAttribute("aria-checked", "false");
  });
});

async function mountDecisionModel() {
  await page.viewport(1280, 900);
  render(Settings, { initialTab: "decisionModel", onclose: noop, onsaved: noop });
  await expect
    .element(page.getByRole("tabpanel", { name: m.settings_tab_decision_model() }))
    .toBeInTheDocument();
}

async function mountSession() {
  await page.viewport(1280, 900);
  render(Settings, { initialTab: "session", onclose: noop, onsaved: noop });
  await expect
    .element(page.getByRole("tabpanel", { name: m.settings_tab_session() }))
    .toBeInTheDocument();
}

// #2331: most toggle rows pass `onrowclick`, which makes the whole row one hit target —
// a good affordance when the flip announces itself somewhere. This row opts out: a
// stray click on its title or description text used to change a setting that nothing in
// the app ever reports back. Each negative assertion is paired with a positive control, so
// it cannot pass merely because the row failed to render.
describe("rows whose flip is invisible are toggle-only", () => {
  async function mountWithHousekeepingSwitch() {
    mockGetSettings.mockResolvedValue(settings({ sessionHousekeepingEnabled: true }));
    await mountSession();
    const sw = page.getByRole("switch", { name: m.settings_housekeeping_title() });
    await expect.element(sw).toHaveAttribute("aria-checked", "true");
    return sw;
  }

  it("does not flip session housekeeping when the row's title is clicked", async () => {
    await mountWithHousekeepingSwitch();

    await page.getByText(m.settings_housekeeping_title(), { exact: true }).click();

    expect(mockPutHousekeeping).not.toHaveBeenCalled();
    await expect
      .element(page.getByRole("switch", { name: m.settings_housekeeping_title() }))
      .toHaveAttribute("aria-checked", "true");
  });

  it("does not flip session housekeeping when the row's description is clicked", async () => {
    await mountWithHousekeepingSwitch();

    // The hint interpolates the seeded retention window.
    await page
      .getByText(m.settings_housekeeping_hint({ days: 30, count: 250 }), { exact: true })
      .click();

    expect(mockPutHousekeeping).not.toHaveBeenCalled();
  });

  it("still flips session housekeeping from the switch itself", async () => {
    const sw = await mountWithHousekeepingSwitch();

    await sw.click();

    await vi.waitFor(() => expect(mockPutHousekeeping).toHaveBeenCalledWith(false));
    await expect
      .element(page.getByRole("switch", { name: m.settings_housekeeping_title() }))
      .toHaveAttribute("aria-checked", "false");
  });
});

// #2535: the Up Next readiness rerank only runs while the judge is armed, so its toggle is inert
// (and says why) until then, and flips through the settings PATCH once armed.
// Moved from Session to Decision model with the other judge rows (#3071).
describe("Up Next readiness toggle", () => {
  const readinessSwitch = () =>
    page.getByRole("switch", { name: m.settings_up_next_readiness_label() });

  it("is disabled with the needs-classifier hint while the judge is off", async () => {
    mockGetSettings.mockResolvedValue(settings({ judgeEnabled: false, judgeHasKey: true }));
    await mountDecisionModel();

    await expect.element(readinessSwitch()).toBeDisabled();
    await expect
      .element(page.getByText(m.settings_up_next_readiness_no_key_hint(), { exact: true }))
      .toBeInTheDocument();
    await page.getByText(m.settings_up_next_readiness_label(), { exact: true }).click();
    expect(mockPutUpNextReadiness).not.toHaveBeenCalled();
  });

  it("flips on through the settings PATCH once the judge is armed", async () => {
    mockGetSettings.mockResolvedValue(settings({ judgeEnabled: true, judgeHasKey: true }));
    await mountDecisionModel();

    await expect.element(readinessSwitch()).toHaveAttribute("aria-checked", "false");
    await readinessSwitch().click();

    await vi.waitFor(() => expect(mockPutUpNextReadiness).toHaveBeenCalledWith(true));
    await expect.element(readinessSwitch()).toHaveAttribute("aria-checked", "true");
  });

  it("stays put and toasts when saving fails", async () => {
    mockGetSettings.mockResolvedValue(settings({ judgeEnabled: true, judgeHasKey: true }));
    mockPutUpNextReadiness.mockRejectedValueOnce(new Error("boom"));
    toasts.items = [];
    await mountDecisionModel();

    await readinessSwitch().click();

    await vi.waitFor(() =>
      expect(toasts.items.some((t) => t.text === m.settings_up_next_readiness_save_failed())).toBe(
        true,
      ),
    );
    await expect.element(readinessSwitch()).toHaveAttribute("aria-checked", "false");
  });

  it("explains itself through the structured info tip", async () => {
    await mountDecisionModel();

    const tip = page.getByRole("button", { name: m.tooltip_up_next_readiness_title() });
    await tip.hover();

    const panel = page.getByRole("tooltip");
    await expect.element(panel).toBeVisible();
    const text = panel.element().textContent ?? "";
    expect(text).toContain(m.tooltip_up_next_readiness_cost_body());
    expect(text).toContain(m.tooltip_up_next_readiness_fallback_body());
  });

  // The tooltip is a DOM descendant of the clickable row and stays open on touch; a tap on its
  // text must not bubble into the row's toggle and silently flip the billed rerank.
  it("tapping the open info tip does not toggle the setting", async () => {
    mockGetSettings.mockResolvedValue(settings({ judgeEnabled: true, judgeHasKey: true }));
    await mountDecisionModel();

    await page.getByRole("button", { name: m.tooltip_up_next_readiness_title() }).hover();
    const panel = page.getByRole("tooltip");
    await expect.element(panel).toBeVisible();
    (panel.element() as HTMLElement).click();

    expect(mockPutUpNextReadiness).not.toHaveBeenCalled();
    await expect.element(readinessSwitch()).toHaveAttribute("aria-checked", "false");
  });
});

for (const width of [390, 1280])
  it(`clears the one-time access token when leaving its settings section at ${width}px`, async () => {
    await page.viewport(width, 900);
    vi.mocked(createAccessToken).mockResolvedValue({
      token: "shp_one_time",
      entry: {
        id: "t1",
        name: "remote",
        hint: "test",
        createdAt: 1,
        lastUsedAt: null,
        expiresAt: null,
        scope: "full",
        repoPaths: null,
      },
    });
    render(Settings, {
      initialTab: "access",
      initialMobileView: "detail",
      onclose: noop,
      onsaved: noop,
    });
    await page.getByPlaceholder(m.settings_access_name_placeholder()).fill("remote");
    await page.getByLabelText(m.settings_access_repos_all()).click();
    await page.getByRole("button", { name: m.settings_access_create_button() }).click();
    await expect.element(page.getByText("shp_one_time", { exact: true })).toBeVisible();
    if (width === 390) {
      await page.getByRole("button", { name: m.settings_back_aria() }).click();
      await page.getByRole("button", { name: m.settings_tab_access(), exact: false }).click();
    } else {
      await page.getByRole("tab", { name: m.settings_tab_workspace() }).click();
      await page.getByRole("tab", { name: m.settings_tab_access() }).click();
    }
    await expect.element(page.getByText("shp_one_time", { exact: true })).not.toBeInTheDocument();
  });
