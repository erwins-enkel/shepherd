import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // The shared row context menu from more places (#3893): the ⋯ in a Repos-overview issue's detail
  // opens the same menu as a right-click on its row; Shift+F10 / the Menu key open the active
  // list row's menu (Esc returns to the list); on a phone every row menu (issue, epic, child,
  // session) opens as a bottom sheet over a dimmed, blurred background. No targetId — the ⋯ only
  // exists while a detail is open.
  id: "context-menu-access",
  sinceVersion: "2.10.0",
  titleKey: "feat_context_menu_access_title",
  bodyKey: "feat_context_menu_access_body",
} satisfies FeatureAnnouncement;

export default entry;
