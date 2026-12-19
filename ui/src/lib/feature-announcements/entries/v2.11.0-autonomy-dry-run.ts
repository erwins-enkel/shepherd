import type { FeatureAnnouncement } from "../../feature-announcements";

// No targetId: the offer only renders after picking Autonomous in the sandbox select.
export default {
  id: "autonomy-dry-run",
  sinceVersion: "2.11.0",
  titleKey: "feat_autonomy_dry_run_title",
  bodyKey: "feat_autonomy_dry_run_body",
} satisfies FeatureAnnouncement;
