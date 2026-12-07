import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // No targetId: the guardrail row only mounts on the Backlog Readiness tab once a project is
  // selected, so surface via the What's-New drawer only (same as readiness-dependency-automation).
  id: "readiness-dependency-vuln-scan",
  sinceVersion: "2.10.0",
  titleKey: "feat_dependency_vuln_scan_title",
  bodyKey: "feat_dependency_vuln_scan_body",
} satisfies FeatureAnnouncement;

export default entry;
