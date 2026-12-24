import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // No targetId: the HUD offer is seasonal, so there is usually nothing to point at. The body
  // names the menu entry and the address instead.
  id: "wrapped",
  sinceVersion: "2.12.0",
  titleKey: "feat_wrapped_title",
  bodyKey: "feat_wrapped_body",
} satisfies FeatureAnnouncement;

export default entry;
