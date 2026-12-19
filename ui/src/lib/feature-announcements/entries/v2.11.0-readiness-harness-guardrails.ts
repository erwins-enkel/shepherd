import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // No targetId: the guardrail rows only mount on the Readiness tab once a project is selected —
  // surface via the What's-New drawer only.
  id: "readiness-harness-guardrails",
  sinceVersion: "2.11.0",
  titleKey: "feat_readiness_harness_guardrails_title",
  bodyKey: "feat_readiness_harness_guardrails_body",
} satisfies FeatureAnnouncement;

export default entry;
