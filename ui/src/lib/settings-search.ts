import { m } from "#lib/paraglide/messages.js";

export const SETTINGS_SECTION_IDS = [
  "workspace",
  "codingAgents",
  "steers",
  "plugins",
  "session",
  "schedules",
  "decisionModel",
  "assistant",
  "notifications",
  "device",
  "access",
  "machines",
  "update",
  "resources",
  "diagnose",
] as const;
export type SettingsSectionId = (typeof SETTINGS_SECTION_IDS)[number];

/** Rail/list glyphs are plain unicode (no icon library) per the design handoff. */
export const SECTION_GLYPHS: Record<SettingsSectionId, string> = {
  workspace: "▦",
  codingAgents: "⌁",
  steers: "⇥",
  plugins: "✦",
  session: "⌖",
  // U+25F7, same Geometric Shapes block as ▦/◫/◈ — a quartered circle reads as a clock face.
  schedules: "◷",
  // U+25D0, same Geometric Shapes block as ▦/◫/◈ — a half-filled circle for a yes/no judgement.
  // NOT ◇, the issue's pick: the Assistant section already wears it.
  decisionModel: "◐",
  // U+25C7, same Geometric Shapes block as ▦/◫/◈ — a hollow diamond, the assistant's ✦ cousin.
  assistant: "◇",
  // Same Geometric Shapes block as ▦/◫/◈, so it shares their font coverage.
  notifications: "◎",
  device: "◫",
  // NOT ⚿ (U+26BF SQUARED KEY), the obvious pick: it lives only in Noto Sans Symbols 2, which
  // macOS and Windows don't ship — it would render as tofu, or from a different family than its
  // siblings. ◈ has the same font coverage as ▦/◫, so the rail stays one typeface.
  access: "◈",
  // U+25A3, same Geometric Shapes block as ▦/◫/◈ — a framed square reads as a screen.
  machines: "▣",
  // U+25B2, same Geometric Shapes block as ▦/◫/◈ — an upward triangle reads as "update".
  update: "▲",
  resources: "◴",
  diagnose: "⚠",
};

/** State mark of a nested entry. */
export type SettingsNavState = "on" | "off" | "warn" | "error";

/** An entry nested under a section: one plugin under Plugins. */
export interface SettingsChildNav {
  id: string;
  label: string;
  state: SettingsNavState | null;
  /** `state` in words, for assistive tech ("" = no state). */
  stateLabel: string;
  matchCount: number;
}

/** One nav entry as SettingsShell renders it — metadata only, never content. */
export interface SettingsSectionNav {
  id: SettingsSectionId;
  glyph: string;
  label: string;
  /** Current-value summary shown on the mobile section list ("" = none). */
  summary: string;
  /** A fixed line beside the section title, e.g. the provider behind it ("" = none). */
  subtitle?: string;
  /** Rows matching the active search query (rail badge + header count). */
  matchCount: number;
  /** Active diagnostics issues (red rail dot / mobile ISSUE chip). */
  alertCount: number;
  /** Pages below this section, listed in the rail while it is open or when they match. */
  children?: SettingsChildNav[];
}

/** How many rows match the query — a row is one `[title, description?]` entry. */
export function matchCount(rows: string[][], query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  return rows.filter((row) => row.some((t) => t.toLowerCase().includes(q))).length;
}

export const ROLE_BASES = ["planner", "critic", "docAgent", "recap", "namer", "autopilot"] as const;
export type RoleBase = (typeof ROLE_BASES)[number];

export function roleTitle(role: RoleBase): string {
  switch (role) {
    case "planner":
      return m.settings_role_model_planner_title();
    case "critic":
      return m.settings_role_model_critic_title();
    case "docAgent":
      return m.settings_role_model_docagent_title();
    case "recap":
      return m.settings_role_model_recap_title();
    case "namer":
      return m.settings_role_model_namer_title();
    case "autopilot":
      return m.settings_role_model_autopilot_title();
  }
}

export function roleHint(role: RoleBase): string {
  switch (role) {
    case "planner":
      return m.settings_role_model_planner_hint();
    case "critic":
      return m.settings_role_model_critic_hint();
    case "docAgent":
      return m.settings_role_model_docagent_hint();
    case "recap":
      return m.settings_role_model_recap_hint();
    case "namer":
      return m.settings_role_model_namer_hint();
    case "autopilot":
      return m.settings_role_model_autopilot_hint();
  }
}

