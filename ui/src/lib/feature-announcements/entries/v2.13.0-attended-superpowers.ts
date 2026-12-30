import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // Settings → Session "Superpowers in attended sessions" (config.attendedSuperpowers).
  id: "attended-superpowers",
  sinceVersion: "2.13.0",
  titleKey: "feat_attended_superpowers_title",
  bodyKey: "feat_attended_superpowers_body",
} satisfies FeatureAnnouncement;

export default entry;
