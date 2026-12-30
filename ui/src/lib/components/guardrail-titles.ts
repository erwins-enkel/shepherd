import type { GuardrailId } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import type { ScoreBand } from "./readiness-view";

// id → translated chrome. Explicit exhaustive map (not dynamic m[`…${id}`]) so the
// strings stay statically analysable for the i18n parity gate and svelte-check.
const GUARDRAIL_TITLE: Record<GuardrailId, () => string> = {
  pre_push_ci: m.readiness_g_pre_push_ci_title,
  git_hooks: m.readiness_g_git_hooks_title,
  type_checker: m.readiness_g_type_checker_title,
  ts_strict: m.readiness_g_ts_strict_title,
  linter: m.readiness_g_linter_title,
  lint_strictness: m.readiness_g_lint_strictness_title,
  formatter: m.readiness_g_formatter_title,
  test_runner: m.readiness_g_test_runner_title,
  agent_instructions: m.readiness_g_agent_instructions_title,
  ci: m.readiness_g_ci_title,
  dependency_automation: m.readiness_g_dependency_automation_title,
  dependency_vuln_scan: m.readiness_g_dependency_vuln_scan_title,
  lint_staged: m.readiness_g_lint_staged_title,
  commit_lint: m.readiness_g_commit_lint_title,
  dead_code_audit: m.readiness_g_dead_code_audit_title,
  issue_templates: m.readiness_g_issue_templates_title,
  env_schema: m.readiness_g_env_schema_title,
  swallowed_errors: m.readiness_g_swallowed_errors_title,
  check_entrypoint: m.readiness_g_check_entrypoint_title,
  protected_paths: m.readiness_g_protected_paths_title,
  verify_skill: m.readiness_g_verify_skill_title,
  review_md: m.readiness_g_review_md_title,
  secret_read_deny: m.readiness_g_secret_read_deny_title,
  light_pre_push: m.readiness_g_light_pre_push_title,
  pr_supersede: m.readiness_g_pr_supersede_title,
};
export const guardrailTitle = (id: GuardrailId): string => GUARDRAIL_TITLE[id]();

export function bandLabel(band: ScoreBand): string {
  switch (band) {
    case "low":
      return m.readiness_band_low();
    case "fair":
      return m.readiness_band_fair();
    case "good":
      return m.readiness_band_good();
    case "strong":
      return m.readiness_band_strong();
  }
}
