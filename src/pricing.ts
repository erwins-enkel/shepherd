// The TABLE values are real Anthropic $/Mtok list prices and MUST stay absolute — they must NOT
// be rescaled (e.g. normalized so a tier = 1), because /usage renders them as real currency via
// dollars() (and as USD-denominated "units" in the spend breakdown). A rescale would silently
// corrupt displayed money. The limit-% math (weightedUnits feeding the daily calibration) is
// ratio-only, so it is unaffected by keeping the absolute anchor. Fable stays the heaviest tier —
// its weight must exceed Opus's, matching the cost copy.
//
// Row ORDER is match order, not price order: weightsFor returns the FIRST hit, so a narrower row
// must precede any broader one that would swallow it (see the Opus 5.5 row below).

interface ModelWeights {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

/** Sonnet's weights, named rather than read out of TABLE by index. {@link DEFAULT} is
 *  "sonnet-like", and deriving it positionally meant inserting any row above sonnet silently
 *  repriced every UNKNOWN model at the row that happened to land on that index. */
const SONNET_WEIGHTS: ModelWeights = {
  input: 3,
  output: 15,
  cacheRead: 0.3,
  cacheWrite5m: 3.75,
  cacheWrite1h: 6,
};

const TABLE: { match: RegExp; w: ModelWeights }[] = [
  {
    // Opus 5.5 — $4/$20 per Mtok, with cache reads at 5% of input ($0.20) rather than the
    // 10% the earlier Opus generation charges; cache WRITES keep the usual 1.25x / 2x ratios.
    // Must precede the generic /opus/i row below, which would otherwise swallow it at $5/$25.
    //
    // NOT anchored with `$`, unlike the fable-5 row. What reaches weightsFor is the wire model id
    // off a transcript record (usage.ts parseLine reads `message.model`), and those carry date and
    // `-v1` suffixes plus cloud prefixes/separators — `claude-opus-5-5-20260922`,
    // `us.anthropic.claude-opus-5-5`, `claude-opus-5-5@20260922`. An anchored match would drop
    // every one of them onto the generic row, silently overpricing real usage by 25%. The negative
    // lookahead is what keeps a hypothetical `claude-opus-5-50` out; no other Opus generation
    // contains the `opus-5-5` substring.
    match: /opus-5-5(?![0-9])/i,
    w: { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 },
  },
  {
    // Opus — $5/$25 per Mtok. Unchanged across the current Opus generation
    // (Opus 5 lists at the same $5/$25 as 4.8), and the /opus/i match already
    // covers both the floating alias and the pinned `claude-opus-5` model id.
    // (Was 15/75, the retired Claude 3 Opus price; that stale value made the
    // premium Fable tier look cheaper than Opus and undercounted Opus
    // consumption relative to Sonnet/Haiku.)
    match: /opus/i,
    w: { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 },
  },
  {
    // Sonnet 5 generation (5 and 5.5) — $2/$10 per Mtok, cache read at the usual 10% ($0.20),
    // writes at 1.25x / 2x. Must precede the generic /sonnet/i row, which keeps Sonnet 4.x
    // records on $3/$15.
    //
    // Unanchored for the same wire-id reason as the Opus 5.5 row (`claude-sonnet-5-5-20260926`,
    // `us.anthropic.claude-sonnet-5-5`); the lookahead keeps `claude-sonnet-50` out. A future
    // `claude-sonnet-5-6` lands here too — give it its own row if its price differs.
    match: /sonnet-5(?![0-9])/i,
    w: { input: 2, output: 10, cacheRead: 0.2, cacheWrite5m: 2.5, cacheWrite1h: 4 },
  },
  {
    match: /sonnet/i,
    w: SONNET_WEIGHTS,
  },
  {
    match: /haiku/i,
    w: { input: 1, output: 5, cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 2 },
  },
  {
    // Fable 5 / Mythos 5 — the RETIRED-price row, matched by the `-5` suffix ANCHORED so it
    // cannot swallow `claude-fable-5-1` / `claude-fable-5-2`. Covers the pinned ids
    // `claude-fable-5` and `claude-mythos-5` (plus their bedrock/mantle-prefixed forms, which
    // also end in `-5`) at their own list price — the CLI's `tier_10_50`: $10/$50 with cache read
    // at the usual 0.1× ratio. Records from those sessions must keep costing what they cost, so
    // this row exists separately from the rows below instead of being repriced with them.
    match: /(fable|mythos)-5$/i,
    w: { input: 10, output: 50, cacheRead: 1, cacheWrite5m: 12.5, cacheWrite1h: 20 },
  },
  {
    // Fable 5.1 / Mythos 5.1 — $10 in / $50 out per Mtok with cache read at $0.25 (the CLI's
    // `tier_10_50_cache_read_0_25`); cache WRITES keep the 1.25× / 2× ratios. Their own row
    // because 5.2 cheapened every rate and 5.1 records must keep their price. Unanchored for the
    // same wire-id reason as the Opus 5.5 row (`claude-fable-5-1-20261001`,
    // `us.anthropic.claude-mythos-5-1`); the lookahead keeps a hypothetical `-5-10` out.
    match: /(fable|mythos)-5-1(?![0-9])/i,
    w: { input: 10, output: 50, cacheRead: 0.25, cacheWrite5m: 12.5, cacheWrite1h: 20 },
  },
  {
    // Fable and Mythos, CURRENT generation (5.2) — $8 in / $40 out per Mtok, cache read $0.20,
    // writes 1.25× / 2× ($10 / $16): the CLI's `tier_8_40_cache_read_0_20`, shared by
    // `claude-fable-5-2` and the account-gated `claude-mythos-5-2` (claude-account-models.ts).
    // Also covers the floating alias `fable`, which resolves to whatever the installed CLI calls
    // the latest Fable — 5.2 today. An unrecognised future id (`claude-fable-6`) lands here
    // rather than on the older prices above; give it its own row when its price is known.
    match: /fable|mythos/i,
    w: { input: 8, output: 40, cacheRead: 0.2, cacheWrite5m: 10, cacheWrite1h: 16 },
  },
];

const DEFAULT: ModelWeights = SONNET_WEIGHTS;

/** A transcript record's `message.usage.speed`: `fast` when the turn ran in Claude Code's Fast
 *  mode, `standard` otherwise (also for older records that carry no field). */
export type Speed = "standard" | "fast";

/** Fast-mode price relative to standard, for EVERY token class (#4252). Every model that supports
 *  Fast — Fable 5.2, Mythos 5.2, Opus 5.5, Opus 5, Opus 4.8 — publishes a Fast input/output rate
 *  of exactly twice its standard rate ($16/$80, $8/$40, $10/$50), and "prompt caching multipliers
 *  apply on top of fast mode pricing", so cache reads and both cache-write TTLs double too. The
 *  CLI's own cost tables agree (`additionalModelCostsCache` `fast` entries and its built-in
 *  fallbacks). A future model whose Fast rate is not 2× needs its own override here. */
const FAST_PRICE_MULTIPLIER = 2;

function speedFactor(speed: Speed | undefined): number {
  return speed === "fast" ? FAST_PRICE_MULTIPLIER : 1;
}

const warned = new Set<string>();

function weightsFor(model: string): ModelWeights {
  for (const { match, w } of TABLE) if (match.test(model)) return w;
  // Sentinel ids like "<synthetic>" (synthetic/interrupt messages) carry no real pricing —
  // use the default weights silently instead of warning once per sentinel.
  if (/^<.+>$/.test(model)) return DEFAULT;
  if (!warned.has(model)) {
    warned.add(model);
    console.warn(`[usage] unknown model "${model}" — using default limit weights`);
  }
  return DEFAULT;
}

/** Cache-write portion of the weighted units (5m + 1h buckets, same scale as weightedUnits). */
export function cacheWriteUnits(
  c: { cacheWrite5m: number; cacheWrite1h: number },
  model: string,
): number {
  const w = weightsFor(model);
  return (c.cacheWrite5m * w.cacheWrite5m + c.cacheWrite1h * w.cacheWrite1h) / 1_000_000;
}

/** Weighted "limit units" for one usage record, in arbitrary (per-Mtok) units. A `fast` record
 *  is priced at the Fast rate ({@link FAST_PRICE_MULTIPLIER}); absent `speed` means standard. */
export function weightedUnits(
  c: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite5m: number;
    cacheWrite1h: number;
    speed?: Speed;
  },
  model: string,
): number {
  const w = weightsFor(model);
  return (
    ((c.input * w.input +
      c.output * w.output +
      c.cacheRead * w.cacheRead +
      c.cacheWrite5m * w.cacheWrite5m +
      c.cacheWrite1h * w.cacheWrite1h) /
      1_000_000) *
    speedFactor(c.speed)
  );
}

