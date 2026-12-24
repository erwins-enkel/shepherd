// Recover old daily stats from backups: how the offer and a report read. The server side is
// src/stats-import.ts.

import { getLocale } from "#lib/i18n.js";
import { m } from "#lib/paraglide/messages.js";
import type { StatsImportOffer, StatsImportReport } from "#lib/types.js";

/** Metric families (`daily_stats.metric` up to the first colon) and the source tables of gaps. */
const LABELS: Record<string, () => string> = {
  signal: () => m.statsimport_metric_signal(),
  signals: () => m.statsimport_metric_signal(),
  reviewer_spawn: () => m.statsimport_metric_reviewer_spawn(),
  reviewer_spawns: () => m.statsimport_metric_reviewer_spawn(),
  reviewer_outcome: () => m.statsimport_metric_reviewer_outcome(),
  merged: () => m.statsimport_metric_merged(),
  merge_minutes: () => m.statsimport_metric_merge_minutes(),
  first_ci: () => m.statsimport_metric_first_ci(),
  reply_word: () => m.statsimport_metric_reply_word(),
  reply_thanks: () => m.statsimport_metric_reply_thanks(),
  task_reviews: () => m.statsimport_metric_task_reviews(),
  delivery_facts: () => m.statsimport_metric_delivery_facts(),
};

/** A metric newer than this list shows under its own name rather than not at all. */
export const metricLabel = (family: string): string => LABELS[family]?.() ?? family;

/** `YYYY-MM` or `YYYY-MM-DD` as "June 2026". */
export const monthLabel = (day: string) =>
  new Date(`${day.slice(0, 7)}-15T12:00:00`).toLocaleDateString(getLocale(), {
    month: "long",
    year: "numeric",
  });

export const dayLabel = (day: string) =>
  new Date(`${day}T12:00:00`).toLocaleDateString(getLocale(), { dateStyle: "medium" });

export function offerText(offer: StatsImportOffer): string {
  const backups = monthLabel(offer.backupsFrom);
  return offer.certain && offer.statsFrom
    ? m.statsimport_offer_certain({ backups, stats: dayLabel(offer.statsFrom) })
    : m.statsimport_offer_maybe({ backups });
}

/** What a report adds, per month: each metric family with its gain. */
export function gainsByMonth(
  report: StatsImportReport,
): { month: string; gains: { family: string; added: number }[] }[] {
  const months = new Map<string, Map<string, number>>();
  for (const row of report.months) {
    const family = row.metric.split(":", 1)[0]!;
    let gains = months.get(row.month);
    if (!gains) months.set(row.month, (gains = new Map()));
    gains.set(family, (gains.get(family) ?? 0) + row.after - row.before);
  }
  return [...months].map(([month, gains]) => ({
    month,
    gains: [...gains].map(([family, added]) => ({ family, added })),
  }));
}
