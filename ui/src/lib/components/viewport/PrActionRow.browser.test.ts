import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render as rawRender } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import "../../../app.css";
import type { GitState, Recap, ReviewVerdict, Session, SessionArtifact } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import { getLocale, setLocale } from "#lib/paraglide/runtime.js";
import { relativeTimeAgo } from "#lib/format.js";
import { clock } from "#lib/now.svelte.js";
import { rebaseSteer } from "./pr-next-step";

// The merge row reads the PR from its `git` prop (the WS store), so only the actions are mocked.
const mergePrFn = vi.fn();
const reviewPrFn = vi.fn(async () => "started" as "started" | "skipped" | "error");
const setReadyToMergeFn = vi.fn(async () => {});
const setPrDraftStateFn = vi.fn();
const replySessionFn = vi.fn<
  (id: string, text: string, opts?: { resume?: boolean }) => Promise<void>
>(async () => {});
vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return {
    ...actual,
    mergePr: mergePrFn,
    reviewPr: reviewPrFn,
    setReadyToMerge: setReadyToMergeFn,
    setPrDraftState: setPrDraftStateFn,
    replySession: replySessionFn,
  };
});
const toastsInfo = vi.fn();
vi.mock("#lib/toasts.svelte.js", () => ({ toasts: { info: toastsInfo, dismissKey: vi.fn() } }));
vi.mock("#lib/pull-offer.js", () => ({ pullMainAndToast: vi.fn() }));

// Imported AFTER the mocks: the stores import #lib/api.
const { default: PrActionRow } = await import("./PrActionRow.svelte");
const { reviews, repoConfig } = await import("#lib/reviews.svelte.js");
const { recaps } = await import("#lib/recaps.svelte.js");
const { pullMainAndToast } = await import("#lib/pull-offer.js");

const mounted: Array<{ unmount: () => void | Promise<void> }> = [];
async function render(
  ...args: Parameters<typeof rawRender>
): Promise<Awaited<ReturnType<typeof rawRender>>> {
  const result = await rawRender(...args);
  mounted.push(result);
  return result;
}

function session(partial: Partial<Session> = {}): Session {
  return {
    id: "sess-A",
    desig: "TASK-01",
    name: "task one",
    prompt: "p",
    repoPath: "/repo",
    baseBranch: "main",
    branch: "feat/x",
    worktreePath: "/wt",
    isolated: false,
    herdrSession: "h",
    herdrAgentId: "ha",
    claudeSessionId: "cs",
    model: null,
    status: "idle",
    readyToMerge: false,
    mergingSince: null,
    mergingTrainId: null,
    mergeTrainPrs: null,
    autopilotEnabled: null,
    autopilotStepCount: 0,
    autopilotPaused: false,
    autopilotComplete: false,
    autopilotQuestion: null,
    planGateEnabled: null,
    planPhase: null,
    autoMergeEnabled: null,
    autoMergeRebaseCount: 0,
    auto: false,
    sandboxApplied: null,
    sandboxDegraded: false,
    egressApplied: false,
    egressDegraded: false,
    research: false,
    epicAuthoring: false,
    issueNumber: null,
    lastState: "",
    createdAt: 0,
    updatedAt: 0,
    archivedAt: null,
    haltReason: null,
    haltedAt: null,
    manualSteps: [],
    manualStepsAckedAt: null,
    experimentId: null,
    experimentRole: null,
    ...partial,
  };
}

const readyGit: GitState = {
  kind: "github",
  state: "open",
  number: 3530,
  url: "https://github.com/acme/shepherd/pull/3530",
  title: "Fix herdr update-entry eligibility",
  mergeable: true,
  mergeStateStatus: "clean",
  checks: "success",
  deployConfigured: false,
  headSha: "17699a1",
  baseRefName: "main",
};

function host(width = 900): HTMLDivElement {
  const h = document.createElement("div");
  h.style.width = `${width}px`;
  document.body.appendChild(h);
  return h;
}

function row(h: HTMLElement): HTMLElement | null {
  return h.querySelector<HTMLElement>("section.pr-row");
}
function mergeBtn(h: HTMLElement): HTMLButtonElement {
  const b = h.querySelector<HTMLButtonElement>("button.merge");
  expect(b, "merge button present").not.toBeNull();
  return b!;
}
function dialog(h: HTMLElement): HTMLElement | null {
  return h.querySelector<HTMLElement>("[role='dialog']");
}

let fontStyle: HTMLStyleElement;
beforeEach(() => {
  mergePrFn.mockReset();
  reviewPrFn.mockReset().mockResolvedValue("started");
  setReadyToMergeFn.mockClear();
  replySessionFn.mockReset().mockResolvedValue(undefined);
  toastsInfo.mockClear();
  (pullMainAndToast as ReturnType<typeof vi.fn>).mockClear();
  repoConfig.enabled = { ...repoConfig.enabled, "/repo": false };
  fontStyle = document.createElement("style");
  fontStyle.textContent = `:root { --font-mono: ui-monospace, monospace; }
    *, *::before, *::after { box-sizing: border-box; }
    body { margin: 0; }`;
  document.head.appendChild(fontStyle);
});
afterEach(async () => {
  for (const instance of mounted.splice(0).reverse()) await instance.unmount();
  reviews.drop("sess-A");
  recaps.map = {};
  const next = { ...repoConfig.enabled };
  delete next["/repo"];
  repoConfig.enabled = next;
  repoConfig.autopilot = {};
  fontStyle.remove();
  document.body.innerHTML = "";
  await page.viewport(1280, 900);
});

describe("PrActionRow — visibility", () => {
  for (const git of [
    null,
    { ...readyGit, state: "none" as const },
    { ...readyGit, state: "closed" as const },
  ]) {
    it(`renders nothing for ${git?.state ?? "no git"}`, async () => {
      const h = host();
      await render(PrActionRow, { target: h, props: { session: session(), git, status: "idle" } });
      expect(row(h)).toBeNull();
      expect(h.querySelector("button")).toBeNull();
    });
  }
});

describe("PrActionRow — merged", () => {
  const mergedGit: GitState = { ...readyGit, state: "merged" };
  it("offers only Stilllegen: opens the confirmation, sends nothing, no Merge/Ready/Re-review", async () => {
    const h = host();
    const ondecommission = vi.fn();
    repoConfig.enabled = { ...repoConfig.enabled, "/repo": true };
    await render(PrActionRow, {
      target: h,
      props: { session: session(), git: mergedGit, status: "idle", ondecommission },
    });
    expect(row(h)!.classList.contains("merged")).toBe(true);
    expect(row(h)!.textContent).toContain(m.prrow_state_merged());
    expect(h.querySelector("button.merge")).toBeNull();
    expect(h.querySelectorAll(".primary")).toHaveLength(1);
    const b = h.querySelector<HTMLButtonElement>("button.primary")!;
    expect(b.textContent?.trim()).toBe(m.gitrail_decommission_action());
    expect(row(h)!.textContent).not.toContain(m.gitrail_rereview());
    b.click();
    expect(ondecommission).toHaveBeenCalledExactlyOnceWith("sess-A");
    expect(replySessionFn).not.toHaveBeenCalled();
    expect(pullMainAndToast, "not isolated → no pull").not.toHaveBeenCalled();
  });

  it("isolated: Decommission & update tears down and fast-forwards the base", async () => {
    const h = host();
    const ondecommission = vi.fn();
    await render(PrActionRow, {
      target: h,
      props: {
        session: session({ isolated: true, baseBranch: "release" }),
        git: mergedGit,
        status: "idle",
        ondecommission,
      },
    });
    const b = h.querySelector<HTMLButtonElement>("button.primary")!;
    expect(b.textContent?.trim()).toBe(m.prrow_decommission_update());
    b.click();
    expect(ondecommission).toHaveBeenCalledExactlyOnceWith("sess-A");
    expect(pullMainAndToast).toHaveBeenCalledExactlyOnceWith("/repo", "release");
  });

  it("a session on another machine: Stilllegen archives it there and never touches this checkout (#3957)", async () => {
    const h = host();
    const ondecommission = vi.fn();
    const ensure = vi.spyOn(repoConfig, "ensure");
    await render(PrActionRow, {
      target: h,
      props: {
        session: session({
          isolated: true,
          repoPath: "/Users/kai/projects/app",
          host: { instanceId: "m1", name: "MacBook", platform: "macos" },
          connection: { state: "connected", since: 0 },
        }),
        git: mergedGit,
        status: "idle",
        ondecommission,
      },
    });
    const b = h.querySelector<HTMLButtonElement>("button.primary")!;
    expect(b.textContent?.trim()).toBe(m.gitrail_decommission_action());
    b.click();
    expect(ondecommission).toHaveBeenCalledExactlyOnceWith("sess-A");
    expect(pullMainAndToast).not.toHaveBeenCalled();
    // The machine's checkout path means nothing to this server's repo config.
    expect(ensure).not.toHaveBeenCalled();
    ensure.mockRestore();
  });

  it("isolated on a local forge: plain Stilllegen, no pull", async () => {
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: {
        session: session({ isolated: true }),
        git: { ...mergedGit, kind: "local" },
        status: "idle",
      },
    });
    const b = h.querySelector<HTMLButtonElement>("button.primary")!;
    expect(b.textContent?.trim()).toBe(m.gitrail_decommission_action());
    b.click();
    expect(pullMainAndToast).not.toHaveBeenCalled();
  });

  it("360px: the long label wraps inside the row instead of overflowing", async () => {
    await page.viewport(360, 800);
    const h = host(360);
    await render(PrActionRow, {
      target: h,
      props: {
        session: session({ isolated: true }),
        git: mergedGit,
        status: "idle",
        mobile: true,
        touch: true,
      },
    });
    const r = row(h)!;
    const label = h.querySelector<HTMLButtonElement>("button.primary")!;
    // Pinned to the longest locale's label so EN and DE are both covered in one run.
    label.textContent = "Stilllegen & aktualisieren";
    expect(r.scrollWidth).toBeLessThanOrEqual(r.clientWidth);
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
    expect(label.getBoundingClientRect().right).toBeLessThanOrEqual(
      r.getBoundingClientRect().right + 1,
    );
  });
});

