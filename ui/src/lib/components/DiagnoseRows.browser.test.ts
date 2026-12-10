import { describe, it, expect, vi, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../app.css";
import DiagnoseRows from "./DiagnoseRows.svelte";
import { m } from "#lib/paraglide/messages.js";
import type { DiagnosticCheck } from "#lib/types.js";
import { getLocale, setLocale } from "#lib/paraglide/runtime.js";
import { THEMES, expectQuietLegible, tokenColor } from "#lib/test-support/contrast.js";

const check = (over: Partial<DiagnosticCheck> = {}): DiagnosticCheck => ({
  id: "git",
  state: "error",
  hintKey: "diagnostics_hint_gh_missing",
  ...over,
});

describe("compose cleanup diagnostics", () => {
  for (const language of ["en", "de"] as const) {
    it.each([0, 3])(`shows the orphan count, including zero, in ${language}`, (count) => {
      const locale = getLocale();
      setLocale(language, { reload: false });
      try {
        render(DiagnoseRows, {
          props: {
            onfix: vi.fn(),
            checks: [
              check({
                id: "docker_compose",
                state: count ? "warning" : "ok",
                hintKey: "diagnostics_hint_docker_compose_count",
                hintParams: { count: String(count) },
              }),
            ],
          },
        });
        expect(document.querySelector(".hint")?.textContent).toContain(
          language === "de"
            ? `Verwaiste Compose-Projekte: ${count}.`
            : `Orphaned Compose projects: ${count}.`,
        );
        expect(document.querySelector("button.fix")).toBeNull();
      } finally {
        setLocale(locale, { reload: false });
      }
    });
  }

  it("shows guidance when Docker cannot be checked", () => {
    render(DiagnoseRows, {
      props: {
        checks: [
          check({
            id: "docker_compose",
            state: "optional",
            hintKey: "diagnostics_hint_docker_compose_unavailable",
          }),
        ],
      },
    });
    expect(document.querySelector(".hint")?.textContent?.trim().length).toBeGreaterThan(0);
  });
});

describe("DiagnoseRows fix button gating", () => {
  it("opens the shared recovery view without running a shell fix for a mismatched server", async () => {
    const onherdrupdate = vi.fn();
    const onfix = vi.fn();
    render(DiagnoseRows, {
      props: {
        onherdrupdate,
        onfix,
        checks: [check({ id: "herdr", hintKey: "diagnostics_hint_herdr_restart" })],
      },
    });
    await page.getByRole("button", { name: m.diagnostics_herdr_repair() }).click();
    expect(onherdrupdate).toHaveBeenCalledOnce();
    expect(onfix).not.toHaveBeenCalled();
    expect(document.querySelector("code.cmd")).toBeNull();
  });

  it("shows Fix only on a non-ok check WITH remediation", async () => {
    render(DiagnoseRows, {
      props: {
        onfix: vi.fn(),
        checks: [
          check({ id: "git", state: "error", remediation: "sudo apt-get install -y git" }),
          // non-ok but guidance-only (no remediation) → no button
          check({ id: "tailscale", state: "warning", remediation: undefined }),
          // ok rows never get a button
          check({ id: "bun", state: "ok", remediation: "ignored" }),
        ],
      },
    });

    const buttons = document.querySelectorAll<HTMLButtonElement>("button.fix");
    expect(buttons.length).toBe(1);
    expect(buttons[0].textContent?.trim()).toBe(m.diagnostics_fix());
  });

  it("renders NO Fix button when onfix is not provided", () => {
    render(DiagnoseRows, {
      props: {
        checks: [check({ state: "error", remediation: "sudo apt-get install -y git" })],
      },
    });
    expect(document.querySelector("button.fix")).toBeNull();
  });

  it("clicking Fix opens the confirm modal with the exact command", async () => {
    render(DiagnoseRows, {
      props: {
        onfix: vi.fn(),
        checks: [check({ state: "error", remediation: "sudo apt-get install -y git" })],
      },
    });

    await page.getByRole("button", { name: m.diagnostics_fix() }).click();

    const dlg = document.querySelector('[role="dialog"][aria-modal="true"]');
    expect(dlg).not.toBeNull();
    expect(dlg?.querySelector("code.cmd")?.textContent).toBe("sudo apt-get install -y git");
  });

  it("confirming Run calls onfix with the check id and shows busy", async () => {
    // onfix never resolves → row stays busy so we can assert the busy label
    let resolve!: () => void;
    const onfix = vi.fn(() => new Promise<void>((r) => (resolve = r)));
    render(DiagnoseRows, {
      props: {
        onfix,
        checks: [check({ id: "git", state: "error", remediation: "sudo apt-get install -y git" })],
      },
    });

    await page.getByRole("button", { name: m.diagnostics_fix() }).click();
    await page.getByRole("button", { name: m.diagnostics_fix_confirm_run() }).click();

    expect(onfix).toHaveBeenCalledTimes(1);
    expect(onfix).toHaveBeenCalledWith("git");
    // modal closed, row now busy
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await expect
      .element(page.getByRole("button", { name: m.diagnostics_fix_running() }))
      .toBeInTheDocument();
    resolve();
  });

  it("leaves busy state (and shows no success) when onfix rejects", async () => {
    const onfix = vi.fn(() => Promise.reject(new Error("fix failed")));
    render(DiagnoseRows, {
      props: {
        onfix,
        checks: [check({ id: "git", state: "error", remediation: "sudo apt-get install -y git" })],
      },
    });

    await page.getByRole("button", { name: m.diagnostics_fix() }).click();
    await page.getByRole("button", { name: m.diagnostics_fix_confirm_run() }).click();

    // settles back to the idle Fix label (not stuck on Running), no success state
    await expect
      .element(page.getByRole("button", { name: m.diagnostics_fix() }))
      .toBeInTheDocument();
  });

  it("renders a doc-link on a non-ok guidance-only row with a known hintKey", () => {
    render(DiagnoseRows, {
      props: {
        onfix: vi.fn(),
        checks: [
          // non-ok, NO remediation, known hintKey → doc-link, no Fix button
          check({ id: "gh", state: "error", hintKey: "diagnostics_hint_gh_missing" }),
        ],
      },
    });

    const link = document.querySelector<HTMLAnchorElement>("a.doc-link");
    expect(link).not.toBeNull();
    expect(link?.getAttribute("href")).toBe("https://github.com/cli/cli#installation");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.textContent).toContain(m.diagnostics_doc_link());
    // mutually exclusive with the Fix button
    expect(document.querySelector("button.fix")).toBeNull();
  });

  it("renders the Fix button and NO doc-link on a fixable check (mutual exclusivity)", () => {
    render(DiagnoseRows, {
      props: {
        onfix: vi.fn(),
        checks: [
          check({
            id: "gh",
            state: "error",
            hintKey: "diagnostics_hint_gh_missing",
            remediation: "gh auth login",
          }),
        ],
      },
    });

    expect(document.querySelector("button.fix")).not.toBeNull();
    expect(document.querySelector("a.doc-link")).toBeNull();
  });

  it("renders neither Fix button nor doc-link on an ok check", () => {
    render(DiagnoseRows, {
      props: {
        onfix: vi.fn(),
        checks: [check({ id: "gh", state: "ok", hintKey: "diagnostics_hint_gh_missing" })],
      },
    });

    expect(document.querySelector("button.fix")).toBeNull();
    expect(document.querySelector("a.doc-link")).toBeNull();
  });

  it("treats optional rows as clear while still showing their guidance", () => {
    render(DiagnoseRows, {
      props: {
        checks: [
          check({ id: "claude", state: "ok", hintKey: "diagnostics_hint_claude_ok" }),
          check({
            id: "codex",
            state: "optional",
            hintKey: "diagnostics_hint_codex_optional",
          }),
        ],
      },
    });

    expect(document.body.textContent).toContain(m.diagnostics_state_optional());
    expect(document.body.textContent).toContain(m.diagnostics_hint_codex_optional());
    expect(document.body.textContent).toContain(m.diagnostics_all_ok());
  });

  it("Esc cancels the confirm modal without calling onfix", async () => {
    const onfix = vi.fn();
    render(DiagnoseRows, {
      props: {
        onfix,
        checks: [check({ state: "error", remediation: "sudo apt-get install -y git" })],
      },
    });

    await page.getByRole("button", { name: m.diagnostics_fix() }).click();
    const dlg = document.querySelector('[role="dialog"]');
    expect(dlg).not.toBeNull();

    dlg!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await expect.element(page.getByRole("button", { name: m.diagnostics_fix() })).toBeVisible();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(onfix).not.toHaveBeenCalled();
  });
});

