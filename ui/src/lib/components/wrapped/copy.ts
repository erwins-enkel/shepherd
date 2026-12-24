import { m } from "#lib/paraglide/messages.js";
import type { ShepherdType, Wrapped, WrappedPeriod } from "#lib/types.js";
import {
  bigCount,
  count,
  dayName,
  dayRange,
  hourName,
  minutesRange,
  monthName,
  partialRange,
  percent,
  type WrappedCardId,
} from "#lib/wrapped.js";

export interface WrappedBars {
  bars: { value: number; lit: boolean; label?: string }[];
  /** Labels spread under the whole chart, for charts whose bars have none of their own. */
  axis?: string[];
  /** The chart in words, for screen readers. */
  summary: string;
}

/** Everything one card says. Text only: the art is picked by card id. */
export interface WrappedCopy {
  title: string;
  /** The big number, word or date, and the display-type words that finish it ("days in a row."). */
  figure?: string;
  unit?: string;
  lines: string[];
  bars?: WrappedBars;
  /** A ruled list, like the runner-up replies. */
  rows?: { label: string; value: string }[];
  stats?: { label: string; value: string; range: string | null }[];
  closing?: string;
  /** Fine print: how the number is counted, and over which days when that isn't the whole year. */
  notes: string[];
}

const TYPES: Record<ShepherdType, () => { name: string; body: string }> = {
  insomram: () => ({ name: m.wrapped_type_insomram(), body: m.wrapped_type_insomram_body() }),
  marathon: () => ({ name: m.wrapped_type_marathon(), body: m.wrapped_type_marathon_body() }),
  critic: () => ({ name: m.wrapped_type_critic(), body: m.wrapped_type_critic_body() }),
  sprinter: () => ({ name: m.wrapped_type_sprinter(), body: m.wrapped_type_sprinter_body() }),
  stampede: () => ({ name: m.wrapped_type_stampede(), body: m.wrapped_type_stampede_body() }),
  shepherd: () => ({ name: m.wrapped_type_shepherd(), body: m.wrapped_type_shepherd_body() }),
};

type Section<K extends keyof Wrapped> = NonNullable<Wrapped[K]>;

function periodNote(p: WrappedPeriod): string[] {
  const range = partialRange(p);
  return range ? [m.wrapped_period({ range })] : [];
}

const samePeriod = (a: WrappedPeriod, b: WrappedPeriod) => a.from === b.from && a.to === b.to;

const monthOf = (day: string) => Number(day.slice(5, 7)) - 1;

/** The quietest month, when it really was quiet: at most half the average. Months the period only
 *  touches at its edges are left out, they can be low just for being short. */
function quietMonth(s: Section<"tasks">): number | null {
  const first = monthOf(s.period.from) + (s.period.from.endsWith("-01") ? 0 : 1);
  const last = monthOf(s.period.to) - (s.period.to.endsWith("-31") ? 0 : 1);
  const whole = s.byMonth.slice(first, last + 1);
  if (whole.length < 3) return null;
  const low = Math.min(...whole);
  const mean = whole.reduce((a, b) => a + b, 0) / whole.length;
  return low <= mean / 2 ? first + whole.indexOf(low) : null;
}

function tasksCopy(s: Section<"tasks">): WrappedCopy {
  const peak = s.byMonth.indexOf(Math.max(...s.byMonth));
  const quiet = quietMonth(s);
  const first = monthOf(s.period.from);
  const covered = s.byMonth.slice(first, monthOf(s.period.to) + 1);
  const line = m.wrapped_tasks_body({ month: monthName(peak) });
  return {
    title: m.wrapped_tasks_title(),
    figure: count(s.total),
    unit: m.wrapped_tasks_unit(),
    lines: [quiet === null ? line : `${line} ${m.wrapped_tasks_low({ month: monthName(quiet) })}`],
    bars: {
      bars: covered.map((value, i) => ({
        value,
        lit: true,
        label: monthName(first + i, "short"),
      })),
      summary: m.wrapped_tasks_chart({ month: monthName(peak), count: count(s.byMonth[peak]!) }),
    },
    notes: [m.wrapped_tasks_note(), ...periodNote(s.period)],
  };
}