/** The Coding CLI section's rows by group. The panel derives the Agent
 *  environments group's count ("N settings") and search auto-expand from this,
 *  and the shell's rail badge counts flatten it — one source, so copy edits
 *  can't drift the counts away from what actually highlights. */
export function codingCliRows(): {
  defaults: string[][];
  engines: string[][];
  quickStarts: string[][];
  roles: string[][];
} {
  return {
    defaults: [
      [m.settings_default_agent_provider_title(), m.settings_default_cli_desc()],
      [m.settings_default_effort_title(), m.settings_default_effort_hint()],
      [m.settings_execution_effort_title(), m.settings_execution_effort_hint()],
      [m.settings_operator_language_title(), m.settings_operator_language_hint()],
      [m.settings_upnext_skip_cli_picker_label(), m.settings_upnext_skip_cli_picker_hint()],
      [m.settings_repo_run_defaults_title(), m.settings_repo_run_defaults_hint()],
    ],
    engines: [
      [m.settings_engine_defaults_title(), m.settings_engine_defaults_hint()],
      [
        m.settings_cli_claude(),
        m.settings_engine_model_label(),
        m.settings_engine_effort_label(),
        m.settings_auth_mode_title(),
        m.settings_auth_mode_hint(),
      ],
      [
        m.settings_cli_codex(),
        m.settings_engine_model_label(),
        m.settings_engine_effort_label(),
        m.settings_cli_codex_auth_title(),
        m.settings_cli_codex_auth_hint(),
        m.codex_speed_default_label(),
      ],
      [m.settings_engine_defaults_precedence()],
    ],
    quickStarts: [
      [m.settings_quick_start_title(), m.settings_quick_start_hint()],
      [m.settings_cli_claude(), m.settings_engine_model_label(), m.settings_engine_effort_label()],
      [m.settings_cli_codex(), m.settings_engine_model_label(), m.settings_engine_effort_label()],
    ],
    roles: ROLE_BASES.map((r) => [roleTitle(r), roleHint(r)]),
  };
}

/** Live values for the Session section's parameterized descriptions, so the
 *  index matches the exact text the pane renders. The defaults mirror the
 *  server seeds and only apply before the settings payload lands. */
export interface SessionRowsCtx {
  retentionDays?: number;
  retentionKeep?: number;
  prReviewCyclesMin?: number;
  prReviewCyclesMax?: number;
  planReviewCyclesMin?: number;
  planReviewCyclesMax?: number;
}

/** The Session section's rows — titles + descriptions, with parameterized
 *  hints rendered from the live values the pane itself shows. */
function sessionRows(ctx: SessionRowsCtx): string[][] {
  return [
    [m.settings_remote_control_title(), m.settings_remote_control_hint()],
    [
      m.settings_housekeeping_title(),
      m.settings_housekeeping_hint({
        days: ctx.retentionDays ?? 30,
        count: ctx.retentionKeep ?? 250,
      }),
    ],
    [m.settings_auto_revive_title(), m.settings_auto_revive_hint()],
    [m.settings_egress_standard_title(), m.settings_egress_standard_hint()],
    [m.settings_egress_standard_default_title(), m.settings_egress_standard_default_hint()],
    [m.settings_egress_muted_title(), m.settings_egress_muted_hint()],
    [
      m.settings_pr_review_cycles_title(),
      m.settings_pr_review_cycles_hint({
        min: ctx.prReviewCyclesMin ?? 1,
        max: ctx.prReviewCyclesMax ?? 8,
      }),
    ],
    [
      m.settings_plan_review_cycles_title(),
      m.settings_plan_review_cycles_hint({
        min: ctx.planReviewCyclesMin ?? 1,
        max: ctx.planReviewCyclesMax ?? 12,
      }),
    ],
    [m.restart_title(), m.restart_settings_hint()],
    [m.settings_logout_title(), m.settings_logout_hint()],
    [m.settings_extra_credits_ceiling_title(), m.settings_extra_credits_ceiling_hint()],
    [m.settings_usage_hold_enabled_label(), m.settings_usage_hold_hint()],
    [m.settings_usage_hold_pct_label(), m.settings_usage_hold_pct_hint()],
    [m.settings_usage_downgrade_enabled_label(), m.settings_usage_downgrade_hint()],
    [m.settings_usage_downgrade_pct_label(), m.settings_usage_downgrade_pct_hint()],
    [m.settings_usage_downgrade_model_label(), m.settings_usage_downgrade_model_hint()],
    [m.settings_tui_fullscreen_label(), m.settings_tui_fullscreen_hint()],
    [m.settings_attended_superpowers_label(), m.settings_attended_superpowers_hint()],
  ];
}

