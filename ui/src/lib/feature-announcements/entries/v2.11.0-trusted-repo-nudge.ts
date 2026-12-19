import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // #4586: Settings › Session lists Trusted repos where bwrap works. No targetId: no Coachmark
  // host covers Settings.
  id: "trusted-repo-nudge",
  sinceVersion: "2.11.0",
  titleKey: "feat_trusted_repo_nudge_title",
  bodyKey: "feat_trusted_repo_nudge_body",
} satisfies FeatureAnnouncement;

export default entry;
