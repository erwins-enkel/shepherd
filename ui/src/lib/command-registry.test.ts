import { describe, it, expect, vi } from "vitest";
import de from "../../messages/de.json";
import { buildCommands, COMMAND_IDS, type CommandCtx } from "./command-registry";

function ctx(overrides: Partial<CommandCtx> = {}): CommandCtx {
  return {
    onNewTask: vi.fn(),
    onBroadcast: vi.fn(),
    onSettings: vi.fn(),
    onUsage: vi.fn(),
    onHerdFlow: vi.fn(),
    onSchedules: vi.fn(),
    onRetry: vi.fn(),
    onNextNeedsYou: vi.fn(),
    onDiagnoseEpic: vi.fn(),
    onOperatorAssistant: vi.fn(),
    onDecommission: vi.fn(),
    decommissionDesig: "TASK-07",
    onToggleShelve: vi.fn(),
    selectedShelved: false,
    hasSessions: true,
    retryReady: true,
    otherNeedsYouCount: 1,
    ...overrides,
  };
}

const ids = (c: CommandCtx) => buildCommands(c).map((x) => x.id);

describe("buildCommands — availability", () => {
  it("offers every verb when all gates are open", () => {
    expect(ids(ctx())).toEqual([
      "new-task",
      "broadcast",
      "settings",
      "usage",
      "herd-flow",
      "schedules",
      "retry",
      "diagnose-epic",
      "operator-assistant",
      "next-needs-you",
      "shelve",
      "decommission",
    ]);
  });

  it("hides Decommission and Shelve when no visible session is selected", () => {
    expect(ids(ctx({ decommissionDesig: null }))).not.toContain("decommission");
    expect(ids(ctx({ decommissionDesig: null }))).not.toContain("shelve");
  });

  it("offers Unshelve for a shelved session, labelled with its designation", () => {
    const onToggleShelve = vi.fn();
    const cmds = buildCommands(ctx({ selectedShelved: true, onToggleShelve }));
    expect(cmds.map((c) => c.id)).not.toContain("shelve");
    const cmd = cmds.find((c) => c.id === "unshelve")!;
    expect(cmd.label()).toContain("TASK-07");
    expect(cmd.confirmLabel).toBeUndefined();
    cmd.run();
    expect(onToggleShelve).toHaveBeenCalledOnce();
  });

  it("hides Broadcast and Herd flow when there are no sessions", () => {
    expect(ids(ctx({ hasSessions: false }))).not.toContain("broadcast");
    expect(ids(ctx({ hasSessions: false }))).not.toContain("herd-flow");
  });

  it("hides Retry unless retryReady (mirrors SteerBar's chip gate)", () => {
    expect(ids(ctx({ retryReady: false }))).not.toContain("retry");
  });

  it("hides Jump-to-next-needs-you when none are waiting", () => {
    expect(ids(ctx({ otherNeedsYouCount: 0 }))).not.toContain("next-needs-you");
  });

  it("always offers New task, Settings, Usage, Schedules, Diagnose epic and the Operator Assistant", () => {
    const bare = ids(
      ctx({
        hasSessions: false,
        retryReady: false,
        otherNeedsYouCount: 0,
        decommissionDesig: null,
      }),
    );
    expect(bare).toEqual([
      "new-task",
      "settings",
      "usage",
      "schedules",
      "diagnose-epic",
      "operator-assistant",
    ]);
  });
});

describe("buildCommands — Operator Assistant shortcut", () => {
  it("labels the toggle chord per platform; other verbs carry none", () => {
    const cmds = buildCommands(ctx());
    const assistant = cmds.find((c) => c.id === "operator-assistant")!;
    expect(assistant.shortcut?.(true)).toBe("⌘J");
    expect(assistant.shortcut?.(false)).toBe("Ctrl+J");
    expect(cmds.find((c) => c.id === "settings")!.shortcut).toBeUndefined();
  });
});

describe("buildCommands — Schedules", () => {
  it("is findable as scheduled prompts in EN and as zeitplan in DE", () => {
    const cmd = buildCommands(ctx()).find((c) => c.id === "schedules")!;
    expect(cmd.keywords?.()).toContain("scheduled");
    // fuzzyScore folds no umlauts: "zeitplan" never matches the label "Zeitpläne".
    expect(de.commandbar_cmd_schedules_kw).toContain("zeitplan");
  });
});

describe("buildCommands — Decommission", () => {
  const decom = (c: CommandCtx) => buildCommands(c).find((x) => x.id === "decommission")!;

  it("names the target session in both the label and the spoken confirm sentence", () => {
    const cmd = decom(ctx({ decommissionDesig: "TASK-07" }));
    expect(cmd.label()).toContain("TASK-07");
    expect(cmd.confirmAria?.()).toContain("TASK-07");
  });

  it("is the only two-step (destructive) verb — it alone carries confirmLabel", () => {
    const twoStep = buildCommands(ctx())
      .filter((c) => c.confirmLabel)
      .map((c) => c.id);
    expect(twoStep).toEqual(["decommission"]);
    expect(decom(ctx()).confirmLabel!().length).toBeGreaterThan(0);
  });

  it("run() decommissions via the context callback", () => {
    const c = ctx();
    decom(c).run();
    expect(c.onDecommission).toHaveBeenCalledOnce();
  });
});

describe("buildCommands — run() wiring", () => {
  it("each command's run() invokes the matching context callback", () => {
    const c = ctx();
    const byId = Object.fromEntries(buildCommands(c).map((x) => [x.id, x]));
    byId["new-task"].run();
    byId["broadcast"].run();
    byId["settings"].run();
    byId["usage"].run();
    byId["herd-flow"].run();
    byId["schedules"].run();
    byId["retry"].run();
    byId["diagnose-epic"].run();
    byId["operator-assistant"].run();
    byId["next-needs-you"].run();
    expect(c.onNewTask).toHaveBeenCalledOnce();
    expect(c.onBroadcast).toHaveBeenCalledOnce();
    expect(c.onSettings).toHaveBeenCalledOnce();
    expect(c.onUsage).toHaveBeenCalledOnce();
    expect(c.onHerdFlow).toHaveBeenCalledOnce();
    expect(c.onSchedules).toHaveBeenCalledOnce();
    expect(c.onRetry).toHaveBeenCalledOnce();
    expect(c.onDiagnoseEpic).toHaveBeenCalledOnce();
    expect(c.onOperatorAssistant).toHaveBeenCalledOnce();
    expect(c.onNextNeedsYou).toHaveBeenCalledOnce();
  });

  it("exposes a non-empty localized label per command", () => {
    for (const cmd of buildCommands(ctx())) {
      expect(cmd.label().length).toBeGreaterThan(0);
    }
  });
});

describe("COMMAND_IDS", () => {
  it("lists every id buildCommands can emit, shelved or not", () => {
    const emitted = new Set([
      ...ids(ctx({ selectedShelved: false })),
      ...ids(ctx({ selectedShelved: true })),
    ]);
    expect([...emitted].sort()).toEqual([...COMMAND_IDS].sort());
  });
});
