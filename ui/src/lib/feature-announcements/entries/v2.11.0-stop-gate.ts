import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // #4583: autopilot sessions must pass the repo's check before they may stop.
  id: "stop-gate",
  sinceVersion: "2.11.0",
  titleKey: "feat_stop_gate_title",
  bodyKey: "feat_stop_gate_body",
} satisfies FeatureAnnouncement;

export default entry;
