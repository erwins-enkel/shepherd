import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // The button mounts in the Readiness tab footer once a project is selected.
  id: "readiness-harden-session",
  sinceVersion: "2.11.0",
  titleKey: "feat_readiness_harden_session_title",
  bodyKey: "feat_readiness_harden_session_body",
  targetId: "readiness-harden-session",
} satisfies FeatureAnnouncement;

export default entry;