/** Absolute USD cost of a token bundle at list price — the money view of the same weighted
 *  units; displayed in /usage's api-key `$` column.
 *
 *  Intentional separation from `buildUsageBreakdown`: the spend breakdown — repo, total, AND
 *  per-task (#980) — sums per-record `weightedUnits` directly rather than calling `dollars()`
 *  on aggregate tokens. The accumulated `authoringUnits`/`satelliteUnits` ARE already list-price
 *  USD (`weightedUnits`, computed per-record from the full per-model + 5m/1h cache split), so
 *  re-pricing a task's flattened tokens with its single dominant model would diverge from the
 *  units shown in the same row and omit satellite units.
 *
 *  This function currently has no production caller and is retained as the documented canonical
 *  per-bundle money formula. `pricing-dollars.test.ts` pins `dollars(c) === weightedUnits(c)`
 *  so the two formulas cannot silently drift. */
export function dollars(
  c: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite5m: number;
    cacheWrite1h: number;
    speed?: Speed;
  },
  model: string,
): number {
  const w = weightsFor(model);
  return (
    ((c.input * w.input +
      c.output * w.output +
      c.cacheRead * w.cacheRead +
      c.cacheWrite5m * w.cacheWrite5m +
      c.cacheWrite1h * w.cacheWrite1h) /
      1_000_000) *
    speedFactor(c.speed)
  );
}

