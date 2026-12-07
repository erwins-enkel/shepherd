import { m } from "#lib/paraglide/messages.js";
import { repoConfig } from "#lib/reviews.svelte.js";
import { epicAutoFix } from "#lib/epic-auto-fix.svelte.js";
import { repoSettingsWindow } from "#lib/repo-settings-window.svelte.js";
import { effectiveRepoProvider } from "#lib/repo-cli.js";
import { repoShortStatus } from "./sections";

// A repo's short status under "Repo settings …" in the repo tab's and the session row's context
// menus (#3445): level · CLI · merge mode, then one line per hint the window shows on top — in
// its words, from the same inputs, so menu and window never disagree.

/** Keep the status's inputs loaded and live while a menu shows them. Call from a component's
 *  script; `repoPath` returning undefined tracks nothing. */
export function trackRepoMenuStatus(repoPath: () => string | undefined): void {
  $effect(() => {
    const path = repoPath();
    if (path) void repoConfig.ensure(path);
  });
  $effect(() => {
    const path = repoPath();
    if (path) return epicAutoFix.watch(path, repoSettingsWindow.drainFor(path));
  });
}

/** The status line ("" until the repo's config has loaded) and the hints, in the window's order:
 *  AutomationNoPrCiHold, then RepoEpicHaltHint. Reactive when read inside a `$derived`. */
export function repoMenuStatus(
  repoPath: string,
  noPrCiPayload = false,
): { line: string; hints: string[] } {
  const line = repoConfig.isConfigLoaded(repoPath)
    ? repoShortStatus({
        cli: effectiveRepoProvider(
          repoConfig.agentProviderFor(repoPath),
          repoSettingsWindow.globals()?.defaultAgentProvider ?? "claude",
        ),
        lightweight: repoConfig.repoModeFor(repoPath) === "lightweight",
        flags: repoConfig.flags(repoPath),
      })
    : "";
  const hints = [
    repoConfig.noPrCiHeld(repoPath, noPrCiPayload) ? m.repo_chip_no_pr_ci() : "",
    epicAutoFix.repoHalts(repoPath) > 0 ? m.reposettings_menu_halt_sandbox() : "",
  ].filter(Boolean);
  return { line, hints };
}
