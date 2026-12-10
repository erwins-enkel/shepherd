import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // `report_problem` MCP tool → REPORT chip on the session (row + HUD header).
  id: "agent-problem-reports",
  sinceVersion: "2.11.0",
  titleKey: "feat_agent_problem_reports_title",
  bodyKey: "feat_agent_problem_reports_body",
  targetId: "agent-problem-reports",
} satisfies FeatureAnnouncement;

export default entry;