describe("DiagnoseRows code-fix (fixActionKey) branch", () => {
  const trustCheck = () =>
    check({
      id: "claude_trust",
      state: "warning",
      hintKey: "diagnostics_hint_claude_trust_untrusted",
      fixActionKey: "diagnostics_fix_action_claude_trust",
    });

  it("shows a Fix button for a check with fixActionKey (no remediation)", () => {
    render(DiagnoseRows, { props: { onfix: vi.fn(), checks: [trustCheck()] } });
    expect(document.querySelector("button.fix")).not.toBeNull();
    expect(document.querySelector("a.doc-link")).toBeNull();
  });

  it("confirm modal uses code-fix chrome and renders the sentence as prose (no command block)", async () => {
    render(DiagnoseRows, { props: { onfix: vi.fn(), checks: [trustCheck()] } });

    await page.getByRole("button", { name: m.diagnostics_fix() }).click();

    const dlg = document.querySelector('[role="dialog"][aria-modal="true"]');
    expect(dlg).not.toBeNull();
    // code-fix title + matching aria-label
    expect(dlg?.getAttribute("aria-label")).toBe(m.diagnostics_fix_confirm_title_code());
    expect(dlg?.textContent).toContain(m.diagnostics_fix_confirm_title_code());
    // the fixActionKey sentence renders as prose — NOT inside the command-styled <code>
    expect(dlg?.textContent).toContain(m.diagnostics_fix_action_claude_trust());
    expect(dlg?.querySelector("code.cmd")).toBeNull();
    expect(dlg?.textContent).not.toContain(m.diagnostics_fix_confirm_body());
    // code-fix run label, not the shell "Run"
    expect(dlg?.textContent).toContain(m.diagnostics_fix_confirm_run_code());
  });

  it("confirming the code fix calls onfix with the check id", async () => {
    const onfix = vi.fn(() => Promise.resolve());
    render(DiagnoseRows, { props: { onfix, checks: [trustCheck()] } });

    await page.getByRole("button", { name: m.diagnostics_fix() }).click();
    await page.getByRole("button", { name: m.diagnostics_fix_confirm_run_code() }).click();

    expect(onfix).toHaveBeenCalledTimes(1);
    expect(onfix).toHaveBeenCalledWith("claude_trust");
  });

  // host_capacity (#1839): a code fix WITH fixActionParams — the modal must interpolate the concrete
  // host-derived values + units, not render raw {placeholders}. (The claude_trust tests above, still
  // green, prove the widened message cast didn't regress the param-less code-fix path.)
  it("host_capacity code fix: confirm modal interpolates the concrete values + units", async () => {
    const params = { units: "shepherd.service herdr.service", memoryHigh: "27G", cpuQuota: "700%" };
    render(DiagnoseRows, {
      props: {
        onfix: vi.fn(),
        checks: [
          check({
            id: "host_capacity",
            state: "warning",
            hintKey: "diagnostics_hint_host_capacity_unbounded",
            fixActionKey: "diagnostics_fix_action_host_capacity",
            fixActionParams: params,
          }),
        ],
      },
    });

    await page.getByRole("button", { name: m.diagnostics_fix() }).click();

    const dlg = document.querySelector('[role="dialog"][aria-modal="true"]');
    expect(dlg).not.toBeNull();
    // the fully-interpolated sentence (proves params are threaded through the widened cast)
    expect(dlg?.textContent).toContain(m.diagnostics_fix_action_host_capacity(params));
    expect(dlg?.textContent).toContain("27G");
    expect(dlg?.textContent).toContain("700%");
    expect(dlg?.textContent).toContain("shepherd.service herdr.service");
    // still code-fix chrome — prose, not a shell command block
    expect(dlg?.querySelector("code.cmd")).toBeNull();
    // host_capacity chrome — NOT the folder-trust title/button (the reported bug)
    expect(dlg?.getAttribute("aria-label")).toBe(m.diagnostics_fix_confirm_title_host_capacity());
    expect(dlg?.textContent).toContain(m.diagnostics_fix_confirm_title_host_capacity());
    expect(dlg?.textContent).toContain(m.diagnostics_fix_confirm_run_host_capacity());
    expect(dlg?.textContent).not.toContain(m.diagnostics_fix_confirm_title_code());
    expect(dlg?.textContent).not.toContain(m.diagnostics_fix_confirm_run_code());
  });

  // tmp_inodes (#1862): a new code fix must register in `codeFixChrome`, and the row must have a
  // label. Unregistered, BOTH fail silently in CI — `check:i18n` enforces key parity, not key
  // existence — and the operator sees a row called `tmp_inodes` whose fix offers to trust a folder.
  it("tmp_inodes code fix: row renders its label and the modal shows tmp_inodes chrome", async () => {
    render(DiagnoseRows, {
      props: {
        onfix: vi.fn(),
        checks: [
          check({
            id: "tmp_inodes",
            state: "error",
            hintKey: "diagnostics_hint_tmp_inodes_critical",
            fixActionKey: "diagnostics_fix_action_tmp_inodes",
          }),
        ],
      },
    });

    // Registered label, not the raw check id.
    await expect
      .element(page.getByText(m.diagnostics_label_tmp_inodes(), { exact: true }))
      .toBeVisible();
    expect(document.body.textContent).not.toContain("tmp_inodes");

    await page.getByRole("button", { name: m.diagnostics_fix() }).click();

    const dlg = document.querySelector('[role="dialog"][aria-modal="true"]');
    expect(dlg).not.toBeNull();
    expect(dlg?.textContent).toContain(m.diagnostics_fix_action_tmp_inodes());
    // code-fix chrome — prose, not a shell command block
    expect(dlg?.querySelector("code.cmd")).toBeNull();
    // tmp_inodes chrome — explicitly NOT the folder-trust fallback the generic *_code keys carry.
    expect(dlg?.getAttribute("aria-label")).toBe(m.diagnostics_fix_confirm_title_tmp_inodes());
    expect(dlg?.textContent).toContain(m.diagnostics_fix_confirm_title_tmp_inodes());
    expect(dlg?.textContent).toContain(m.diagnostics_fix_confirm_run_tmp_inodes());
    expect(dlg?.textContent).not.toContain(m.diagnostics_fix_confirm_title_code());
    expect(dlg?.textContent).not.toContain(m.diagnostics_fix_confirm_run_code());
  });
});

