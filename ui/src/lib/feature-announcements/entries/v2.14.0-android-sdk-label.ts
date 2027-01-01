import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // The label is set on the forge, so there is nothing to point a coachmark at.
  id: "android-sdk-label",
  sinceVersion: "2.14.0",
  titleKey: "feat_android_sdk_label_title",
  bodyKey: "feat_android_sdk_label_body",
} satisfies FeatureAnnouncement;

export default entry;