describe("PrActionRow — ready", () => {
  it("shows status, number, title, facts and exactly one primary Merge", async () => {
    const h = host();
    const screen = await render(PrActionRow, {
      target: h,
      props: { session: session(), git: readyGit, status: "idle" },
    });
    await expect
      .element(screen.getByRole("region", { name: m.prrow_aria({ number: 3530 }) }))
      .toBeVisible();
    expect(row(h)!.classList.contains("ready")).toBe(true);
    expect(row(h)!.textContent).toContain(m.gitrail_ready_to_merge());
    expect(row(h)!.textContent).toContain("#3530");
    expect(row(h)!.textContent).toContain("Fix herdr update-entry eligibility");
    expect(row(h)!.textContent).toContain(m.prrow_fact_ci_passing());
    expect(row(h)!.textContent).toContain(m.prrow_fact_base_current({ base: "main" }));
    expect(h.querySelectorAll(".primary")).toHaveLength(1);
    expect(mergeBtn(h).textContent?.trim()).toBe(m.gitrail_merge());
    expect(mergeBtn(h).getAttribute("aria-disabled")).toBeNull();
    const link = screen.getByRole("link", { name: m.prbadge_open_pr() });
    await expect.element(link).toHaveAttribute("href", readyGit.url!);
  });

  // #3597: the row's label, title and buttons read in the body face; the PR number stays mono.
  it("sets label, title and buttons in the body face and keeps the PR number mono", async () => {
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: { session: session(), git: readyGit, status: "idle" },
    });
    await expect.poll(() => row(h)).not.toBeNull();

    const family = (el: Element) => getComputedStyle(el).fontFamily;
    const sans = getComputedStyle(document.body).fontFamily;
    const probe = document.body.appendChild(document.createElement("span"));
    probe.style.fontFamily = "var(--font-mono)";
    const mono = getComputedStyle(probe).fontFamily;
    probe.remove();
    expect(sans).not.toBe(mono);

    expect(family(row(h)!), ".pr-row").toBe(sans);
    for (const sel of [".pr-label", ".pr-title"]) {
      expect(family(row(h)!.querySelector(sel)!), sel).toBe(sans);
    }
    expect(family(mergeBtn(h)), ".gbtn.merge").toBe(sans);
    expect(family(row(h)!.querySelector(".pr-num")!), ".pr-num").toBe(mono);
  });

  it("Merge opens the existing confirmation — no inline merge", async () => {
    mergePrFn.mockResolvedValue({ ...readyGit, state: "merged" });
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: { session: session(), git: readyGit, status: "idle" },
    });
    mergeBtn(h).click();
    await vi.waitFor(() => expect(dialog(h), "confirmation open").not.toBeNull());
    expect(mergePrFn, "nothing merges before the answer").not.toHaveBeenCalled();
    const confirm = await vi.waitFor(() => {
      const b = h.querySelector<HTMLButtonElement>("[role='dialog'] button.run");
      expect(b!.disabled, "confirm armed").toBe(false);
      return b!;
    });
    confirm.click();
    await vi.waitFor(() => expect(mergePrFn).toHaveBeenCalledTimes(1));
    expect(mergePrFn).toHaveBeenCalledWith(
      "sess-A",
      expect.objectContaining({
        deleteBranch: true,
        confirm: expect.objectContaining({ headSha: "17699a1" }),
      }),
    );
  });

  it("local forge and epic child relabel Merge", async () => {
    const h = host();
    const screen = await render(PrActionRow, {
      target: h,
      props: {
        session: session(),
        git: { ...readyGit, kind: "local", url: undefined },
        status: "idle",
      },
    });
    expect(mergeBtn(h).textContent?.trim()).toBe(m.gitrail_merge_locally());
    await screen.rerender({
      session: session({ epicParent: 67, baseBranch: "epic/67-x" }),
      git: readyGit,
      status: "idle",
    });
    await vi.waitFor(() =>
      expect(mergeBtn(h).textContent?.trim()).toBe(m.gitrail_merge_into_epic()),
    );
  });
});

describe("PrActionRow — locked states", () => {
  const cases: Array<[string, Partial<GitState>, string, string]> = [
    [
      "ci_running",
      { checks: "pending", mergeStateStatus: "unstable" },
      m.prrow_state_ci_running(),
      m.gitrail_merge_blocked_pending(),
    ],
    [
      "draft",
      { isDraft: true, mergeStateStatus: "draft" },
      m.prrow_state_draft(),
      m.gitrail_merge_blocked_draft(),
    ],
    [
      "protected",
      { mergeStateStatus: "blocked" },
      m.prrow_state_protected(),
      m.gitrail_merge_blocked_protected(),
    ],
  ];
  for (const [kind, over, label, reason] of cases) {
    it(`${kind}: Merge aria-disabled, focusable, names its reason, opens nothing`, async () => {
      const h = host();
      await render(PrActionRow, {
        target: h,
        props: { session: session(), git: { ...readyGit, ...over }, status: "idle" },
      });
      expect(row(h)!.classList.contains(kind)).toBe(true);
      expect(row(h)!.textContent).toContain(label);
      const b = mergeBtn(h);
      expect(b.getAttribute("aria-disabled")).toBe("true");
      expect(b.disabled, "not bare-disabled — stays focusable").toBe(false);
      b.focus();
      expect(document.activeElement).toBe(b);
      expect(b.getAttribute("aria-description") ?? "").toContain(reason);
      b.click();
      await new Promise((r) => setTimeout(r, 30));
      expect(dialog(h), "a locked Merge opens no confirmation").toBeNull();
    });
  }

  it("a PR in the merge queue reads as merging", async () => {
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: { session: session(), git: { ...readyGit, inMergeQueue: true }, status: "idle" },
    });
    expect(row(h)!.classList.contains("merging")).toBe(true);
    expect(mergeBtn(h).getAttribute("aria-busy")).toBe("true");
    expect(mergeBtn(h).textContent?.trim()).toBe(m.prrow_merging());
  });
});

