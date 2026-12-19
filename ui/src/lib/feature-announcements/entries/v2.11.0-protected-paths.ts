import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // #4587: the merge train holds PRs touching guardrail files until the operator signs off.
  id: "protected-paths",
  sinceVersion: "2.11.0",
  titleKey: "feat_protected_paths_title",
  bodyKey: "feat_protected_paths_body",
} satisfies FeatureAnnouncement;

export default entry;
