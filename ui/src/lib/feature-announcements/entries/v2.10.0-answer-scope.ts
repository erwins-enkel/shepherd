import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // The `answer` token scope (#4352): an external assistant answers one open agent question.
  id: "answer-scope",
  sinceVersion: "2.10.0",
  titleKey: "feat_answer_scope_title",
  bodyKey: "feat_answer_scope_body",
} satisfies FeatureAnnouncement;

export default entry;
