import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // The single-issue right-click / long-press menu, rebuilt on the shared row context menu
  // (epic #3888): a context line, then ask / details, start-as-task steers, open session / GitHub.
  // No targetId — the menu opens on a transient right-click, so there's no fixed anchor.
  id: "issue-menu-blocks",
  sinceVersion: "2.10.0",
  titleKey: "feat_issue_menu_blocks_title",
  bodyKey: "feat_issue_menu_blocks_body",
} satisfies FeatureAnnouncement;

export default entry;