describe("PrActionRow — merge outcome", () => {
  async function mergeThroughDialog(h: HTMLElement) {
    mergeBtn(h).click();
    const confirm = await vi.waitFor(() => {
      const b = h.querySelector<HTMLButtonElement>("[role='dialog'] button.run");
      expect(b, "confirmation open").not.toBeNull();
      expect(b!.disabled, "confirm armed").toBe(false);
      return b!;
    });
    confirm.click();
  }

  for (const [label, sess, git] of [
    ["remote", session(), readyGit],
    ["isolated", session({ isolated: true }), readyGit],
    ["local", session(), { ...readyGit, kind: "local" as const }],
  ] as const) {
    it(`${label} merge: the toast is a plain note, the row carries the next step`, async () => {
      mergePrFn.mockResolvedValue({ ...git, state: "merged" });
      const ondecommission = vi.fn();
      const h = host();
      await render(PrActionRow, {
        target: h,
        props: { session: sess, git, status: "idle", ondecommission },
      });
      await mergeThroughDialog(h);
      // The flow's sticky progress toast comes first; the outcome toast is the row's own.
      const outcome = () =>
        toastsInfo.mock.calls.filter(([, o]) =>
          (o as { key?: string })?.key?.startsWith("pr-merge"),
        );
      await vi.waitFor(() => expect(outcome()).toHaveLength(1));
      const [text, opts] = outcome()[0] as [string, { action?: unknown; key?: string }];
      expect(text).toBe(m.toast_merged({ name: sess.name }));
      expect(opts.action).toBeUndefined();
      expect(opts.key).toBe("pr-merge:sess-A");
      expect(ondecommission).not.toHaveBeenCalled();
      expect(pullMainAndToast).not.toHaveBeenCalled();
    });
  }

  it("a failed merge shows its reason in the row instead of the facts", async () => {
    mergePrFn.mockRejectedValue(new Error("host said no"));
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: { session: session(), git: readyGit, status: "idle" },
    });
    await mergeThroughDialog(h);
    await vi.waitFor(() =>
      expect(h.querySelector("[role='alert']")?.textContent).toBe(
        m.gitrail_merge_failed({ reason: "host said no" }),
      ),
    );
    expect(h.querySelector(".pr-facts")).toBeNull();
  });

  it("a session switch closes an unanswered confirmation", async () => {
    const h = host();
    const screen = await render(PrActionRow, {
      target: h,
      props: { session: session(), git: readyGit, status: "idle" },
    });
    mergeBtn(h).click();
    await vi.waitFor(() => expect(dialog(h)).not.toBeNull());
    await screen.rerender({ session: session({ id: "sess-B" }), git: readyGit, status: "idle" });
    await vi.waitFor(() => expect(dialog(h)).toBeNull());
  });

  it("a merge in flight stays with its own session across a switch", async () => {
    let fail!: (e: unknown) => void;
    mergePrFn.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          fail = reject;
        }),
    );
    const h = host();
    const screen = await render(PrActionRow, {
      target: h,
      props: { session: session(), git: readyGit, status: "idle" },
    });
    await mergeThroughDialog(h);
    await vi.waitFor(() => expect(row(h)!.classList.contains("merging")).toBe(true));

    await screen.rerender({ session: session({ id: "sess-B" }), git: readyGit, status: "idle" });
    await vi.waitFor(() => expect(row(h)!.classList.contains("merging")).toBe(false));
    // B can open its own confirmation while A's merge runs on.
    mergeBtn(h).click();
    await vi.waitFor(() => expect(dialog(h)).not.toBeNull());

    // A's failure lands on A's key as a toast, never in B's row.
    fail(new Error("host said no"));
    await vi.waitFor(() =>
      expect(toastsInfo).toHaveBeenCalledWith(m.gitrail_merge_failed({ reason: "host said no" }), {
        alert: true,
        key: "pr-merge:sess-A",
      }),
    );
    expect(h.querySelector(".pr-error")).toBeNull();
  });
  it("two sessions' merges in flight each keep their own merging state", async () => {
    mergePrFn.mockImplementation(() => new Promise<void>(() => {}));
    const h = host();
    const screen = await render(PrActionRow, {
      target: h,
      props: { session: session(), git: readyGit, status: "idle" },
    });
    await mergeThroughDialog(h);
    await screen.rerender({ session: session({ id: "sess-B" }), git: readyGit, status: "idle" });
    await vi.waitFor(() => expect(row(h)!.classList.contains("merging")).toBe(false));
    await mergeThroughDialog(h);
    await vi.waitFor(() => expect(mergePrFn).toHaveBeenCalledTimes(2));

    // Back on A, whose merge is still pending: it reads as merging and cannot start a second one.
    await screen.rerender({ session: session(), git: readyGit, status: "idle" });
    await vi.waitFor(() => expect(row(h)!.classList.contains("merging")).toBe(true));
    mergeBtn(h).click();
    await new Promise((r) => setTimeout(r, 50));
    expect(dialog(h)).toBeNull();
    expect(mergePrFn).toHaveBeenCalledTimes(2);
  });
});

describe("PrActionRow — running critic blocks merge", () => {
  for (const mobile of [false, true]) {
    it(`locks mouse and keyboard merge, then restores readiness (mobile=${mobile})`, async () => {
      const h = host(mobile ? 390 : 900);
      await render(PrActionRow, {
        target: h,
        props: { session: session(), git: readyGit, status: "idle", mobile },
      });
      reviews.setReviewing("sess-A", true);
      await vi.waitFor(() => expect(row(h)!.classList.contains("reviewing")).toBe(true));
      expect(row(h)!.classList.contains("ready")).toBe(false);
      expect(row(h)!.querySelector(".pr-label")!.textContent).toBe(m.prrow_state_reviewing());
      expect(mergeBtn(h).getAttribute("aria-disabled")).toBe("true");
      reviews.held.set("sess-A", true);
      mergeBtn(h).click();
      mergeBtn(h).focus();
      await userEvent.keyboard("{Enter}");
      await userEvent.keyboard(" ");
      expect(dialog(h)).toBeNull();
      expect(mergePrFn).not.toHaveBeenCalled();
      reviews.setReviewing("sess-A", false);
      await vi.waitFor(() => expect(row(h)!.classList.contains("ready")).toBe(true));
      expect(mergeBtn(h).getAttribute("aria-disabled")).toBeNull();
    });
  }

  for (const [git, expected] of [
    [{ ...readyGit, checks: "pending" }, "ci_running"],
    [{ ...readyGit, mergeStateStatus: "blocked" }, "protected"],
  ] as const) {
    it(`ending review preserves the ${expected} merge block`, async () => {
      const h = host();
      reviews.setReviewing("sess-A", true);
      await render(PrActionRow, {
        target: h,
        props: { session: session(), git, status: "idle" },
      });
      reviews.setReviewing("sess-A", false);
      await vi.waitFor(() => expect(row(h)!.classList.contains(expected)).toBe(true));
      expect(mergeBtn(h).getAttribute("aria-disabled")).toBe("true");
      mergeBtn(h).click();
      expect(dialog(h)).toBeNull();
      expect(mergePrFn).not.toHaveBeenCalled();
    });
  }

  it("closes an unanswered confirmation when re-review starts despite a prior verdict", async () => {
    reviews.apply({
      id: "sess-A",
      review: {
        sessionId: "sess-A",
        headSha: "17699a1",
        decision: "commented",
        summary: "ok",
        body: "fine",
        findings: [],
        addressRound: 0,
        addressCap: 2,
        finalRoundPending: false,
        finalRoundTimeoutMs: 900000,
        updatedAt: Date.now(),
      },
    });
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: { session: session(), git: readyGit, status: "idle" },
    });
    mergeBtn(h).click();
    await vi.waitFor(() => expect(dialog(h)).not.toBeNull());
    reviews.setReviewing("sess-A", true);
    await vi.waitFor(() => expect(dialog(h)).toBeNull());
    expect(row(h)!.classList.contains("reviewing")).toBe(true);
    expect(mergePrFn).not.toHaveBeenCalled();
  });

  it("keeps an already submitted merge in flight when review starts", async () => {
    let finish!: () => void;
    mergePrFn.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: { session: session(), git: readyGit, status: "idle" },
    });
    mergeBtn(h).click();
    const confirm = await vi.waitFor(() => {
      const b = h.querySelector<HTMLButtonElement>("[role='dialog'] button.run");
      expect(b).not.toBeNull();
      expect(b!.disabled).toBe(false);
      return b!;
    });
    confirm.click();
    await vi.waitFor(() => expect(mergePrFn).toHaveBeenCalledTimes(1));
    reviews.setReviewing("sess-A", true);
    await vi.waitFor(() => expect(row(h)!.classList.contains("merging")).toBe(true));
    // The dialog closed on confirm; the submitted merge runs on behind its progress toast.
    expect(dialog(h)).toBeNull();
    finish();
    await vi.waitFor(() => expect(row(h)!.classList.contains("reviewing")).toBe(true));
  });
});

