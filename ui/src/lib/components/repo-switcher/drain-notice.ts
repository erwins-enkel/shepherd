import type { DrainStatus, RepoEntry, Session } from "#lib/types.js";
import { qualifiedDesig } from "#lib/remote-sessions.js";
import { m } from "#lib/paraglide/messages.js";
import type { RepoSettingsSection } from "../repo-settings/sections";

export interface ClaimTarget {
  repoPath: string;
  issue?: number;
}

export type DrainDestination =
  | { kind: "claims"; issue?: number }
  | { kind: "backlog"; epic?: number }
  | { kind: "session"; id: string }
  | { kind: "review"; child: number; pr?: number }
  | { kind: "repo"; repoPath: string; section: RepoSettingsSection; field: string }
  | { kind: "settings"; tab: "machines" | "session" | "diagnose" };

const settingsTabByReason = new Map<string, "machines" | "session" | "diagnose">([
  ["credits", "session"],
  ["memory_pressure", "diagnose"],
  ["sandbox_backend_unavailable", "diagnose"],
  ["sandbox_egress_unavailable", "diagnose"],
  ["remote_leitrechner", "machines"],
  ["leitrechner_unreachable", "machines"],
  ["machine_offline", "machines"],
  ["machine_unfit", "machines"],
  ["no_suitable_machine", "machines"],
  ["machine_stacked", "machines"],
]);

const epicReasons = new Set([
  "epic_base_unavailable",
  "epic_base_stale",
  "epic_base_conflict",
  "epic_predecessor_unlanded",
  "epic_unreadable",
]);

function reviewDestination(
  d: DrainStatus,
  detail: string,
  sessions: readonly Session[],
  remote: readonly Session[],
): DrainDestination {
  const match = /(?:^| · )#(\d+) · PR #(\d+)$/.exec(detail);
  if (match) return { kind: "review", child: Number(match[1]), pr: Number(match[2]) };
  const candidates = detail.includes(" · ")
    ? remote.filter((s) => qualifiedDesig(s) === detail)
    : sessions.filter((s) => s.repoPath === d.repoPath && s.desig === detail);
  if (candidates.length === 1) return { kind: "session", id: candidates[0].id };
  const holders = d.runSummary?.slots.holders.filter((s) => s.host && qualifiedDesig(s) === detail);
  if (holders?.length === 1 && holders[0].issueNumber)
    return { kind: "review", child: holders[0].issueNumber };
  return { kind: "backlog" };
}

export function drainDestination(
  d: DrainStatus,
  sessions: readonly Session[],
  remote: readonly Session[],
  repos: readonly RepoEntry[],
): DrainDestination {
  const backlog = { kind: "backlog" } as const;
  const detail = d.detail ?? "";
  const repo = (
    section: RepoSettingsSection,
    field: string,
    repoPath = d.repoPath,
  ): DrainDestination => ({ kind: "repo", repoPath, section, field });
  const reason = d.reason ?? "";
  if (epicReasons.has(reason)) return { kind: "backlog", epic: d.epicParent ?? undefined };
  if (["blocked", "changes_requested", "error"].includes(reason))
    return reviewDestination(d, detail, sessions, remote);
  const tab = settingsTabByReason.get(reason);
  if (tab) return { kind: "settings", tab };
  switch (d.reason) {
    case "claim_check_failed":
    case "orphaned_claims":
      return { kind: "claims" };
    case "epic_claim_orphaned":
      return { kind: "claims", issue: Number(detail) || undefined };
    case "usage":
      return repo("start", "usageCeilingPct");
    case "config_refresh_failed":
      return repo("autonomy", "leitrechner");
    case "target_repo_drain_off": {
      const targets = repos.filter(
        (r) =>
          r.path === detail ||
          r.realPath === detail ||
          r.remoteSlug?.toLowerCase() === detail.toLowerCase(),
      );
      return targets.length === 1
        ? repo("start", "autoDrainEnabled", targets[0].realPath)
        : backlog;
    }
    case "sandbox_interactive":
    case "sandbox_provider_unconfined":
      // Cross-repo tickets can target any registered checkout. With one checkout the
      // execution repo is unambiguous; otherwise the hold only identifies its CLI/profile.
      if (repos.length === 1 && [repos[0].path, repos[0].realPath].includes(d.repoPath))
        return repo("agent", "sandboxProfile");
      return { kind: "settings", tab: "diagnose" };
    default:
      return backlog;
  }
}

export function noticeAction(target: DrainDestination): string {
  switch (target.kind) {
    case "claims":
      return m.notice_open_claims();
    case "backlog":
      return target.epic ? m.notice_open_epic({ number: target.epic }) : m.notice_open_backlog();
    case "session":
      return m.notice_open_session();
    case "review":
      return m.notice_open_backlog();
    case "repo":
      return m.reposettings_menu_open();
    case "settings":
      return target.tab === "machines"
        ? m.settings_tab_machines()
        : target.tab === "session"
          ? m.settings_extra_credits_ceiling_title()
          : m.settings_tab_diagnose();
  }
}

export function noticeHelp(d: DrainStatus, target: DrainDestination): string {
  switch (d.reason) {
    case "claim_check_failed":
      return m.notice_claim_failed();
    case "orphaned_claims":
    case "epic_claim_orphaned":
      return m.drain_claims_summary();
    case "epic_base_stale":
      return m.notice_stale();
    case "config_refresh_failed":
      return m.automation_layers_refresh_failed();
    case "remote_leitrechner":
      return m.automation_layers_remote();
    case "leitrechner_unreachable":
      return m.automation_layers_offline();
    case "bootstrap_incomplete":
      return m.notice_bootstrap();
    case "credits":
      return m.settings_extra_credits_ceiling_hint();
    case "usage":
      return m.notice_usage();
    case "target_repo_drain_off":
      return m.notice_target_repo();
    case "memory_pressure":
      return m.notice_memory();
    default:
      if (target.kind === "repo" && target.section === "agent") return m.notice_sandbox_profile();
      if (target.kind === "settings")
        return target.tab === "machines" ? m.notice_machine() : m.notice_sandbox();
      if (target.kind === "session" || target.kind === "review") return m.notice_review();
      return d.epicParent ? m.notice_epic() : m.notice_backlog();
  }
}
