import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // The floating `opus` / `sonnet` aliases resolve to 5.6 in Claude Code 2.1.354+; the pinned 5.6
  // entries join the 5.5 ones in the pickers.
  id: "opus-sonnet-5-6",
  sinceVersion: "2.12.0",
  titleKey: "feat_opus_sonnet_5_6_title",
  bodyKey: "feat_opus_sonnet_5_6_body",
} satisfies FeatureAnnouncement;

export default entry;
