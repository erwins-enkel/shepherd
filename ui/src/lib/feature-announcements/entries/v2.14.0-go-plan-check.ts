import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // Go is bound to the plan text on screen (#4814). No targetId: Go only exists on an approved plan.
  id: "go-plan-check",
  sinceVersion: "2.14.0",
  titleKey: "feat_go_plan_check_title",
  bodyKey: "feat_go_plan_check_body",
} satisfies FeatureAnnouncement;

export default entry;