describe("DiagnoseRows host_capacity guidance", () => {
  const hostCheck = (state: DiagnosticCheck["state"], hintKey: string) =>
    check({ id: "host_capacity", state, hintKey });

  it("renders the unbounded hint with the host-capacity glossary term (not a raw marker)", () => {
    render(DiagnoseRows, {
      props: {
        checks: [hostCheck("warning", "diagnostics_hint_host_capacity_unbounded")],
      },
    });

    // The [[host-capacity|host capacity]] marker resolves to a live glossary term…
    const term = document.querySelector<HTMLButtonElement>("button.gloss-term");
    expect(term).not.toBeNull();
    expect(term?.textContent?.trim()).toBe("host capacity");
    // …and the raw marker syntax never leaks into the rendered hint.
    const hint = document.querySelector<HTMLParagraphElement>("p.hint");
    expect(hint?.textContent).toContain("no memory or CPU ceiling");
    expect(hint?.textContent).not.toContain("[[host-capacity");
  });

  it("points both non-ok host_capacity states at the operating-guide anchor", () => {
    const anchor = "https://docs.shepherd.run/operating/#host-tuning--resource-guardrails";
    render(DiagnoseRows, {
      props: {
        onfix: vi.fn(),
        checks: [
          check({
            id: "host_capacity",
            state: "warning",
            hintKey: "diagnostics_hint_host_capacity_unbounded",
          }),
          check({
            id: "host_capacity_pressure",
            state: "error",
            hintKey: "diagnostics_hint_host_capacity_pressure",
          }),
        ],
      },
    });

    const links = document.querySelectorAll<HTMLAnchorElement>("a.doc-link");
    expect(links.length).toBe(2);
    for (const link of links) expect(link.getAttribute("href")).toBe(anchor);
    // guidance-only: no auto-fix button on either row
    expect(document.querySelector("button.fix")).toBeNull();
  });
});