function tokensCopy(s: Section<"tokens">): WrappedCopy {
  const { value, unit } = bigCount(s.total);
  return {
    title: m.wrapped_tokens_title(),
    figure: value,
    unit: m.wrapped_tokens_unit({ unit }).trim(),
    lines: [m.wrapped_tokens_body({ share: percent(s.cacheReadShare) })],
    notes: [m.wrapped_claude_note(), ...periodNote(s.period)],
  };
}

const MINUTES_PER_DAY = 24 * 60;

function busiestCopy(s: Section<"busiest">): WrappedCopy {
  const sessions = count(s.sessions);
  const minutes = Math.round(MINUTES_PER_DAY / s.sessions);
  const pace =
    minutes >= 2 && minutes <= 60
      ? m.wrapped_busiest_rate({ count: sessions, minutes })
      : m.wrapped_busiest_count({ count: sessions });
  const merged =
    s.merged !== null && s.merged > 1 ? m.wrapped_busiest_merged({ count: count(s.merged) }) : "";
  return {
    title: m.wrapped_busiest_title(),
    figure: dayName(s.day),
    lines: [`${pace} ${merged}`.trim(), m.wrapped_busiest_herd({ count: sessions })],
    // Not the merges: those are counted for every provider.
    notes: [m.wrapped_busiest_note(), ...periodNote(s.period)],
  };
}

/** Matches the server's night: 00:00 to 04:59. */
const NIGHT_END_HOUR = 5;

function nightCopy(s: Section<"night">): WrappedCopy {
  const least = Math.min(...s.byHour);
  const most = s.byHour[s.peakHour]!;
  const high = hourName(s.peakHour);
  return {
    title: m.wrapped_night_title(),
    figure: count(s.sessions),
    lines: [m.wrapped_night_body({ hour: high, count: count(most) })],
    bars: {
      bars: s.byHour.map((value, hour) => ({ value, lit: hour < NIGHT_END_HOUR })),
      axis: [m.wrapped_night_midnight(), m.wrapped_night_noon(), hourName(23)],
      summary: m.wrapped_night_chart({
        low: hourName(s.byHour.indexOf(least)),
        lowCount: count(least),
        high,
        highCount: count(most),
      }),
    },
    notes: [m.wrapped_claude_note(), m.wrapped_night_note(), ...periodNote(s.period)],
  };
}

function reviewsCopy(s: Section<"reviews">): WrappedCopy {
  const body = m.wrapped_reviews_body({ pr: count(s.pr), plan: count(s.plan) });
  const verdicts = s.sentBack;
  return {
    title: m.wrapped_reviews_title(),
    figure: count(s.pr + s.plan),
    unit: m.wrapped_reviews_unit(),
    lines: verdicts
      ? [
          `${body} ${m.wrapped_reviews_sent_back({ share: percent(verdicts.share) })}`,
          m.wrapped_reviews_pun(),
        ]
      : [body],
    notes: [
      ...periodNote(s.period),
      // Verdicts are recorded separately from the runs, so they can start later.
      ...(verdicts && !samePeriod(verdicts.period, s.period)
        ? [m.wrapped_reviews_period({ range: rangeOf(verdicts.period) })]
        : []),
    ],
  };
}

const rangeOf = (p: WrappedPeriod) => dayRange(p.from, p.to);

