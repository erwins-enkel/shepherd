import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../../app.css";
import { m } from "#lib/paraglide/messages.js";
import type { StatsImportReport, StatsImportResult, StatsImportSnapshot } from "#lib/types.js";
import StatsImportDialog from "./StatsImportDialog.svelte";
import StatsImportRow from "./StatsImportRow.svelte";

const idle: StatsImportSnapshot = { offer: null, running: null, last: null };
const offer = { certain: true, backupsFrom: "2026-05-31", statsFrom: "2026-07-03" };
const repo = (repoPath: string, counted = false) => ({
  repoPath,
  rows: 3,
  from: "2026-05-02",
  to: "2026-05-20",
  counted,
});
const report = (over: Partial<StatsImportReport> = {}): StatsImportReport => ({
  months: [{ month: "2026-05", metric: "merged", before: 0, after: 4, entries: 2 }],
  recovered: 2,
  lateMetrics: [{ family: "first_ci", from: "2026-05-10" }],
  firstDay: "2026-05-01",
  gaps: [{ table: "signals", from: "2026-05-21", to: "2026-05-28" }],
  unknownRepos: [],
  knownRepos: ["/repos/alpha", "/repos/beta"],
  ...over,
});
const done = (id: string, kind: "preview" | "import", r = report()): StatsImportResult => ({
  id,
  kind,
  status: "done",
  report: r,
});

/** Serves GETs from `states`, the last one for good; records the POSTs. */
function serve(...states: (StatsImportSnapshot | number)[]) {
  const posts: { url: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
      return new Response("{}", { status: 202 });
    }
    const next = states.length > 1 ? states.shift()! : states[0]!;
    return typeof next === "number"
      ? new Response(`{"error":"disk on fire"}`, { status: next })
      : new Response(JSON.stringify(next));
  });
  return posts;
}
const open = () =>
  render(StatsImportDialog, { props: { onclose: vi.fn<() => void>(), pollMs: 5 } });