describe("herdr downgrade button (#1898)", () => {
  it("offers the downgrade on the stranded-herdr row and fires the callback", async () => {
    const onherdrupdate = vi.fn();
    render(DiagnoseRows, {
      props: {
        onherdrupdate,
        checks: [
          check({ id: "herdr", state: "error", hintKey: "diagnostics_hint_herdr_unsupported" }),
        ],
      },
    });
    const btn = document.querySelector<HTMLButtonElement>("button.fix");
    expect(btn).not.toBeNull();
    expect(btn!.textContent?.trim()).toBe(m.diagnostics_herdr_downgrade());
    btn!.click();
    expect(onherdrupdate).toHaveBeenCalledOnce();
  });

  it("renders NO downgrade button without the callback, and none on other herdr states", () => {
    render(DiagnoseRows, {
      props: {
        checks: [
          check({ id: "herdr", state: "error", hintKey: "diagnostics_hint_herdr_unsupported" }),
        ],
      },
    });
    expect(document.querySelector("button.fix")).toBeNull();

    document.body.innerHTML = "";
    render(DiagnoseRows, {
      props: {
        onherdrupdate: vi.fn(),
        checks: [check({ id: "herdr", state: "ok", hintKey: "diagnostics_hint_herdr_ok" })],
      },
    });
    expect(document.querySelector("button.fix")).toBeNull();
  });
});

