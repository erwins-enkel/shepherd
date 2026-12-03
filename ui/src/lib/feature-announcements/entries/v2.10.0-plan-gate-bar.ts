import type { FeatureAnnouncement } from "../../feature-announcements";

const entry = {
  // The stopped plan gate's decision bar above the terminal (PlanGateBar).
  id: "plan-gate-bar",
  sinceVersion: "2.10.0",
  titleKey: "feat_plan_gate_bar_title",
  bodyKey: "feat_plan_gate_bar_body",
  targetId: "plan-gate-bar",
} satisfies FeatureAnnouncement;

export default entry;
