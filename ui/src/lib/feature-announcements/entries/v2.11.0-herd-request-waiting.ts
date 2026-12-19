import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // No targetId: the affordance is per-row and only present while a request is open.
  id: "herd-request-waiting",
  sinceVersion: "2.11.0",
  titleKey: "feat_herd_request_waiting_title",
  bodyKey: "feat_herd_request_waiting_body",
} satisfies FeatureAnnouncement;

export default entry;
