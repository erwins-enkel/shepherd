// Pure logic for the Backlog "Readiness" panel — kept out of the .svelte file so
// it's unit-testable without a DOM. The scorecard data itself comes from the
// server (`/api/readiness`); these helpers only shape it for display + actions.
import type { GuardrailCheck, ReadinessReport, ScanSource } from "#lib/types.js";

export type ScoreBand = "low" | "fair" | "good" | "strong";

/** Maps a 0–100 score to a qualitative band (drives label + color). */
export function scoreBand(score: number): ScoreBand {
  if (score < 40) return "low";
  if (score < 70) return "fair";
  if (score < 90) return "good";
  return "strong";
}

/** Absent guardrails, leverage-ranked — what the repo should adopt first. */
export function adoptList(report: ReadinessReport): GuardrailCheck[] {
  return report.checks.filter((c) => !c.present).sort((a, b) => b.weight - a.weight);
}

/** Guardrails already in place, leverage-ranked — the "have" column. */
export function haveList(report: ReadinessReport): GuardrailCheck[] {
  return report.checks.filter((c) => c.present).sort((a, b) => b.weight - a.weight);
}

/** One verbatim artifact appended to the adopt prompt under its caller-i18n'd lead-in. */
export interface AdoptSection {
  intro: string;
  body: string;
}

/**
 * Seed prompt for the one-click "send to task" action: an i18n'd framing
 * sentence followed by the verbatim generated CLAUDE.md snippet, then each
 * section in order. The agent installs the tooling + the CLAUDE.md, opening a
 * PR — the prescription never auto-commits.
 *
 * The caller passes the to-install list (#4592: no longer part of the snippet) and, when the repo
 * lacks issue templates, the template (#2158: the list names the FILE to create, the section
 * carries the CONTENT). A missing section or one with a blank body is left out.
 */
export function buildAdoptPrompt(
  intro: string,
  claudeMd: string,
  sections: (AdoptSection | undefined)[] = [],
): string {
  return [intro, claudeMd]
    .concat(sections.flatMap((s) => (s && s.body.trim() ? [s.intro, s.body] : [])))
    .join("\n\n");
}

/** How the seeded composer starts (#4597): `attended` = plan gate + autopilot off, autostart on. */
export interface AdoptPreset {
  attended: true;
}

/** Whether merged work may be missing from a scan of `source` (server: `src/readiness-source.ts`). */
export function isStaleSource(source: ScanSource): boolean {
  return source.kind === "remote" ? !source.refreshed : source.reason === "unresolved";
}