/** The Decision model section's rows by group (#3071). The panel derives the Advanced group's
 *  count and search auto-expand from `advanced`, and the shell's rail badge counts all of them —
 *  one source, as for the Coding CLI groups. Every row names JEV or TypeSafe AI somewhere, so a
 *  search for the product finds the section; the stop classifier's description says "judge",
 *  the name the docs and env vars use. */
export function decisionModelRows(): {
  connection: string[][];
  advanced: string[][];
  uses: string[][];
} {
  return {
    connection: [
      [m.settings_dm_key_title(), m.settings_dm_key_hint()],
      [m.settings_judge_daily_usd_label(), m.settings_judge_daily_usd_hint()],
    ],
    advanced: [
      [m.settings_dm_model_title(), m.settings_dm_model_hint()],
      [m.settings_dm_base_url_title(), m.settings_dm_base_url_hint()],
      [m.settings_dm_timeout_title(), m.settings_dm_timeout_hint()],
    ],
    // Both hint variants per feature: the row renders whichever matches the current state, and a
    // row counts once however many of its strings hit — so it stays findable either way.
    uses: [
      [
        m.settings_judge_enabled_label(),
        m.settings_judge_enabled_hint(),
        m.settings_judge_no_key_hint(),
      ],
      [
        m.settings_up_next_readiness_label(),
        m.settings_up_next_readiness_hint(),
        m.settings_up_next_readiness_no_key_hint(),
      ],
      [m.settings_dm_rides_along()],
      [
        m.settings_block_judge_label(),
        m.settings_block_judge_hint(),
        m.settings_block_judge_no_key_hint(),
      ],
    ],
  };
}

/** The Entire group's rows (#4763); the block opens itself when one matches the search. */
export function entireRows(): string[][] {
  return [
    [m.settings_entire_title(), m.settings_entire_intro()],
    [m.settings_entire_secret_label(), m.settings_entire_git_title()],
  ];
}

/** Searchable rows per section. Rebuilt sections (Coding CLI, Session) list
 *  every row; sections whose panels keep bespoke internals (workspace,
 *  plugins, device, diagnostics) contribute their primary labels only — a
 *  documented boundary of the label-level search there. */
