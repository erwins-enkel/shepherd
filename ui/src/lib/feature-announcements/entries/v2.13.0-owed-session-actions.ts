import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // Owed cards lead on: open the session (or its Done entry), hand the open steps to its agent, or
  // start a new task when the session is gone. targetId points at the Owed lens chip.
  id: "owed-session-actions",
  sinceVersion: "2.13.0",
  targetId: "owed-lens",
  titleKey: "feat_owed_session_actions_title",
  bodyKey: "feat_owed_session_actions_body",
} satisfies FeatureAnnouncement;

export default entry;
