// Shepherd Wrapped: which year, which cards, and how its numbers read. The card copy lives in
// components/wrapped/copy.ts; the numbers come from GET /api/wrapped (src/wrapped.ts).

import { getLocale } from "#lib/i18n.js";
import { m } from "#lib/paraglide/messages.js";
import type { Wrapped, WrappedPeriod } from "#lib/types.js";

const DATA_CARDS = [
  "tasks",
  "tokens",
  "busiest",
  "night",
  "reviews",
  "speed",
  "bleat",
  "blackSheep",
  "streak",
] as const satisfies readonly (keyof Wrapped)[];

export type WrappedCardId = "cover" | (typeof DATA_CARDS)[number] | "finale";

/** The cards to show, in order: only those with data, framed by cover and finale. Empty when no
 *  data card is left, because a cover around nothing would promise a recap that isn't there. */
export function wrappedCards(w: Wrapped): WrappedCardId[] {
  const data = DATA_CARDS.filter((id) => w[id] !== null);
  return data.length > 0 ? ["cover", ...data, "finale"] : [];
}

const JANUARY = 0;
const DECEMBER = 11;

/** The year `/wrapped` opens without `?year=`: the one that just ended in January, else this one. */
export function defaultWrappedYear(now: Date): number {
  return now.getMonth() === JANUARY ? now.getFullYear() - 1 : now.getFullYear();
}

/** The year the HUD offers from December 1 to January 31, or null outside the season. */
export function offeredWrappedYear(now: Date): number | null {
  const month = now.getMonth();
  return month === DECEMBER || month === JANUARY ? defaultWrappedYear(now) : null;
}

const dismissKey = (year: number) => `shepherd:wrapped-dismissed:${year}`;

export function wrappedDismissed(year: number): boolean {
  try {
    return localStorage.getItem(dismissKey(year)) === "1";
  } catch {
    return false; // localStorage unavailable (privacy mode)
  }
}

export function dismissWrapped(year: number): void {
  try {
    localStorage.setItem(dismissKey(year), "1");
  } catch {
    /* localStorage unavailable (privacy mode): dismissed until the next load */
  }
}

/** The card index a key leads to, null for "leave the story", undefined for any other key. */
export function wrappedKeyTarget(
  key: string,
  index: number,
  total: number,
): number | null | undefined {
  if (key === "Escape") return null;
  if (key === "ArrowRight") return Math.min(index + 1, total - 1);
  if (key === "ArrowLeft") return Math.max(index - 1, 0);
  return undefined;
}

// ── formatting ───────────────────────────────────────────────────────────────────────────────────

export const count = (n: number) => n.toLocaleString(getLocale());

/** "12.3 billion" in two parts: token totals are too long to print in full. `unit` is "" below a
 *  thousand. */
export function bigCount(n: number): { value: string; unit: string } {
  const parts = new Intl.NumberFormat(getLocale(), {
    notation: "compact",
    compactDisplay: "long",
    maximumFractionDigits: 1,
  }).formatToParts(n);
  const unit = parts.find((p) => p.type === "compact")?.value ?? "";
  const number = parts.filter((p) => p.type !== "compact" && p.type !== "literal");
  return { value: number.map((p) => p.value).join(""), unit };
}

export const percent = (share: number) =>
  new Intl.NumberFormat(getLocale(), { style: "percent", maximumFractionDigits: 1 }).format(share);

/** A `YYYY-MM-DD` key as a local date; only ever formatted, so the zone cancels out. */
const dayDate = (day: string) => new Date(`${day}T12:00:00`);

export const dayName = (day: string) =>
  dayDate(day).toLocaleDateString(getLocale(), { day: "numeric", month: "long" });

export const monthName = (month: number, style: "long" | "short" = "long") =>
  new Date(2025, month, 1).toLocaleDateString(getLocale(), { month: style });

export const hourName = (hour: number) =>
  new Date(2025, 0, 1, hour)
    .toLocaleTimeString(getLocale(), {
      hour: "numeric",
      ...(getLocale() === "de" ? { minute: "2-digit" } : {}),
    })
    .replace(/[AP]M$/, (half) => half.toLowerCase());

export const dayRange = (from: string, to: string) =>
  new Intl.DateTimeFormat(getLocale(), {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).formatRange(dayDate(from), dayDate(to));

/** The days a number covers, or null when that is the whole year and needs no mention. */
export const partialRange = (p: WrappedPeriod) => (p.full ? null : dayRange(p.from, p.to));

const HOUR = 60;
const DAY = 24 * HOUR;

/** A histogram bucket as a range. The median is only known this precisely, so it reads that way. */
export function minutesRange(b: { fromMinutes: number; toMinutes: number | null }): string {
  const { fromMinutes: from, toMinutes: to } = b;
  if (to === null) return m.wrapped_range_over({ from: count(from / DAY) });
  if (from === 0) return m.wrapped_range_under({ to: count(to) });
  if (from >= DAY) return m.wrapped_range_days({ from: count(from / DAY), to: count(to / DAY) });
  if (from >= 2 * HOUR)
    return m.wrapped_range_hours({ from: count(from / HOUR), to: count(to / HOUR) });
  return m.wrapped_range_min({ from: count(from), to: count(to) });
}