function speedCopy(s: Section<"speed">): WrappedCopy {
  const merged = count(s.merged);
  const ci = s.firstTry;
  return {
    title: m.wrapped_speed_title(),
    figure: minutesRange(s.median),
    lines: [
      m.wrapped_speed_body(),
      ci
        ? m.wrapped_speed_merged_ci({ count: merged, share: percent(ci.share) })
        : m.wrapped_speed_merged({ count: merged }),
    ],
    notes: [
      ...periodNote(s.period),
      ...(ci && !samePeriod(ci.period, s.period)
        ? [m.wrapped_speed_period({ range: rangeOf(ci.period) })]
        : []),
    ],
  };
}

function bleatCopy(s: Section<"bleat">): WrappedCopy {
  return {
    title: m.wrapped_bleat_title(),
    figure: m.wrapped_bleat_word({ word: s.top.word }),
    lines: [m.wrapped_bleat_body({ count: count(s.top.count) })],
    rows: [
      ...s.runnersUp.map((r) => ({ label: r.word, value: count(r.count) })),
      { label: m.wrapped_bleat_thanks(), value: count(s.thanks) },
    ],
    notes: periodNote(s.period),
  };
}

function blackSheepCopy(s: Section<"blackSheep">): WrappedCopy {
  return {
    title: m.wrapped_black_sheep_title(),
    figure: s.desig,
    lines: [m.wrapped_black_sheep_body({ count: count(s.reviews) }), m.wrapped_black_sheep_pun()],
    notes: periodNote(s.period),
  };
}

function streakCopy(s: Section<"streak">): WrappedCopy {
  return {
    title: m.wrapped_streak_title(),
    figure: count(s.days),
    unit: m.wrapped_streak_unit(),
    lines: [m.wrapped_streak_body({ from: dayName(s.from), to: dayName(s.to) })],
    notes: [m.wrapped_claude_note(), ...periodNote(s.period)],
  };
}

function finaleStats(w: Wrapped): NonNullable<WrappedCopy["stats"]> {
  const stat = (label: string, n: number, p: WrappedPeriod) => ({
    label,
    value: count(n),
    range: partialRange(p),
  });
  return [
    w.tasks && stat(m.wrapped_finale_repos(), w.tasks.repos, w.tasks.period),
    w.tasks && stat(m.wrapped_finale_days(), w.tasks.activeDays, w.tasks.period),
    w.speed && stat(m.wrapped_finale_merged(), w.speed.merged, w.speed.period),
    w.epics && stat(m.wrapped_finale_epics(), w.epics.landed, w.epics.period),
  ].filter((s) => s !== null);
}

function finaleCopy(w: Wrapped): WrappedCopy {
  const type = w.type && TYPES[w.type]();
  return {
    title: type ? m.wrapped_finale_title() : m.wrapped_finale_no_type(),
    figure: type?.name,
    lines: type ? [type.body] : [],
    stats: finaleStats(w),
    closing: m.wrapped_finale_close(),
    notes: w.tasks ? [m.wrapped_finale_note()] : [],
  };
}

const COPY: Record<WrappedCardId, (w: Wrapped) => WrappedCopy | null> = {
  cover: (w) => ({
    title: m.wrapped_cover_name(),
    figure: String(w.year),
    lines: [m.wrapped_cover_body()],
    notes: [],
  }),
  tasks: (w) => w.tasks && tasksCopy(w.tasks),
  tokens: (w) => w.tokens && tokensCopy(w.tokens),
  busiest: (w) => w.busiest && busiestCopy(w.busiest),
  night: (w) => w.night && nightCopy(w.night),
  reviews: (w) => w.reviews && reviewsCopy(w.reviews),
  speed: (w) => w.speed && speedCopy(w.speed),
  bleat: (w) => w.bleat && bleatCopy(w.bleat),
  blackSheep: (w) => w.blackSheep && blackSheepCopy(w.blackSheep),
  streak: (w) => w.streak && streakCopy(w.streak),
  finale: finaleCopy,
};

/** The card's text, or null when `w` has no data for it (`wrappedCards` never lists such a card). */
export const wrappedCopy = (id: WrappedCardId, w: Wrapped): WrappedCopy | null => COPY[id](w);
