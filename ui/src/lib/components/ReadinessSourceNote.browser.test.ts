import { expect, it } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../app.css";
import { m } from "#lib/paraglide/messages.js";
import type { ScanSource } from "#lib/types.js";
import ReadinessSourceNote from "./ReadinessSourceNote.svelte";

const at = { ref: "origin/dev", sha: "396cdf8" };
const remote = { kind: "remote", branch: "dev", sha: "396cdf8112233" } as const;
const cases: [string, ScanSource, string, boolean][] = [
  ["fresh remote", { ...remote, refreshed: true }, m.readiness_source_remote(at), false],
  ["unreachable remote", { ...remote, refreshed: false }, m.readiness_source_stale(at), true],
  ["no remote", { kind: "checkout", reason: "no_remote" }, m.readiness_source_local(), false],
  [
    "no default branch",
    { kind: "checkout", reason: "unresolved" },
    m.readiness_source_unresolved(),
    true,
  ],
];

it.each(cases)("%s", async (_name, source, text, warns) => {
  render(ReadinessSourceNote, { source });
  await expect.element(page.getByText(text)).toBeVisible();
  expect(page.getByRole("status").elements()).toHaveLength(warns ? 1 : 0);
});
