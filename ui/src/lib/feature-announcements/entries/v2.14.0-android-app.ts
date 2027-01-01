import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // The app itself lives outside the web UI, so there is nothing to point a coachmark at.
  id: "android-app",
  sinceVersion: "2.14.0",
  titleKey: "feat_android_app_title",
  bodyKey: "feat_android_app_body",
} satisfies FeatureAnnouncement;

export default entry;