describe("PrActionRow — critic re-review (moved from the git strip)", () => {
  function reviewBtn(h: HTMLElement): HTMLButtonElement | null {
    return (
      [
        ...h.querySelectorAll<HTMLButtonElement>(
          "section.pr-row button.gbtn:not(.merge):not(.more)",
        ),
      ][0] ?? null
    );
  }
  beforeEach(() => {
    repoConfig.enabled = { ...repoConfig.enabled, "/repo": true };
  });

  it("shows only with cleared CI and the critic on", async () => {
    const h = host();
    const screen = await render(PrActionRow, {
      target: h,
      props: { session: session(), git: readyGit, status: "idle" },
    });
    await vi.waitFor(() => expect(reviewBtn(h)?.textContent?.trim()).toBe(m.gitrail_review()));
    await screen.rerender({
      session: session(),
      git: { ...readyGit, checks: "pending" },
      status: "idle",
    });
    await vi.waitFor(() => expect(reviewBtn(h)).toBeNull());
    repoConfig.enabled = { ...repoConfig.enabled, "/repo": false };
    await screen.rerender({ session: session(), git: readyGit, status: "idle" });
    await vi.waitFor(() => expect(reviewBtn(h)).toBeNull());
  });

  it("labels Re-review once a verdict exists", async () => {
    const verdict: ReviewVerdict = {
      sessionId: "sess-A",
      headSha: "17699a1",
      decision: "commented",
      summary: "ok",
      body: "fine",
      findings: [],
      addressRound: 0,
      addressCap: 2,
      finalRoundPending: false,
      finalRoundTimeoutMs: 900000,
      updatedAt: Date.now(),
    };
    reviews.apply({ id: "sess-A", review: verdict });
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: { session: session(), git: readyGit, status: "idle" },
    });
    await vi.waitFor(() => expect(reviewBtn(h)?.textContent?.trim()).toBe(m.gitrail_rereview()));
    expect(row(h)!.textContent).toContain(m.prrow_fact_critic_reviewed());
  });

  // TASK-3173: a critic that failed TECHNICALLY on this head left the row reading "ready to merge"
  // with Merge / "into epic" live, while the drain refused to land the unreviewed head.
  it("a technical critic failure on this head reads Review failed, locks Merge, names the retry", async () => {
    const at = Date.now() + 2 * 60_000;
    const verdict: ReviewVerdict = {
      sessionId: "sess-A",
      headSha: "17699a1",
      decision: "error",
      summary: "",
      summaryCode: "no-verdict-unparseable",
      body: "",
      findings: [],
      addressRound: 0,
      addressCap: 3,
      errorRound: 1,
      autoRetryAt: at,
      finalRoundPending: false,
      finalRoundTimeoutMs: 900000,
      updatedAt: Date.now(),
    };
    reviews.apply({ id: "sess-A", review: verdict });
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: { session: session(), git: readyGit, status: "idle" },
    });
    await vi.waitFor(() => expect(row(h)!.classList.contains("review_failed")).toBe(true));
    expect(row(h)!.textContent).toContain(m.prrow_state_review_failed());
    expect(row(h)!.textContent).not.toContain(m.gitrail_ready_to_merge());
    expect(mergeBtn(h).getAttribute("aria-disabled")).toBe("true");
    expect(reviewBtn(h)?.textContent?.trim()).toBe(m.gitrail_rereview());
    expect(row(h)!.textContent).toContain(
      m.prrow_fact_critic_error_retry({
        time: new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }),
        attempt: 1,
        cap: 3,
      }),
    );
  });

  it("first click arms, second calls reviewPr once", async () => {
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: { session: session(), git: readyGit, status: "idle" },
    });
    await vi.waitFor(() => expect(reviewBtn(h)).not.toBeNull());
    reviewBtn(h)!.click();
    await vi.waitFor(() =>
      expect(reviewBtn(h)!.textContent?.trim()).toBe(m.gitrail_confirm_review()),
    );
    expect(reviewPrFn).not.toHaveBeenCalled();
    reviewBtn(h)!.click();
    await vi.waitFor(() => expect(reviewPrFn).toHaveBeenCalledWith("sess-A"));
  });

  for (const [res, expected] of [
    ["skipped", () => [m.gitrail_review_skipped()]],
    [
      "error",
      () => [
        m.gitrail_review_failed(),
        expect.objectContaining({ alert: true, key: "review-pr:sess-A" }),
      ],
    ],
  ] as const) {
    it(`'${res}' raises its toast`, async () => {
      reviewPrFn.mockResolvedValue(res);
      const h = host();
      await render(PrActionRow, {
        target: h,
        props: { session: session(), git: readyGit, status: "idle" },
      });
      await vi.waitFor(() => expect(reviewBtn(h)).not.toBeNull());
      reviewBtn(h)!.click();
      await vi.waitFor(() =>
        expect(reviewBtn(h)!.textContent?.trim()).toBe(m.gitrail_confirm_review()),
      );
      reviewBtn(h)!.click();
      await vi.waitFor(() => expect(toastsInfo).toHaveBeenCalledWith(...expected()));
    });
  }
});

describe("PrActionRow — ⋯ menu", () => {
  function recap(): Recap {
    return {
      sessionId: "sess-A",
      state: "ready",
      headSha: "abc",
      verdict: "ready",
      headline: "All done",
      body: "body",
      openItems: [],
      changedFiles: [],
      spawnSessionId: "sess-A",
      cwd: "/repo",
      model: null,
      spawnedAt: 0,
      generatedAt: 1000,
      updatedAt: 1000,
    } as Recap;
  }

  it("desktop: Issue ↗ sits beside PR ↗, not in the menu", async () => {
    const h = host();
    const screen = await render(PrActionRow, {
      target: h,
      props: {
        session: session({ issueNumber: 855 }),
        git: { ...readyGit, issueUrl: "https://github.com/acme/shepherd/issues/855" },
        status: "idle",
      },
    });
    await expect
      .element(screen.getByRole("link", { name: m.gitrail_issue_label({ number: 855 }) }))
      .toHaveAttribute("href", "https://github.com/acme/shepherd/issues/855");
    await screen.getByRole("button", { name: m.prrow_more_aria() }).click();
    await expect
      .element(page.getByRole("menuitemcheckbox", { name: m.prrow_menu_mark_ready() }))
      .toBeVisible();
    expect(page.getByRole("menuitem", { name: m.gitrail_open_issue() }).elements()).toHaveLength(0);
  });

  it("no linked issue: no Issue ↗", async () => {
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: { session: session(), git: readyGit, status: "idle" },
    });
    await vi.waitFor(() => expect(h.querySelector("section.pr-row")).not.toBeNull());
    expect(h.textContent).not.toContain(m.gitrail_open_issue());
  });

  it("phone: offers Ready, Issue and Summary in the menu when each applies", async () => {
    recaps.map = { "sess-A": recap() };
    const onsummary = vi.fn();
    const h = host();
    const screen = await render(PrActionRow, {
      target: h,
      props: {
        session: session({ issueNumber: 855 }),
        git: { ...readyGit, issueUrl: "https://github.com/acme/shepherd/issues/855" },
        status: "idle",
        mobile: true,
        onsummary,
      },
    });
    expect(
      screen.getByRole("link", { name: m.gitrail_issue_label({ number: 855 }) }).elements(),
    ).toHaveLength(0);
    await screen.getByRole("button", { name: m.prrow_more_aria() }).click();
    await expect
      .element(page.getByRole("menuitemcheckbox", { name: m.prrow_menu_mark_ready() }))
      .toBeVisible();
    await expect
      .element(page.getByRole("menuitem", { name: m.gitrail_open_issue() }))
      .toHaveAttribute("href", "https://github.com/acme/shepherd/issues/855");
    await page.getByRole("menuitem", { name: m.prrow_menu_summary() }).click();
    expect(onsummary).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(document.querySelector("[role='menu']")).toBeNull());
  });

  it("Mark ready toggles the session flag", async () => {
    const h = host();
    const screen = await render(PrActionRow, {
      target: h,
      props: { session: session({ readyToMerge: true }), git: readyGit, status: "idle" },
    });
    await screen.getByRole("button", { name: m.prrow_more_aria() }).click();
    const item = page.getByRole("menuitemcheckbox", { name: m.prrow_menu_mark_ready() });
    await expect.element(item).toHaveAttribute("aria-checked", "true");
    await item.click();
    expect(setReadyToMergeFn).toHaveBeenCalledWith("sess-A", false);
  });

  it("no Ready while the agent runs, no Summary without a recap, no ⋯ when empty", async () => {
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: {
        session: session(),
        git: { ...readyGit, kind: "local", url: undefined },
        status: "running",
        onsummary: vi.fn(),
      },
    });
    expect(h.querySelector("button.more"), "no menu items → no ⋯").toBeNull();
  });

  it("carries the PR actions the strip gives up: request review and the draft toggle", async () => {
    setPrDraftStateFn.mockResolvedValue({ ...readyGit, isDraft: true });
    const h = host();
    const screen = await render(PrActionRow, {
      target: h,
      props: { session: session(), git: readyGit, status: "idle" },
    });
    const more = screen.getByRole("button", { name: m.prrow_more_aria() });
    await more.click();
    await page.getByRole("menuitem", { name: m.prbadge_mark_draft() }).click();
    await vi.waitFor(() => expect(setPrDraftStateFn).toHaveBeenCalledWith("sess-A", true));
    await vi.waitFor(() =>
      expect(toastsInfo).toHaveBeenCalledWith(m.prbadge_marked_draft(), { key: "pr-draft:sess-A" }),
    );
    await more.click();
    await page.getByRole("menuitem", { name: m.prreview_menu_action() }).click();
    await vi.waitFor(() => expect(document.querySelector(".review-popover")).not.toBeNull());
  });

  it("gitea: draft toggle but no request review; merged and local: neither", async () => {
    const h = host();
    const screen = await render(PrActionRow, {
      target: h,
      props: { session: session(), git: { ...readyGit, kind: "gitea" }, status: "idle" },
    });
    await screen.getByRole("button", { name: m.prrow_more_aria() }).click();
    await expect
      .element(page.getByRole("menuitem", { name: m.prbadge_mark_draft() }))
      .toBeVisible();
    expect(page.getByRole("menuitem", { name: m.prreview_menu_action() }).query()).toBeNull();
    await screen.getByRole("button", { name: m.prrow_more_aria() }).click();
    await screen.rerender({
      session: session(),
      git: { ...readyGit, state: "merged" },
      status: "idle",
    });
    expect(h.querySelector("button.more"), "merged, nothing to offer").toBeNull();
  });

  it("red CI: Open PR sits in ⋯ while Logs ↗ holds the row's slot; not otherwise", async () => {
    const h = host();
    const screen = await render(PrActionRow, {
      target: h,
      props: { session: session(), git: readyGit, status: "idle" },
    });
    const more = screen.getByRole("button", { name: m.prrow_more_aria() });
    await more.click();
    await expect
      .element(page.getByRole("menuitem", { name: m.prbadge_mark_draft() }))
      .toBeVisible();
    expect(page.getByRole("menuitem", { name: m.prbadge_open_pr() }).query()).toBeNull();
    await more.click();
    await screen.rerender({
      session: session(),
      git: { ...readyGit, checks: "failure" },
      status: "idle",
    });
    await more.click();
    await expect
      .element(page.getByRole("menuitem", { name: m.prbadge_open_pr() }))
      .toHaveAttribute("href", readyGit.url!);
  });
});

