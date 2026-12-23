import type { FeatureAnnouncement } from "../../feature-announcements";

export default {
  // Settings → Resources → Postgres. No targetId: nothing new to point at, the default image changed.
  id: "postgres-pgvector",
  sinceVersion: "2.12.0",
  titleKey: "feat_postgres_pgvector_title",
  bodyKey: "feat_postgres_pgvector_body",
} satisfies FeatureAnnouncement;
