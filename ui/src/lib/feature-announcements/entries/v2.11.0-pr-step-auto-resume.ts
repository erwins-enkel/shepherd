import type { FeatureAnnouncement } from "../../feature-announcements";

export default {
  // The merge row's Rebase / Fix CI resume a stopped session first, then steer it, in one click.
  // Anchored to that main button (PrActionRow).
  id: "pr-step-auto-resume",
  sinceVersion: "2.11.0",
  titleKey: "feat_pr_step_auto_resume_title",
  bodyKey: "feat_pr_step_auto_resume_body",
  targetId: "pr-merge-row",
} satisfies FeatureAnnouncement;
