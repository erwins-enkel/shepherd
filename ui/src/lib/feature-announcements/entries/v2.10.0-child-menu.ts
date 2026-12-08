import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // The epic-child menu in the Repos overview (epic #3888): right-click / long-press on a child row
  // or its card in the epic's flow — context line, ask / details, session, jump to the blocker, PR,
  // GitHub; no steers. No targetId — the menu opens on a transient right-click.
  id: "child-menu",
  sinceVersion: "2.10.0",
  titleKey: "feat_child_menu_title",
  bodyKey: "feat_child_menu_body",
} satisfies FeatureAnnouncement;

export default entry;
