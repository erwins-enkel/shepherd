import { describe, it, expect, vi, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import "../../app.css";
import type { AgentReport } from "#lib/types.js";

const dismissAgentReports = vi.fn().mockResolvedValue({ dismissed: true });
vi.mock("#lib/api.js", async (orig) => ({
  ...(await orig<typeof import("#lib/api.js")>()),
  dismissAgentReports: (...a: unknown[]) => dismissAgentReports(...a),
}));

const { agentReports } = await import("#lib/reviews.svelte.js");
const { default: AgentReportBadge } = await import("./AgentReportBadge.svelte");

const REPORT: AgentReport = {
  id: "r1",
  category: "credential",
  message: "<b>gh auth</b> fails with 401",
  detail: "gh api user → HTTP 401",
  ts: Date.now(),
};

afterEach(() => {
  document.body.innerHTML = "";
  agentReports.bootstrap({});
  dismissAgentReports.mockReset().mockResolvedValue({ dismissed: true });
});

describe("AgentReportBadge", () => {
  it("renders nothing without reports", () => {
    render(AgentReportBadge, { sessionId: "s1" });
    expect(document.querySelector(".arb-chip")).toBeNull();
  });

  it("non-interactive row chip explains the reports without a button", async () => {
    agentReports.apply("s1", [REPORT]);
    render(AgentReportBadge, { sessionId: "s1", interactive: false });
    await expect
      .poll(() => document.querySelector("span.arb-chip")?.textContent?.trim())
      .toBe("REPORT 1");
    expect(document.querySelector("button.arb-chip")).toBeNull();
  });

  it("opens the reports as plain text and Dismiss calls the API and clears the chip", async () => {
    agentReports.apply("s1", [REPORT]);
    render(AgentReportBadge, { sessionId: "s1" });
    const chip = page.getByRole("button", { name: /1 agent problem reports/ });
    (chip.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect
      .poll(() => document.querySelector(".arb-msg")?.textContent)
      .toBe("<b>gh auth</b> fails with 401");
    expect(document.querySelector(".arb-msg b")).toBeNull();
    expect(document.querySelector(".arb-cat")?.textContent).toBe("Credential");
    const dismiss = page.getByRole("button", { name: "Dismiss reports" });
    await expect.element(dismiss).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(dismissAgentReports).toHaveBeenCalledWith("s1");
    await expect.poll(() => document.querySelector(".arb-chip")).toBeNull();
  });
});
