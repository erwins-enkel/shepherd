import type { FeatureAnnouncement } from "../../feature-announcements";

export default {
  // `#123` / `owner/repo#123` in an issue or PR description link to the forge. No targetId: the
  // descriptions render on demand (Up Next preview, Backlog detail), so there is no fixed anchor.
  id: "issue-ref-links",
  sinceVersion: "2.11.0",
  titleKey: "feat_issue_ref_links_title",
  bodyKey: "feat_issue_ref_links_body",
} satisfies FeatureAnnouncement;
