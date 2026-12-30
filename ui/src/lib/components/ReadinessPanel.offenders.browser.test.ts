import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../app.css";
import ReadinessPanel from "./ReadinessPanel.svelte";
import { m } from "#lib/paraglide/messages.js";
import type { ReadinessReport } from "#lib/types.js";

const report: ReadinessReport = {
  source: { kind: "checkout", reason: "no_remote" },
  applicable: true,
  ecosystem: "js-ts",
  score: 0,
  checks: [
    {
      id: "pr_supersede",
      present: false,
      weight: 3,
      evidence: [],
      offenders: [".github/workflows/a.yml", ".github/workflows/b.yml"],
    },
  ],
  hasAgentInstructions: true,
  hasIssueTemplates: true,
  claudeMd: "",
  prescription: "",
  issueTemplate: "",
};
const pending = vi.hoisted(() => () => new Promise<never>(() => {}));
vi.mock("#lib/api.js", async (orig) => ({
  ...((await orig()) as object),
  getReadiness: () => Promise.resolve(report),
  getForgeReadiness: pending,
  getFrameworkDrift: pending,
  getRepoAgentConfig: pending,
  getRepoBootstrap: pending,
}));

it("a missing check names the files that break it", async () => {
  render(ReadinessPanel, { repoPath: "/r", onadopt: vi.fn() });
  await expect.element(page.getByText(m.readiness_g_pr_supersede_title())).toBeVisible();
  await expect
    .element(page.getByText(".github/workflows/a.yml · .github/workflows/b.yml"))
    .toBeVisible();
});