describe("claude_install row (#2052)", () => {
  it("interpolates hintParams into the row's own hint", () => {
    render(DiagnoseRows, {
      props: {
        onfix: vi.fn(),
        checks: [
          check({
            id: "claude_install",
            state: "warning",
            hintKey: "diagnostics_hint_claude_install_diverged",
            hintParams: { running: "2.1.226", managed: "2.1.222" },
          }),
        ],
      },
    });

    const hint = document.querySelector(".hint")?.textContent ?? "";
    expect(hint).toContain("2.1.226");
    expect(hint).toContain("2.1.222");
    expect(hint).not.toContain("{running}");
  });

  it("still renders a param-less hint, which ignores the extra argument", () => {
    render(DiagnoseRows, {
      props: {
        onfix: vi.fn(),
        checks: [check({ id: "gh", state: "error", hintKey: "diagnostics_hint_gh_missing" })],
      },
    });
    expect(document.querySelector(".hint")?.textContent).toContain(m.diagnostics_hint_gh_missing());
  });

  it("is guidance-only: a doc-link, never a Fix button", () => {
    render(DiagnoseRows, {
      props: {
        onfix: vi.fn(),
        checks: [
          check({
            id: "claude_install",
            state: "warning",
            hintKey: "diagnostics_hint_claude_install_native_residue",
            hintParams: { size: "938 MB", count: "3" },
          }),
        ],
      },
    });
    expect(document.querySelector("button.fix")).toBeNull();
    expect(document.querySelector<HTMLAnchorElement>("a.doc-link")?.getAttribute("href")).toBe(
      "https://docs.shepherd.run/operating/#the-claude-code-install-row",
    );
  });
});

