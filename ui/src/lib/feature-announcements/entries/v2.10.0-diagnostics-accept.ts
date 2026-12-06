import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // Accept a warning/error check under Settings → Diagnose (#4313). No targetId: the button sits
  // on individual check rows, which only exist while a check is non-ok.
  id: "diagnostics-accept",
  sinceVersion: "2.10.0",
  titleKey: "feat_diagnostics_accept_title",
  bodyKey: "feat_diagnostics_accept_body",
} satisfies FeatureAnnouncement;

export default entry;
