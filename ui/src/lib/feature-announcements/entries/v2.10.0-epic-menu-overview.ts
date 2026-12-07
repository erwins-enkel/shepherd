import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // The epic menu in the Repos overview (epic #3888): right-click / long-press on an epic header
  // opens the same menu as on its herd group — context line, ask / details / diagnose, the run
  // block, GitHub, end. No targetId — the menu opens on a transient right-click.
  id: "epic-menu-overview",
  sinceVersion: "2.10.0",
  titleKey: "feat_epic_menu_overview_title",
  bodyKey: "feat_epic_menu_overview_body",
} satisfies FeatureAnnouncement;

export default entry;