export function sectionSearchRows(ctx: {
  session?: SessionRowsCtx;
}): Record<SettingsSectionId, string[][]> {
  const cli = codingCliRows();
  const dm = decisionModelRows();
  return {
    workspace: [
      [m.settings_tab_workspace()],
      [m.settings_current_root_label()],
      [m.settings_use_folder()],
      [m.settings_warm_repo_days_title(), m.settings_warm_repo_days_hint()],
      [m.settings_house_stack_title(), m.settings_house_stack_hint()],
      [m.settings_issue_filter_title(), m.settings_issue_filter_summary()],
      [m.upnext_filter_scope_heading(), m.settings_issue_filter_scope_desc()],
      [m.upnext_filter_forks_heading(), m.settings_issue_filter_forks_desc()],
      [m.upnext_filter_labels_heading(), m.settings_issue_filter_labels_desc()],
      [m.settings_repo_overrides_title(), m.settings_repo_overrides_summary()],
      ...entireRows(),
    ],
    codingAgents: [
      [m.settings_tab_coding_agents()],
      ...cli.defaults,
      ...cli.engines,
      ...cli.quickStarts,
      ...cli.roles,
    ],
    steers: [[m.settings_tab_steers()], [m.steerseditor_title(), m.steerseditor_hint()]],
    plugins: [[m.settings_tab_plugins()], [m.plugins_check_updates()]],
    session: [[m.settings_tab_session()], ...sessionRows(ctx.session ?? {})],
    schedules: [
      [m.settings_tab_schedules(), m.settings_schedules_intro()],
      [m.settings_schedules_filter_label(), m.settings_schedules_filter_all()],
    ],
    decisionModel: [
      [m.settings_tab_decision_model(), m.settings_dm_provider()],
      ...dm.connection,
      ...dm.advanced,
      ...dm.uses,
    ],
    assistant: [
      [m.settings_assistant_runtime_enabled(), m.settings_assistant_runtime_intro()],
      [m.settings_assistant_runtime_provider(), "Claude Codex"],
      [
        m.settings_assistant_runtime_model({ provider: "Claude" }),
        m.settings_assistant_runtime_effort({ provider: "Claude" }),
      ],
      [
        m.settings_assistant_runtime_model({ provider: "Codex" }),
        m.settings_assistant_runtime_effort({ provider: "Codex" }),
      ],
      [m.settings_assistant_runtime_fallback(), m.settings_assistant_runtime_fallback_hint()],
      [m.settings_assistant_runtime_switch(), m.settings_assistant_runtime_pending()],
      [m.settings_tab_assistant(), m.settings_assistant_intro()],
      [m.settings_assistant_shell_title(), m.settings_assistant_shell_hint()],
      [m.settings_assistant_steer_title(), m.settings_assistant_steer_hint()],
      [m.settings_assistant_start_title(), m.settings_assistant_start_hint()],
      [m.settings_assistant_sessions_title(), m.settings_assistant_sessions_hint()],
      [m.settings_assistant_approve_title(), m.settings_assistant_approve_hint()],
      [m.settings_assistant_automation_title(), m.settings_assistant_automation_hint()],
    ],
    device: [
      [m.settings_tab_device()],
      [m.actionbar_theme_group_aria()],
      [m.settings_motion_title(), m.settings_motion_hint()],
      [m.settings_start_tab_title(), m.settings_start_tab_hint()],
      [m.settings_contrast_title(), m.settings_contrast_hint()],
      [m.settings_colorblind_title(), m.settings_colorblind_hint()],
      [m.settings_tab_ticker_title(), m.settings_tab_ticker_hint()],
      [m.settings_card_issue_ref_title(), m.settings_card_issue_ref_hint()],
      [m.settings_hide_info_tips_title(), m.settings_hide_info_tips_hint()],
      [m.settings_feedback_title(), m.settings_feedback_blurb()],
      [m.settings_extension_title(), m.settings_extension_blurb()],
      [m.settings_about_title(), m.settings_about_blurb()],
    ],
    notifications: [
      [m.settings_tab_notifications(), m.settings_push_title()],
      [m.settings_notify_ios_title(), m.settings_notify_ios_hint()],
      [m.settings_notify_devices_title(), m.settings_notify_devices_hint()],
      [m.settings_notify_browser_title()],
      [m.settings_reduced_push_title(), m.settings_reduced_push_hint()],
    ],
    access: [
      [m.pairing_title(), m.pairing_hint(), m.pairing_show()],
      [m.settings_tab_access()],
      [m.settings_access_env_title()],
      [m.settings_access_create_title()],
      // Indexed as its own row (#2083): "scope" is what an operator types after reading that
      // tokens have one, and the section titles alone would not match it.
      [m.settings_access_scope_label(), m.settings_access_scope_read_hint()],
      [m.settings_access_list_title()],
      [m.settings_access_repos_label(), m.settings_access_repos_edit()],
      [m.settings_access_instructions_copy(), m.settings_access_server_hint()],
    ],
    machines: [
      [m.settings_tab_machines(), m.settings_machines_intro()],
      [m.settings_machines_self_title(), m.settings_machines_self_hint()],
      [m.settings_machines_list_title()],
      [m.settings_machines_connect_title(), m.settings_machines_connect_hint()],
      [m.settings_machines_incoming_title(), m.settings_machines_incoming_hint()],
      // A machine row's settings source toggle (#3967): "steers", "emojis", "source".
      [m.settings_machines_source_tip_title(), m.settings_machines_source_chip()],
    ],
    update: [
      [m.settings_tab_update()],
      [m.settings_update_running_title()],
      [m.settings_update_last_title()],
    ],
    resources: [
      [m.resources_title(), m.resources_scope()],
      [m.resources_enabled()],
      [m.resources_slots(), m.resources_wait()],
      [m.resources_heavy()],
      [m.resources_brake(), m.resources_ram(), m.resources_psi(), m.resources_release()],
      [m.resources_foreign()],
      [m.postgres_settings_heading(), m.postgres_settings_scope()],
      [m.postgres_settings_port(), m.postgres_settings_idle(), m.postgres_settings_image()],
      [m.postgres_repos_title(), m.postgres_repos_hint()],
    ],
    diagnose: [[m.settings_tab_diagnose()], [m.diagnostics_title(), m.diagnostics_subtitle()]],
  };
}
