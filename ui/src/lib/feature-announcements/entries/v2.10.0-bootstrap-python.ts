import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // No targetId: this surfaces across the Readiness tab, Settings → House Stack and Bootstrap.
  id: "bootstrap-python",
  sinceVersion: "2.10.0",
  titleKey: "feat_bootstrap_python_title",
  bodyKey: "feat_bootstrap_python_body",
} satisfies FeatureAnnouncement;

export default entry;