describe("PrActionRow — critic findings", () => {
  const verdict: ReviewVerdict = {
    decision: "changes_requested",
    summary: "needs work",
    body: "fix **this**",
    url: "",
    updatedAt: 1,
  } as unknown as ReviewVerdict;

  beforeEach(() => {
    reviews.apply({ id: "sess-A", review: verdict });
  });
  afterEach(() => {
    reviews.drop("sess-A");
    document.querySelectorAll(".review-pop, .review-scrim").forEach((n) => n.remove());
  });

  it("the critic fact opens the dialog; focus returns to it on Escape", async () => {
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: { session: session(), git: readyGit, status: "idle" },
    });
    const fact = h.querySelector<HTMLButtonElement>("button.fact-btn")!;
    expect(fact.textContent).toContain(m.prrow_fact_critic_changes());
    fact.click();
    const dialog = await vi.waitFor(() => {
      const d = document.querySelector<HTMLElement>(".review-pop");
      expect(d).not.toBeNull();
      return d!;
    });
    await vi.waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.waitFor(() => {
      expect(document.querySelector(".review-pop")).toBeNull();
      expect(document.activeElement).toBe(fact);
    });
  });

  it("touch: the fact stays text, findings open from ⋯", async () => {
    const h = host();
    const screen = await render(PrActionRow, {
      target: h,
      props: { session: session(), git: readyGit, status: "idle", touch: true },
    });
    expect(h.querySelector("button.fact-btn")).toBeNull();
    await screen.getByRole("button", { name: m.prrow_more_aria() }).click();
    await page.getByRole("menuitem", { name: m.gitrail_review_title() }).click();
    await vi.waitFor(() => expect(document.querySelector(".review-pop")).not.toBeNull());
    document.querySelector<HTMLElement>(".review-scrim")!.click();
    await vi.waitFor(() => expect(document.querySelector(".review-pop")).toBeNull());
  });

  it("merged: findings stay reachable from ⋯", async () => {
    const h = host();
    const screen = await render(PrActionRow, {
      target: h,
      props: { session: session(), git: { ...readyGit, state: "merged" }, status: "idle" },
    });
    await screen.getByRole("button", { name: m.prrow_more_aria() }).click();
    await page.getByRole("menuitem", { name: m.gitrail_review_title() }).click();
    await vi.waitFor(() => expect(document.querySelector(".review-pop")).not.toBeNull());
  });
});

describe("PrActionRow — phone", () => {
  beforeEach(() => {
    repoConfig.enabled = { ...repoConfig.enabled, "/repo": true };
  });

  it("360px: stacked, ⋯ · PR ↗ · Merge, every target ≥ 44px, no horizontal overflow", async () => {
    await page.viewport(360, 800);
    const h = host(360);
    await render(PrActionRow, {
      target: h,
      props: { session: session(), git: readyGit, status: "idle", mobile: true, touch: true },
    });
    const r = row(h)!;
    expect(r.scrollWidth, "no horizontal overflow").toBeLessThanOrEqual(r.clientWidth);
    const hit = Number.parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue("--mobile-actionbar-hit"),
    );
    const targets = [...r.querySelectorAll<HTMLElement>("button, a[href]")];
    expect(targets.map((t) => t.textContent?.trim())).toEqual([
      "⋯",
      m.prrow_pr_link(),
      m.gitrail_merge(),
    ]);
    for (const t of targets) {
      const rect = t.getBoundingClientRect();
      expect(rect.height, `${t.textContent} height`).toBeGreaterThanOrEqual(hit);
      expect(rect.width, `${t.textContent} width`).toBeGreaterThanOrEqual(hit);
      expect(rect.right, `${t.textContent} inside the row`).toBeLessThanOrEqual(
        r.getBoundingClientRect().right + 1,
      );
    }
    // ⋯ leads the action row visually, Merge takes the rest
    const [more, , merge] = targets;
    expect(more.getBoundingClientRect().left).toBeLessThan(merge.getBoundingClientRect().left);
  });

  it("the critic trigger moves into the ⋯ menu and fires without the arm step", async () => {
    await page.viewport(360, 800);
    const h = host(360);
    const screen = await render(PrActionRow, {
      target: h,
      props: { session: session(), git: readyGit, status: "idle", mobile: true, touch: true },
    });
    await screen.getByRole("button", { name: m.prrow_more_aria() }).click();
    await page.getByRole("menuitem", { name: m.gitrail_review(), exact: true }).click();
    await vi.waitFor(() => expect(reviewPrFn).toHaveBeenCalledWith("sess-A"));
  });
});