describe("Ask the assistant (#1446)", () => {
  it("is offered on warning and error rows only, and hands over the label and state word", async () => {
    const onask = vi.fn();
    render(DiagnoseRows, {
      props: {
        onask,
        checks: [
          check({ id: "git", state: "error" }),
          check({
            id: "tailscale",
            state: "warning",
            hintKey: "diagnostics_hint_tailscale_missing",
          }),
          check({ id: "herdr", state: "ok" }),
          check({ id: "bun", state: "optional" }),
        ],
      },
    });

    const asks = page.getByRole("button", { name: m.operator_assistant_ask() });
    await expect.element(asks.first()).toBeVisible();
    expect(asks.all()).toHaveLength(2);

    await asks.nth(1).click();
    expect(onask).toHaveBeenCalledExactlyOnceWith(
      m.diagnostics_label_tailscale(),
      m.diagnostics_state_warning(),
    );
  });

  it("is not offered without onask", () => {
    render(DiagnoseRows, { props: { checks: [check({ state: "error" })] } });
    expect(page.getByRole("button", { name: m.operator_assistant_ask() }).query()).toBeNull();
  });
});

// #3283: slate (--status-done) is 3.0:1 on the panel — the ok/optional word reads muted,
// while the glyph keeps the slate hue.
describe("DiagnoseRows clear-state contrast", () => {
  afterEach(() => document.documentElement.removeAttribute("data-theme"));
  for (const theme of THEMES) {
    it(`keeps ok/optional words legible, glyph slate: ${theme}`, () => {
      document.documentElement.dataset.theme = theme;
      render(DiagnoseRows, {
        props: { checks: [check({ state: "ok" }), check({ id: "gh", state: "optional" })] },
      });
      const rows = document.querySelectorAll<HTMLElement>(".row-head");
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expectQuietLegible(row.querySelector<HTMLElement>(".state-word")!);
        expect(getComputedStyle(row.querySelector(".glyph")!).color).toBe(
          tokenColor("--status-done"),
        );
      }
    });
  }
});

describe("DiagnoseRows accepted checks (#4313)", () => {
  it("offers Accept on warning/error rows only, and only with a handler", () => {
    render(DiagnoseRows, {
      props: {
        onaccept: vi.fn(),
        checks: [
          check({ id: "a", state: "warning" }),
          check({ id: "b", state: "error" }),
          check({ id: "c", state: "ok" }),
          check({ id: "d", state: "optional" }),
        ],
      },
    });
    expect(page.getByRole("button", { name: m.diagnostics_accept() }).elements()).toHaveLength(2);
    expect(document.querySelector(".summary")).toBeNull();
  });

  it("renders no Accept button without onaccept (onboarding)", () => {
    render(DiagnoseRows, { props: { checks: [check({ state: "warning" })] } });
    expect(page.getByRole("button", { name: m.diagnostics_accept() }).elements()).toHaveLength(0);
  });

  it("accepts an open row and revokes an accepted one", async () => {
    const onaccept = vi.fn(async () => {});
    render(DiagnoseRows, {
      props: {
        onaccept,
        checks: [
          check({ id: "open", state: "warning" }),
          check({ id: "done", state: "error", accepted: true }),
        ],
      },
    });
    // Revoke first: clicking Accept leaves the real cursor on it, opening its hover tooltip,
    // which can cover Revoke on a slow runner.
    await page.getByRole("button", { name: m.diagnostics_unaccept() }).click();
    expect(onaccept).toHaveBeenLastCalledWith("done", false);
    await page.getByRole("button", { name: m.diagnostics_accept() }).click();
    expect(onaccept).toHaveBeenLastCalledWith("open", true);
  });

  it("labels an accepted row and counts open vs accepted", () => {
    render(DiagnoseRows, {
      props: {
        onaccept: vi.fn(),
        checks: [
          check({ id: "open", state: "warning" }),
          check({ id: "done", state: "error", accepted: true }),
          check({ id: "fine", state: "ok" }),
        ],
      },
    });
    const words = [...document.querySelectorAll(".state-word")].map((e) => e.textContent?.trim());
    expect(words).toContain(m.diagnostics_state_accepted({ state: m.diagnostics_state_error() }));
    expect(document.querySelector(".summary")?.textContent?.trim()).toBe(
      m.diagnostics_summary_accepted({ open: 1, accepted: 1 }),
    );
  });
});
