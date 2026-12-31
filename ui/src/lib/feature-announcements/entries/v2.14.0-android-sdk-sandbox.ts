import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // Per-repo Android SDK switch for sandboxed sessions. No targetId: it sits inside repo settings.
  id: "android-sdk-sandbox",
  sinceVersion: "2.14.0",
  titleKey: "feat_android_sdk_sandbox_title",
  bodyKey: "feat_android_sdk_sandbox_body",
} satisfies FeatureAnnouncement;

export default entry;