// ── Cold-resume estimate (#2042) ─────────────────────────────────────────────

/** A prompt-cache TTL. Subagents are always on 5m and are irrelevant here — a resume re-sends the
 *  main conversation. */
export type CacheTtl = "5m" | "1h";

/** The cache TTL a Shepherd session's MAIN conversation runs on, in both auth modes (#1159). Claude
 *  Code requests the one-hour TTL by itself only on a Claude subscription within the plan's
 *  included usage; in api-key mode `spawnSettingsOverlay` asks for it via `promptCacheTtl`. A
 *  subscription drawing on usage credits still drops to 5m — the one case this overstates. */
export const MAIN_SESSION_CACHE_TTL: CacheTtl = "1h";

/**
 * Tokens of a resumed session's prefix that stay cached even after its conversation has gone cold.
 *
 * A cold resume is NOT a full rebuild. Claude Code layers each request `system prompt → project
 * context → conversation`, and Shepherd runs many sessions against the same system prompt, so that
 * leading layer is continuously re-warmed by the rest of the herd while an individual session's
 * conversation body expires alone.
 *
 * Measured over 168 real cold resumes (>1h idle, >50% of context rebuilt) in a 211-transcript
 * corpus, the surviving prefix was p10 20.8k / p50 23.5k / p90 28.5k tokens — stable even across a
 * 675-hour gap. 24k is that median. Pricing the WHOLE context at the write rate instead would
 * overstate a 175k-context resume by ~14%.
 */
export const WARM_PREFIX_TOKENS = 24_000;

/**
 * Weighted units the NEXT turn into a cold session will cost: the surviving prefix is re-read at
 * the cache-read rate and everything beyond it is re-written at `ttl`'s cache-write rate.
 *
 * Validated against the same 168 resumes: predicted/actual p50 0.99x, 97% within ±33%.
 *
 * Built on the public `weightedUnits` rather than the private `weightsFor`, the same way
 * `accumulateCostRecord` isolates cacheRead-only units.
 */
export function coldResumeUnits(contextTokens: number, model: string, ttl: CacheTtl): number {
  if (contextTokens <= 0) return 0;
  const warm = Math.min(contextTokens, WARM_PREFIX_TOKENS);
  const rebuilt = contextTokens - warm;
  return weightedUnits(
    {
      input: 0,
      output: 0,
      cacheRead: warm,
      cacheWrite5m: ttl === "5m" ? rebuilt : 0,
      cacheWrite1h: ttl === "1h" ? rebuilt : 0,
    },
    model,
  );
}
