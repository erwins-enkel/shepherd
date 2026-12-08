import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // The session menu on the shared scaffold (epic #3888): right-click / long-press on a herd card or
  // a Done row — context line, then ask / PR / Agent / Relaunch / Archive groups, go to the issue,
  // clean terminal, repo settings, open PR, decommission. No targetId — the menu opens on a
  // transient right-click.
  id: "session-menu-blocks",
  sinceVersion: "2.10.0",
  titleKey: "feat_session_menu_blocks_title",
  bodyKey: "feat_session_menu_blocks_body",
} satisfies FeatureAnnouncement;

export default entry;
