import { expect, it } from "vitest";
import type { PluginInfo } from "#lib/types.js";
import { pluginNav } from "./plugin-nav.js";

it("search matches the label of the header's button", () => {
  const plugin: PluginInfo = {
    id: "p",
    name: "Watcher",
    version: "1.0.0",
    health: "ok",
    lastError: null,
    status: null,
    ui: {
      schemaVersion: 1,
      slot: "settings-panel",
      header: { action: { label: "Check now", route: { method: "POST", path: "check" } } },
      root: { type: "text", props: { value: "x" } },
    },
    gearItem: null,
  };
  expect(pluginNav([plugin], "check now")[0]!.matchCount).toBe(1);
  expect(pluginNav([plugin], "nothing")[0]!.matchCount).toBe(0);
});