describe("PrActionRow — next step (#3541)", () => {
  const red: GitState = {
    ...readyGit,
    checks: "failure",
    mergeStateStatus: "unstable",
    jobs: [
      { name: "lint", state: "failure", url: "https://github.com/acme/shepherd/actions/runs/9" },
      { name: "test (1/2)", state: "failure" },
      { name: "build", state: "success" },
    ],
  };
  const behind: GitState = { ...readyGit, mergeStateStatus: "behind" };
  const conflict: GitState = { ...readyGit, mergeStateStatus: "dirty", mergeable: false };
  const primary = (h: HTMLElement) => h.querySelector<HTMLButtonElement>("button.primary")!;
  const setAutopilot = (on: boolean) => {
    repoConfig.autopilot = { ...repoConfig.autopilot, "/repo": on };
  };

  it("red CI: one click steers the live agent once with the failing checks, then shows Sent", async () => {
    const h = host();
    const onsent = vi.fn();
    await render(PrActionRow, {
      target: h,
      props: { session: session(), git: red, status: "idle", liveness: "alive", onsent },
    });
    expect(row(h)!.classList.contains("ci_failed")).toBe(true);
    expect(h.querySelector("button.merge")).toBeNull();
    expect(primary(h).textContent?.trim()).toBe(m.prrow_fix_ci());
    primary(h).click();
    primary(h).click(); // double click: still one steer
    await expect.poll(() => primary(h).textContent?.trim()).toBe(m.prrow_sent());
    expect(replySessionFn).toHaveBeenCalledExactlyOnceWith("sess-A", expect.any(String));
    const text = replySessionFn.mock.calls[0][1];
    expect(text).toContain("lint, test (1/2)");
    expect(text).not.toContain("build");
    expect(onsent).toHaveBeenCalledExactlyOnceWith(text, expect.any(Promise));
    expect(primary(h).getAttribute("aria-disabled")).toBe("true");
  });

  it("red CI: Logs ↗ links the failing check; without a job URL, the PR's checks tab", async () => {
    const h = host();
    const screen = await render(PrActionRow, {
      target: h,
      props: { session: session(), git: red, status: "idle" },
    });
    await expect
      .element(screen.getByRole("link", { name: m.prrow_logs_aria() }))
      .toHaveAttribute("href", "https://github.com/acme/shepherd/actions/runs/9");
    expect(h.textContent).not.toContain(m.prrow_pr_link());
    await screen.unmount();
    const h2 = host();
    const s2 = await render(PrActionRow, {
      target: h2,
      props: { session: session(), git: { ...red, jobs: [] }, status: "idle" },
    });
    await expect
      .element(s2.getByRole("link", { name: m.prrow_logs_aria() }))
      .toHaveAttribute("href", `${readyGit.url}/checks`);
  });

  it("behind and conflict: Rebase steers the rebase", async () => {
    for (const [git, needle] of [
      [behind, "behind main"],
      [conflict, "resolve the conflicts"],
    ] as const) {
      replySessionFn.mockClear();
      const h = host();
      const screen = await render(PrActionRow, {
        target: h,
        props: { session: session(), git, status: "idle" },
      });
      expect(primary(h).textContent?.trim()).toBe(m.prrow_rebase());
      primary(h).click();
      await expect.poll(() => replySessionFn.mock.calls.length).toBe(1);
      expect(replySessionFn.mock.calls[0][1]).toContain(needle);
      expect(replySessionFn.mock.calls[0][1]).toContain("origin/main");
      await screen.unmount();
    }
  });

  it("effective autopilot (repo default or override): a hint, no button, no steer", async () => {
    for (const git of [red, behind, conflict]) {
      setAutopilot(true);
      const h = host();
      const screen = await render(PrActionRow, {
        target: h,
        props: { session: session(), git, status: "idle" },
      });
      expect(h.querySelector("button.primary")).toBeNull();
      const hint = h.querySelector<HTMLElement>(".pr-passive")!;
      expect(hint.textContent).toBe(git === red ? m.prrow_passive_ci() : m.prrow_passive_rebase());
      hint.click();
      expect(replySessionFn).not.toHaveBeenCalled();
      await screen.unmount();
    }
    // an explicit per-session opt-out beats the repo default
    setAutopilot(true);
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: { session: session({ autopilotEnabled: false }), git: red, status: "idle" },
    });
    expect(primary(h).textContent?.trim()).toBe(m.prrow_fix_ci());
  });

  it("a reviewing critic holds the CI fix, with its reason; the rebase stays free", async () => {
    reviews.setReviewing("sess-A", true);
    const h = host();
    const screen = await render(PrActionRow, {
      target: h,
      props: { session: session(), git: red, status: "idle" },
    });
    const b = primary(h);
    expect(b.getAttribute("aria-disabled")).toBe("true");
    expect(b.disabled).toBe(false);
    expect(b.getAttribute("aria-description") ?? "").toContain(m.prrow_locked_critic());
    b.click();
    await new Promise((r) => setTimeout(r, 30));
    expect(replySessionFn).not.toHaveBeenCalled();
    await screen.unmount();
    const h2 = host();
    await render(PrActionRow, {
      target: h2,
      props: { session: session(), git: behind, status: "idle" },
    });
    expect(primary(h2).getAttribute("aria-disabled")).toBeNull();
  });

  it("agent stopped but resumable (husk, shelved, done): one click resumes first, then steers", async () => {
    for (const [s, liveness] of [
      [session(), "husk"],
      [session({ shelved: true }), undefined],
      [session({ status: "done" }), undefined],
    ] as const) {
      replySessionFn.mockClear();
      let release!: () => void;
      replySessionFn.mockImplementationOnce(() => new Promise<void>((r) => (release = r)));
      const h = host();
      const screen = await render(PrActionRow, {
        target: h,
        props: { session: s, git: red, status: s.status, liveness },
      });
      const b = primary(h);
      expect(b.getAttribute("aria-disabled")).toBeNull();
      expect(b.textContent?.trim()).toBe(m.prrow_fix_ci());
      expect(b.getAttribute("aria-description") ?? "").toContain(m.prrow_tip_resume_body());
      b.click();
      await expect.poll(() => primary(h).textContent?.trim()).toBe(m.prrow_resuming());
      expect(primary(h).getAttribute("aria-busy")).toBe("true");
      expect(replySessionFn).toHaveBeenCalledExactlyOnceWith("sess-A", expect.any(String), {
        resume: true,
      });
      release();
      await expect.poll(() => primary(h).textContent?.trim()).toBe(m.prrow_sent());
      await screen.unmount();
    }
  });

  it("an unshelved idle Claude session with no liveness: Rebase asks the server to resume", async () => {
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: { session: session(), git: behind, status: "idle" },
    });
    const b = primary(h);
    expect(b.getAttribute("aria-disabled")).toBeNull();
    b.click();
    await expect.poll(() => replySessionFn.mock.calls.length).toBe(1);
    expect(replySessionFn.mock.calls[0]).toEqual([
      "sess-A",
      rebaseSteer("main", false),
      { resume: true },
    ]);
  });

  it("agent stopped and not resumable: locked with its reason, nothing sent", async () => {
    for (const [s, liveness] of [
      [session({ status: "done", claudeSessionId: "" }), undefined],
      [session({ status: "running" }), "husk"],
    ] as const) {
      const h = host();
      const screen = await render(PrActionRow, {
        target: h,
        props: { session: s, git: red, status: s.status, liveness },
      });
      const b = primary(h);
      expect(b.getAttribute("aria-disabled")).toBe("true");
      expect(b.getAttribute("aria-description") ?? "").toContain(m.prrow_locked_not_live());
      b.click();
      await new Promise((r) => setTimeout(r, 30));
      expect(replySessionFn).not.toHaveBeenCalled();
      await screen.unmount();
    }
  });

  it("a finished turn (done) with its agent confirmed alive: Rebase is live and steers", async () => {
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: {
        session: session({ status: "done" }),
        git: conflict,
        status: "done",
        liveness: "alive",
      },
    });
    const b = primary(h);
    expect(b.textContent?.trim()).toBe(m.prrow_rebase());
    expect(b.getAttribute("aria-disabled")).toBeNull();
    b.click();
    await expect.poll(() => replySessionFn.mock.calls.length).toBe(1);
    expect(replySessionFn.mock.calls[0]).toEqual(["sess-A", rebaseSteer("main", true)]);
  });

  it("a failed send toasts with Retry and re-enables the button", async () => {
    replySessionFn.mockRejectedValueOnce(new Error("boom"));
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: { session: session(), git: behind, status: "idle" },
    });
    primary(h).click();
    await expect.poll(() => toastsInfo.mock.calls.length).toBe(1);
    const [msg, opts] = toastsInfo.mock.calls[0];
    expect(msg).toBe(m.steerbar_send_failed());
    expect(opts.action?.label).toBe(m.common_retry());
    expect(primary(h).textContent?.trim()).toBe(m.prrow_rebase());
    expect(primary(h).getAttribute("aria-disabled")).toBeNull();
    opts.action.run();
    await expect.poll(() => replySessionFn.mock.calls.length).toBe(2);
  });

  it("Sent ✓ gives way to the git state again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const h = host();
      await render(PrActionRow, {
        target: h,
        props: { session: session(), git: behind, status: "idle" },
      });
      primary(h).click();
      await vi.waitFor(() => expect(primary(h).textContent?.trim()).toBe(m.prrow_sent()));
      vi.advanceTimersByTime(2600);
      await vi.waitFor(() => expect(primary(h).textContent?.trim()).toBe(m.prrow_rebase()));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("PrActionRow — artifact link (#3876)", () => {
  const NEWEST = "https://claude.ai/code/artifact/NewestArtifact0000000002";
  const OLDER = "https://claude.ai/artifact/OlderArtifact00000000001";
  const T0 = Date.now();
  const art = (url: string, updatedAt: number, title: string): SessionArtifact => ({
    url,
    title,
    versions: 3,
    firstSeenAt: updatedAt - 60_000,
    updatedAt,
    toolUseId: null,
  });
  // One valid artifact is the link; a later entry that is no claude.ai artifact never shows.
  // Several valid ones make it the menu trigger (#3877, below).
  const artifacts = [
    art(NEWEST, T0 - 4 * 60_000, "Prüfslot — Desktop, Telefon und Einstellungen"),
    art("javascript:alert(1)", T0, "evil"),
  ];
  const several = [art(OLDER, T0 - 30 * 60_000, "Older draft"), ...artifacts];
  const red: GitState = {
    ...readyGit,
    checks: "failure",
    mergeStateStatus: "unstable",
    jobs: [
      { name: "lint", state: "failure", url: "https://github.com/acme/shepherd/actions/runs/9" },
    ],
  };
  const merged: GitState = { ...readyGit, state: "merged" };

  const link = (h: HTMLElement) => h.querySelector<HTMLAnchorElement>("a.art-link");
  const targets = (h: HTMLElement) => [
    ...row(h)!.querySelectorAll<HTMLElement>(".pr-actions button, .pr-actions a[href]"),
  ];
  const labels = (h: HTMLElement) => targets(h).map((t) => t.textContent?.trim());
  // A token's computed colour, read off a probe element.
  function tokenColor(token: string): string {
    const probe = document.body.appendChild(document.createElement("span"));
    probe.style.color = `var(${token})`;
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }

  afterEach(() => setLocale("en", { reload: false }));

  it("opens the newest artifact in a new tab, left of PR ↗, and is never the amber action", async () => {
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: { session: session({ artifacts }), git: readyGit, status: "idle" },
    });
    const a = link(h)!;
    expect(a, "artifact link present").not.toBeNull();
    expect(a.textContent?.trim()).toBe(m.prrow_artifact_link());
    expect(a.getAttribute("href")).toBe(NEWEST);
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener");
    expect(a.getAttribute("aria-label")).toBe(
      m.prrow_artifact_aria({ title: "Prüfslot — Desktop, Telefon und Einstellungen" }),
    );
    const glyph = a.querySelector<HTMLElement>(".art-glyph")!;
    expect(glyph.getAttribute("aria-hidden")).toBe("true");
    expect(getComputedStyle(glyph).backgroundColor).toBe(tokenColor("--color-blue"));

    expect(labels(h)).toEqual([m.prrow_artifact_link(), m.prrow_pr_link(), "⋯", m.gitrail_merge()]);
    const [artLink, prLink] = targets(h);
    expect(artLink.getBoundingClientRect().right).toBeLessThanOrEqual(
      prLink.getBoundingClientRect().left,
    );

    // Merge stays the one amber action: the link is a plain .gbtn, neutral at rest.
    expect(row(h)!.querySelectorAll(".primary")).toHaveLength(1);
    expect(a.classList.contains("primary")).toBe(false);
    const amber = tokenColor("--color-amber");
    expect(getComputedStyle(a).borderTopColor).not.toBe(amber);
    expect(getComputedStyle(a).color).not.toBe(amber);
  });

  it("merged: before PR ↗; red CI: before Logs ↗", async () => {
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: { session: session({ artifacts }), git: merged, status: "idle" },
    });
    expect(labels(h).slice(0, 2)).toEqual([m.prrow_artifact_link(), m.prrow_pr_link()]);

    const h2 = host();
    await render(PrActionRow, {
      target: h2,
      props: { session: session({ artifacts }), git: red, status: "idle" },
    });
    expect(labels(h2).slice(0, 2)).toEqual([m.prrow_artifact_link(), m.prrow_logs_link()]);
  });

  for (const [name, list] of [
    ["absent", undefined],
    ["empty", []],
    ["no claude.ai artifact", [art("https://evil.example/artifact/x", T0, "x")]],
  ] as const) {
    it(`without an artifact (${name}) the row is unchanged`, async () => {
      const h = host();
      await render(PrActionRow, {
        target: h,
        props: {
          session: session({ artifacts: list ? [...list] : undefined }),
          git: readyGit,
          status: "idle",
        },
      });
      expect(link(h)).toBeNull();
      expect(row(h)!.classList.contains("has-artifact")).toBe(false);
      expect(labels(h)).toEqual([m.prrow_pr_link(), "⋯", m.gitrail_merge()]);
    });
  }

  it("explains itself on hover and keyboard focus; Escape closes it", async () => {
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: { session: session({ artifacts }), git: readyGit, status: "idle" },
    });
    const a = link(h)!;
    const tip = () => document.querySelector<HTMLElement>(".status-tip:popover-open");

    a.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    await expect.poll(tip).not.toBeNull();
    const panel = tip()!;
    expect(panel.querySelector(".tooltip-title")?.textContent).toBe(m.artifactrow_label());
    expect(panel.querySelector(".tooltip-summary")?.textContent).toBe(
      "Prüfslot — Desktop, Telefon und Einstellungen",
    );
    const when = relativeTimeAgo(T0 - 4 * 60_000, clock.current, getLocale());
    const sections = [...panel.querySelectorAll(".tooltip-section")].map((s) => [
      s.querySelector(".tooltip-label")?.textContent,
      s.querySelector(".tooltip-label + span")?.textContent,
    ]);
    expect(sections).toEqual([
      [m.prrow_artifact_tip_status_label(), m.prrow_artifact_tip_status({ n: 3, when })],
      [m.prrow_artifact_tip_open_label(), m.prrow_artifact_tip_open()],
    ]);
    a.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
    await expect.poll(tip).toBeNull();

    await userEvent.tab();
    expect(document.activeElement).toBe(a);
    await expect.poll(tip).not.toBeNull();
    await userEvent.keyboard("{Escape}");
    await expect.poll(tip).toBeNull();
  });

  it("touch: the first tap shows the explanation without opening the artifact", async () => {
    const h = host();
    await render(PrActionRow, {
      target: h,
      props: { session: session({ artifacts }), git: readyGit, status: "idle", touch: true },
    });
    const a = link(h)!;
    // Registered after the row's own listeners: records what they decided, then keeps the test
    // page from following the link.
    const prevented: boolean[] = [];
    a.addEventListener("click", (e) => {
      prevented.push(e.defaultPrevented);
      e.preventDefault();
    });
    a.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch", bubbles: true }));
    a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    expect(prevented).toEqual([true]);
    expect(document.querySelector(".status-tip:popover-open")).not.toBeNull();
  });

  // The session pane as the shell lays it out: `inset` px of shell padding on each side, then the
  // Viewport's 1px border, which clips. Returns the pane the row renders into.
  function pane(width: number, inset = 0): HTMLDivElement {
    const shell = host(width);
    shell.style.paddingInline = `${inset}px`;
    const vp = document.createElement("div");
    vp.style.border = "1px solid";
    vp.style.overflow = "hidden";
    shell.appendChild(vp);
    return vp;
  }
  const middle = (b: DOMRect) => b.top + b.height / 2;
  // Every action target lies inside the row and its label inside the target.
  function expectInside(h: HTMLElement) {
    const box = row(h)!.getBoundingClientRect();
    for (const t of targets(h)) {
      const b = t.getBoundingClientRect();
      const what = t.textContent?.trim();
      expect(b.left, `${what} inside the pane`).toBeGreaterThanOrEqual(box.left - 0.5);
      expect(b.right, `${what} inside the pane`).toBeLessThanOrEqual(box.right + 0.5);
      expect(t.scrollWidth, `${what} label inside, across`).toBeLessThanOrEqual(t.clientWidth);
      expect(t.scrollHeight, `${what} label inside, down`).toBeLessThanOrEqual(t.clientHeight);
    }
  }

  // The docked Assistant leaves the desktop session pane 320px at its drag floor, and less in a
  // narrow window: about 168px at a 900px viewport, 48px at 780px.
  describe("narrow desktop pane", () => {
    beforeEach(() => {
      repoConfig.enabled = { ...repoConfig.enabled, "/repo": true }; // Review ↗ too: the widest set
    });

    const cases = [
      { name: "Merge", session: () => session({ artifacts }), git: readyGit },
      {
        name: "Decommission & update",
        session: () => session({ artifacts, isolated: true }),
        git: merged,
      },
      { name: "Fix CI", session: () => session({ artifacts }), git: red },
      { name: "Merge, Artifacts 2", session: () => session({ artifacts: several }), git: readyGit },
    ];

    for (const width of [48, 168, 320, 480, 900]) {
      for (const c of cases) {
        it(`${width}px pane, ${c.name}: every action stays inside the pane`, async () => {
          const h = pane(width);
          await render(PrActionRow, {
            target: h,
            props: { session: c.session(), git: c.git, status: "idle", liveness: "alive" },
          });
          const ts = targets(h);
          expect(ts[0]!.classList.contains("art-link")).toBe(true);
          expect(ts.at(-1)!.classList.contains("primary"), "main action last").toBe(true);
          expectInside(h);
          if (width < 320) return;
          const r = row(h)!;
          expect(r.scrollWidth, "no horizontal overflow").toBeLessThanOrEqual(r.clientWidth);
          const info = r.querySelector<HTMLElement>(".pr-info")!.getBoundingClientRect();
          expect(info.width, "PR line readable").toBeGreaterThanOrEqual(200);
          if (width === 900) {
            // wide: one line, as without the link
            const main = ts.at(-1)!.getBoundingClientRect();
            expect(Math.abs(middle(info) - middle(main))).toBeLessThanOrEqual(1);
          }
        });
      }
    }
  });

  describe("phone", () => {
    beforeEach(() => {
      repoConfig.enabled = { ...repoConfig.enabled, "/repo": true };
    });
    afterEach(() => document.documentElement.style.removeProperty("--ui-scale"));

    const cases = [
      {
        name: "Merge",
        session: () => session({ artifacts }),
        git: readyGit,
        labels: () => ["⋯", m.prrow_artifact_link(), m.prrow_pr_link(), m.gitrail_merge()],
      },
      {
        name: "Decommission & update",
        session: () => session({ artifacts, isolated: true }),
        git: merged,
        labels: () => [m.prrow_artifact_link(), m.prrow_pr_link(), m.prrow_decommission_update()],
      },
      {
        name: "Fix CI",
        session: () => session({ artifacts }),
        git: red,
        labels: () => ["⋯", m.prrow_artifact_link(), m.prrow_logs_link(), m.prrow_fix_ci()],
      },
    ];

    // Inside the shell's 10px padding and the Viewport's border; iOS larger text caps at 1.5.
    for (const locale of ["en", "de"] as const) {
      for (const width of [320, 360]) {
        for (const scale of [1, 1.5]) {
          for (const c of cases) {
            it(`${locale} ${width}px, text ×${scale}, ${c.name}: one line, main action takes the rest, 44px targets, nothing overflows`, async () => {
              setLocale(locale, { reload: false });
              document.documentElement.style.setProperty("--ui-scale", String(scale));
              await page.viewport(width, 800);
              const h = pane(width, 10);
              await render(PrActionRow, {
                target: h,
                props: {
                  session: c.session(),
                  git: c.git,
                  status: "idle",
                  liveness: "alive",
                  mobile: true,
                  touch: true,
                },
              });
              const r = row(h)!;
              const actions = r.querySelector<HTMLElement>(".pr-actions")!;
              const ts = targets(h);
              expect(ts.map((t) => t.textContent?.trim())).toEqual(c.labels());

              const hit = Number.parseFloat(
                getComputedStyle(document.documentElement).getPropertyValue(
                  "--mobile-actionbar-hit",
                ),
              );
              const rects = ts.map((t) => t.getBoundingClientRect());
              ts.forEach((t, i) => {
                const b = rects[i]!;
                const what = t.textContent?.trim();
                expect(b.width, `${what} width`).toBeGreaterThanOrEqual(hit);
                expect(b.height, `${what} height`).toBeGreaterThanOrEqual(hit);
                expect(
                  Math.abs(middle(b) - middle(rects[0]!)),
                  `${what} on the line`,
                ).toBeLessThanOrEqual(1);
                if (i > 0)
                  expect(b.left, `${what} after its neighbour`).toBeGreaterThanOrEqual(
                    rects[i - 1]!.right,
                  );
              });
              expectInside(h);
              const main = rects.at(-1)!;
              const gap = Number.parseFloat(getComputedStyle(actions).columnGap);
              expect(
                Math.abs(main.left - rects.at(-2)!.right - gap),
                "main follows its neighbour",
              ).toBeLessThanOrEqual(1);
              expect(
                Math.abs(main.right - actions.getBoundingClientRect().right),
                "main takes the rest",
              ).toBeLessThanOrEqual(1);
              expect(actions.scrollWidth, "actions fit").toBeLessThanOrEqual(actions.clientWidth);
              // At ×1.5 on 320px the status line's own label (READY TO MERGE, CI FAILED) is wider
              // than the row, with or without an artifact; this change leaves that line alone.
              if (scale === 1)
                expect(r.scrollWidth, "no horizontal overflow").toBeLessThanOrEqual(r.clientWidth);
            });
          }
        }
      }
    }
  });
});

