import { describe, expect, it } from "vitest";
import type { RepoAgentConfig } from "#lib/types.js";
import {
  fileNotes,
  fileSections,
  loadAddReview,
  showTrustedWarning,
  unparseableText,
} from "./repo-agent-config-view";
import { m } from "#lib/paraglide/messages.js";

const file = {
  path: ".claude/settings.json" as const,
  status: "unparseable" as const,
  reason: "invalid_json" as const,
};

describe("showTrustedWarning", () => {
  it("warns only on trusted with findings", () => {
    expect(showTrustedWarning({ tier: "trusted", files: [file] })).toBe(true);
    expect(showTrustedWarning({ tier: "trusted", files: [] })).toBe(false);
    expect(showTrustedWarning({ tier: "standard", files: [file] })).toBe(false);
  });
});

describe("loadAddReview", () => {
  it("returns null when the repo defines nothing", async () => {
    expect(await loadAddReview("/r", async () => ({ tier: "trusted", files: [] }))).toBeNull();
  });

  it("returns the findings", async () => {
    const config: RepoAgentConfig = { tier: "standard", files: [file] };
    expect(await loadAddReview("/r", async () => config)).toEqual({ kind: "config", config });
  });

  it("turns a failed scan into an error review instead of rejecting", async () => {
    expect(
      await loadAddReview("/r", async () => {
        throw new Error("boom");
      }),
    ).toEqual({ kind: "error" });
  });
});

describe("unparseableText", () => {
  it("names every reason", () => {
    for (const r of [
      "too_large",
      "invalid_json",
      "not_object",
      "not_regular",
      "unreadable",
    ] as const)
      expect(unparseableText(r)).toBeTruthy();
  });
});

describe("fileSections / fileNotes", () => {
  const parsed = {
    path: ".claude/settings.json" as const,
    status: "ok" as const,
    hooks: [{ event: "Stop", matcher: null, type: "command", detail: "./x.sh" }],
    allow: [],
    sandbox: [],
    mcpServers: [],
    mcpSettings: { enableAll: true, enabled: [], disabled: ["db"] },
    malformed: ["permissions"],
    truncated: true,
  };

  it("keeps only non-empty sections, in order", () => {
    const secs = fileSections(parsed);
    expect(secs.map((s) => s.label)).toEqual([
      m.repoagentcfg_hooks(),
      m.repoagentcfg_mcp_settings(),
    ]);
    expect(secs[0]?.rows).toEqual([
      { meta: `Stop · ${m.repoagentcfg_any_tool()} · command`, code: "./x.sh" },
    ]);
    expect(secs[1]?.rows).toEqual([
      { text: m.repoagentcfg_mcp_enable_all() },
      { text: m.repoagentcfg_mcp_disabled({ names: "db" }) },
    ]);
  });

  it("notes malformed keys, truncation and unparseable reasons", () => {
    expect(fileNotes(parsed)).toEqual([
      m.repoagentcfg_malformed({ keys: "permissions" }),
      m.repoagentcfg_truncated(),
    ]);
    expect(fileNotes(file)).toEqual([m.repoagentcfg_reason_invalid_json()]);
  });
});