const importButton = () => page.getByRole("button", { name: m.statsimport_import(), exact: true });

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("StatsImportDialog", () => {
  it("previews on opening, imports only on the second click", async () => {
    const posts = serve(
      { ...idle, offer },
      { offer, running: "preview", last: null },
      { offer, running: null, last: done("p1", "preview") },
      { ...idle, last: done("i1", "import") },
    );
    open();
    await expect.element(page.getByText(m.statsimport_found())).toBeInTheDocument();
    await expect.element(page.getByText("+4")).toBeInTheDocument();
    // Late metric and gap are part of the preview.
    await expect.element(page.getByText(m.statsimport_coverage_heading())).toBeInTheDocument();
    expect(page.getByRole("listitem").elements()).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 50));
    expect(posts.map((p) => p.url)).toEqual(["/api/stats-import/preview"]);

    await importButton().click();
    await expect.element(page.getByText(m.statsimport_done())).toBeInTheDocument();
    expect(posts[1]).toEqual({
      url: "/api/stats-import/import",
      body: { previewId: "p1", repos: {} },
    });
    expect(importButton().elements()).toHaveLength(0);
  });

  it("wants an answer for every repo that can still be mapped", async () => {
    const unknownRepos = [repo("/repos/a"), repo("/repos/b"), repo("/repos/c", true)];
    const posts = serve({ ...idle, last: done("p1", "preview", report({ unknownRepos })) });
    open();
    const answer = (path: string) =>
      page.getByRole("combobox", { name: m.statsimport_repo_answer({ repo: path }) });
    await expect.element(importButton()).toBeDisabled();
    await expect.element(page.getByText(m.statsimport_repo_counted())).toBeInTheDocument();
    expect(answer("/repos/c").elements()).toHaveLength(0);
    await answer("/repos/a").selectOptions("/repos/beta");
    await expect.element(importButton()).toBeDisabled();
    await answer("/repos/b").selectOptions(m.statsimport_repo_deleted());
    await importButton().click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]!.body).toEqual({
      previewId: "p1",
      repos: { "/repos/a": "/repos/beta", "/repos/b": null },
    });
  });

  it("asks again when the chosen new path turns out to be renamed itself", async () => {
    const unknownRepos = [repo("/repos/a"), repo("/repos/b")];
    const knownRepos = ["/repos/alpha", "/repos/b"];
    const posts = serve({
      ...idle,
      last: done("p1", "preview", report({ unknownRepos, knownRepos })),
    });
    open();
    const answer = (path: string) =>
      page.getByRole("combobox", { name: m.statsimport_repo_answer({ repo: path }) });
    await answer("/repos/a").selectOptions("/repos/b");
    await answer("/repos/b").selectOptions("/repos/alpha");
    await expect.element(answer("/repos/a")).toHaveDisplayValue(m.statsimport_repo_choose());
    await expect.element(importButton()).toBeDisabled();
    await answer("/repos/a").selectOptions("/repos/alpha");
    await importButton().click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]!.body).toMatchObject({
      repos: { "/repos/a": "/repos/alpha", "/repos/b": "/repos/alpha" },
    });
  });

  it("says so when there is nothing to add", async () => {
    serve({ ...idle, last: done("p1", "preview", report({ months: [], recovered: 0 })) });
    open();
    await expect.element(page.getByText(m.statsimport_nothing())).toBeInTheDocument();
    expect(importButton().elements()).toHaveLength(0);
  });

  it("previews again when older backups turned up after an empty preview", async () => {
    const empty = done("p1", "preview", report({ months: [], recovered: 0 }));
    const posts = serve(
      { offer, running: null, last: empty },
      { offer, running: null, last: done("p2", "preview") },
    );
    open();
    await expect.element(page.getByText(m.statsimport_found())).toBeInTheDocument();
    expect(posts.map((p) => p.url)).toEqual(["/api/stats-import/preview"]);
  });

  it("shows a failed run with its reason, never as nothing to add", async () => {
    for (const [kind, reason, text, why] of [
      ["preview", "killed", m.statsimport_failed_preview(), m.statsimport_reason_killed()],
      ["import", "changed", m.statsimport_failed_import(), m.statsimport_reason_changed()],
      ["import", "timeout", m.statsimport_unsure_import(), m.statsimport_reason_timeout()],
    ] as const) {
      serve({
        offer,
        running: null,
        last: { id: "x", kind, status: "failed", reason, detail: "D" },
      });
      const view = await open();
      const alert = page.getByRole("alert");
      await expect.element(alert.getByText(text)).toBeInTheDocument();
      await expect.element(alert.getByText(why)).toBeInTheDocument();
      await expect.element(page.getByText("D", { exact: true })).toBeInTheDocument();
      expect(page.getByText(m.statsimport_nothing()).elements()).toHaveLength(0);
      await expect
        .element(page.getByRole("button", { name: m.statsimport_again() }))
        .toBeInTheDocument();
      await view.unmount();
    }
  });

  it("keeps trying while the server is away, and reports a run a restart cut off", async () => {
    serve({ offer, running: "import", last: done("p1", "preview") }, 502, 502, {
      ...idle,
      offer,
    });
    open();
    await expect.element(page.getByText(m.statsimport_interrupted())).toBeInTheDocument();
  });
});

describe("StatsImportRow", () => {
  it("shows nothing without an offer", async () => {
    serve(idle);
    render(StatsImportRow);
    await new Promise((r) => setTimeout(r, 50));
    expect(page.getByText(m.statsimport_title()).elements()).toHaveLength(0);
  });

  it("offers the preview whether or not the Wrapped prompt was dismissed", async () => {
    localStorage.setItem("shepherd:wrapped-dismissed:2026", "1");
    serve({ ...idle, offer, last: done("p1", "preview") });
    render(StatsImportRow);
    await page.getByRole("button", { name: m.statsimport_open() }).click();
    await expect
      .element(page.getByRole("dialog", { name: m.statsimport_title() }))
      .toBeInTheDocument();
    localStorage.clear();
  });

  it("shows a failed check as an error, not as no offer", async () => {
    serve(500);
    render(StatsImportRow);
    await expect.element(page.getByText(/disk on fire/)).toBeInTheDocument();
  });
});