describe("PrActionRow — several artifacts (#3877)", () => {
  const T0 = Date.now();
  const art = (n: number, partial: Partial<SessionArtifact> = {}): SessionArtifact => ({
    url: `https://claude.ai/artifact/Artifact${String(n).padStart(14, "0")}`,
    title: `Artifact ${n}`,
    versions: n,
    firstSeenAt: T0 - 9e6,
    updatedAt: T0 - (10 - n) * 60_000,
    toolUseId: `toolu_${n}`,
    ...partial,
  });
  const targets = (h: HTMLElement) => [
    ...row(h)!.querySelectorAll<HTMLElement>(".pr-actions button, .pr-actions a[href]"),
  ];
  const labels = (h: HTMLElement) => targets(h).map((t) => t.textContent?.trim());
  function tokenColor(token: string): string {
    const probe = document.body.appendChild(document.createElement("span"));
    probe.style.color = `var(${token})`;
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }

  it("“Artifacts N” opens the menu of every artifact, newest first; Merge stays the one amber action", async () => {
    const h = host();
    const onshowartifact = vi.fn();
    const onhideartifacts = vi.fn();
    const screen = await render(PrActionRow, {
      target: h,
      props: {
        session: session({ artifacts: [art(1), art(3), art(2)] }),
        git: readyGit,
        status: "idle",
        onshowartifact,
        onhideartifacts,
      },
    });
    expect(h.querySelector("a.art-link"), "no single link").toBeNull();
    expect(labels(h)).toEqual([
      `${m.artifactrow_pr_many({ n: 3 })}▴`,
      m.prrow_pr_link(),
      "⋯",
      m.gitrail_merge(),
    ]);
    const trigger = screen.getByRole("button", { name: m.artifactrow_pr_many({ n: 3 }) });
    await expect.element(trigger).toHaveAttribute("aria-haspopup", "menu");
    const btn = trigger.element() as HTMLElement;
    expect(btn.classList.contains("primary")).toBe(false);
    expect(getComputedStyle(btn).color).not.toBe(tokenColor("--color-amber"));
    expect(row(h)!.querySelectorAll(".primary")).toHaveLength(1);

    await trigger.click();
    await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
    const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
    expect(
      [...menu.querySelectorAll(".am-entry")].map((e) => e.getAttribute("aria-label")),
    ).toEqual(["Artifact 3", "Artifact 2", "Artifact 1"]);
    const chat = [
      ...menu.querySelectorAll<HTMLButtonElement>(".am-entry")[0]!.querySelectorAll("button"),
    ].find((b) => b.getAttribute("aria-label") === m.artifactrow_show_in_chat())!;
    chat.click();
    expect(onshowartifact).toHaveBeenCalledWith("toolu_3");
    await expect.poll(() => document.querySelector('[role="menu"]')).toBeNull();

    await trigger.click();
    document.querySelector<HTMLElement>(".am-foot")!.click();
    expect(onhideartifacts).toHaveBeenCalledOnce();
  });

  it("hidden elsewhere while the menu is open: it closes, and Undo never reopens it", async () => {
    const h = host();
    const many = [art(1), art(2)];
    const screen = await render(PrActionRow, {
      target: h,
      props: { session: session({ artifacts: many }), git: readyGit, status: "idle" },
    });
    const trigger = screen.getByRole("button", { name: m.artifactrow_pr_many({ n: 2 }) });
    await trigger.click();
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    const hidden = many.map((a) => ({ ...a, hiddenAt: 9 }));
    await screen.rerender({
      session: session({ artifacts: hidden }),
      git: readyGit,
      status: "idle",
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    await screen.rerender({ session: session({ artifacts: many }), git: readyGit, status: "idle" });
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it("one artifact: the link stays, and ⋯ carries Show in Chat and Hide", async () => {
    const h = host();
    const onshowartifact = vi.fn();
    const onhideartifacts = vi.fn();
    const screen = await render(PrActionRow, {
      target: h,
      props: {
        session: session({ artifacts: [art(5)] }),
        git: readyGit,
        status: "idle",
        onshowartifact,
        onhideartifacts,
      },
    });
    expect(h.querySelector("a.art-link")).not.toBeNull();
    await screen.getByRole("button", { name: m.prrow_more_aria() }).click();
    const items = () => [
      ...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]'),
    ];
    const texts = items().map((i) => i.textContent?.trim());
    expect(texts).toContain(m.artifactrow_pr_menu_show());
    expect(texts).toContain(m.artifactrow_pr_menu_hide());
    items()
      .find((i) => i.textContent?.trim() === m.artifactrow_pr_menu_show())!
      .click();
    expect(onshowartifact).toHaveBeenCalledWith("toolu_5");
    await screen.getByRole("button", { name: m.prrow_more_aria() }).click();
    items()
      .find((i) => i.textContent?.trim() === m.artifactrow_pr_menu_hide())!
      .click();
    expect(onhideartifacts).toHaveBeenCalledOnce();
  });

  it("one artifact: ⋯ navigates by arrow keys without the dashboard switching sessions", async () => {
    const reached: string[] = [];
    const dashboard = (e: KeyboardEvent) => reached.push(e.key);
    window.addEventListener("keydown", dashboard);
    try {
      const h = host();
      const screen = await render(PrActionRow, {
        target: h,
        props: {
          session: session({ artifacts: [art(5)] }),
          git: readyGit,
          status: "idle",
          onshowartifact: () => {},
          onhideartifacts: () => {},
        },
      });
      await screen.getByRole("button", { name: m.prrow_more_aria() }).click();
      const items = [...document.querySelectorAll<HTMLElement>('[role="menu"] .pm-item')];
      await expect.poll(() => document.activeElement).toBe(items[0]);
      reached.length = 0; // the click's own keys, if any, are not the menu's
      await userEvent.keyboard("{End}");
      expect(document.activeElement?.textContent?.trim()).toBe(m.artifactrow_pr_menu_hide());
      await userEvent.keyboard("{ArrowUp}");
      expect(document.activeElement?.textContent?.trim()).toBe(m.artifactrow_pr_menu_show());
      await userEvent.keyboard("{ArrowDown}");
      expect(document.activeElement?.textContent?.trim()).toBe(m.artifactrow_pr_menu_hide());
      expect(reached).toEqual([]);
      expect(document.querySelector('[role="menu"]')).not.toBeNull();
    } finally {
      window.removeEventListener("keydown", dashboard);
    }
  });

  it("hidden for this session: no artifact control and no artifact items", async () => {
    const h = host();
    const screen = await render(PrActionRow, {
      target: h,
      props: {
        session: session({ artifacts: [art(1, { hiddenAt: 5 }), art(2, { hiddenAt: 5 })] }),
        git: readyGit,
        status: "idle",
        onshowartifact: () => {},
        onhideartifacts: () => {},
      },
    });
    expect(row(h)!.querySelector(".art-link")).toBeNull();
    expect(row(h)!.classList.contains("has-artifact")).toBe(false);
    await screen.getByRole("button", { name: m.prrow_more_aria() }).click();
    const texts = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((i) =>
      i.textContent?.trim(),
    );
    expect(texts).not.toContain(m.artifactrow_pr_menu_show());
  });
});
