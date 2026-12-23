import type { BriefEvent, MarketBrief } from "./types.js";

const ET_ZONE = "America/New_York";
const MIN = 60_000;
const HOUR = 60 * MIN;

/** Offset of US Eastern time from UTC at the given instant, in minutes (-300 in winter, -240 in summer). */
function easternOffsetMinutes(instantMs: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: ET_ZONE,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(instantMs));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((asUtc - instantMs) / MIN);
}

/**
 * Convert a Blockchain IQ calendar date + time (US Eastern wall clock, "YYYY-MM-DD" and "HH:MM")
 * to a UTC Date, handling the EST/EDT switch. Returns null for malformed input.
 */
export function easternToUtc(date: string, time = "00:00"): Date | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const t = /^(\d{2}):(\d{2})$/.exec(time);
  if (!d || !t) return null;
  const [y, mo, da, h, mi] = [Number(d[1]), Number(d[2]), Number(d[3]), Number(t[1]), Number(t[2])];
  if (mo < 1 || mo > 12 || da < 1 || da > 31 || h > 23 || mi > 59) return null;
  const wall = Date.UTC(y, mo - 1, da, h, mi);
  let utc = wall - easternOffsetMinutes(wall) * MIN;
  utc = wall - easternOffsetMinutes(utc) * MIN; // second pass settles DST edges
  return new Date(utc);
}

export type CoinSymbol = "btc" | "eth" | "sol" | "xrp";

export interface WindowOptions {
  /** Coin to plan for. Default "sol". The brief covers btc, eth, sol and xrp. */
  symbol?: CoinSymbol;
  /** How far ahead the trade (or the position it opens) matters, in hours. Default 24. */
  horizonHours?: number;
  /** Lowest event importance (1-3) that creates a blackout. Default 3. */
  minImportance?: 1 | 2 | 3;
  /** Minutes before a timed event when executing is unwise. Default 60. */
  blackoutBeforeMin?: number;
  /** Minutes after a timed event while the market digests it. Default 120. */
  blackoutAfterMin?: number;
  /** |24h move| at or above this percentage halves the size. Default 5. */
  volatilityThresholdPct?: number;
  /** Refuse to plan on a brief older than this many minutes. Default 30. */
  maxDataAgeMin?: number;
  /** Clock override (tests). */
  now?: Date;
}

export type WindowDecision = "EXECUTE_NOW" | "EXECUTE_REDUCED" | "WAIT" | "NO_DATA";

export interface Blackout {
  title: string;
  importance: number;
  eventAt: string;
  start: string;
  end: string;
}

export interface ExecutionWindowPlan {
  symbol: CoinSymbol;
  decision: WindowDecision;
  /** Fraction of the intended size to use now: 1, 0.5, 0.25 or 0. */
  sizeMultiplier: number;
  /** When the current or upcoming blackout ends (ISO, UTC), if one applies. */
  nextSafeAt: string | null;
  reasons: string[];
  blackouts: Blackout[];
  undatedEvents: { title: string; date: string; importance: number }[];
  market: {
    price: number | null;
    change24h: number | null;
    change7d: number | null;
    asOf: string;
    dataAgeMin: number | null;
  };
  briefFlags: string[];
  disclaimer: string;
}

export const DEFAULT_WINDOW_OPTIONS = {
  symbol: "sol" as CoinSymbol,
  horizonHours: 24,
  minImportance: 3 as 1 | 2 | 3,
  blackoutBeforeMin: 60,
  blackoutAfterMin: 120,
  volatilityThresholdPct: 5,
  maxDataAgeMin: 30,
};

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Decide whether an agent should execute a trade in `symbol` now, at reduced size, or wait,
 * from one Blockchain IQ market brief ($0.01). Pure and deterministic given `now`.
 *
 * Rules:
 *  - NO_DATA if the coin is missing, unpriced, or the brief is stale.
 *  - WAIT while inside a blackout: [event - before, event + after] for each timed event with
 *    importance >= minImportance (overlapping windows are merged); nextSafeAt is when it ends.
 *  - Halve the size if a blackout starts, or an undated important event falls, inside the horizon.
 *  - Halve the size again if |24h move| >= volatilityThresholdPct.
 */
export function planExecutionWindow(brief: MarketBrief, options: WindowOptions = {}): ExecutionWindowPlan {
  const o = { ...DEFAULT_WINDOW_OPTIONS, ...stripUndefined(options) };
  const nowMs = (options.now ?? new Date()).getTime();
  const horizonEnd = nowMs + o.horizonHours * HOUR;
  const reasons: string[] = [];

  const coin = brief.coins.find((c) => c.symbol.toLowerCase() === o.symbol);
  const asOfMs = Date.parse(brief.asOf);
  const dataAgeMin = Number.isFinite(asOfMs) ? Math.max(0, Math.round((nowMs - asOfMs) / MIN)) : null;

  const relevant = brief.events.filter((e) => e.importance >= o.minImportance);
  const { blackouts, undated } = buildBlackouts(relevant, o.blackoutBeforeMin, o.blackoutAfterMin);
  const activeBlackouts = blackouts.filter((b) => b.endMs > nowMs);
  const undatedInHorizon = undated.filter((e) => {
    const dayStart = easternToUtc(e.date, "00:00");
    if (!dayStart) return false;
    const dayEnd = dayStart.getTime() + 24 * HOUR;
    return dayEnd > nowMs && dayStart.getTime() < horizonEnd;
  });

  const base: Omit<ExecutionWindowPlan, "decision" | "sizeMultiplier" | "nextSafeAt"> = {
    symbol: o.symbol,
    reasons,
    blackouts: activeBlackouts.map((b) => ({ title: b.title, importance: b.importance, eventAt: iso(b.eventMs), start: iso(b.startMs), end: iso(b.endMs) })),
    undatedEvents: undatedInHorizon.map((e) => ({ title: e.title, date: e.date, importance: e.importance })),
    market: { price: coin?.price ?? null, change24h: coin?.change24h ?? null, change7d: coin?.change7d ?? null, asOf: brief.asOf, dataAgeMin },
    briefFlags: brief.flags,
    disclaimer: "Advisory output from market data; not investment advice. The plugin never places trades.",
  };

  if (!coin || coin.price === null) {
    reasons.push(`the brief has no price for ${o.symbol.toUpperCase()}`);
    return { ...base, decision: "NO_DATA", sizeMultiplier: 0, nextSafeAt: null };
  }
  if (dataAgeMin === null || dataAgeMin > o.maxDataAgeMin) {
    reasons.push(`the brief is ${dataAgeMin ?? "of unknown"} minutes old (limit ${o.maxDataAgeMin})`);
    return { ...base, decision: "NO_DATA", sizeMultiplier: 0, nextSafeAt: null };
  }

  const current = activeBlackouts.find((b) => b.startMs <= nowMs);
  if (current) {
    reasons.push(`inside the blackout for "${current.title}" (importance ${current.importance}) at ${iso(current.eventMs)}`);
    return { ...base, decision: "WAIT", sizeMultiplier: 0, nextSafeAt: iso(current.endMs) };
  }

  let size = 1;
  let nextSafeAt: string | null = null;
  const upcoming = activeBlackouts.find((b) => b.startMs < horizonEnd);
  if (upcoming) {
    size *= 0.5;
    nextSafeAt = iso(upcoming.endMs);
    const hrs = ((upcoming.startMs - nowMs) / HOUR).toFixed(1);
    reasons.push(`"${upcoming.title}" blackout starts in ${hrs}h, inside the ${o.horizonHours}h horizon`);
  } else if (undatedInHorizon.length > 0) {
    size *= 0.5;
    reasons.push(`undated importance-${undatedInHorizon[0]!.importance} event inside the horizon: "${undatedInHorizon[0]!.title}" (${undatedInHorizon[0]!.date})`);
  }
  if (coin.change24h !== null && Math.abs(coin.change24h) >= o.volatilityThresholdPct) {
    size *= 0.5;
    reasons.push(`${o.symbol.toUpperCase()} moved ${coin.change24h}% in 24h (threshold ${o.volatilityThresholdPct}%)`);
  }
  if (size === 1) reasons.push("no qualifying event in the horizon and the 24h move is below the threshold");
  return { ...base, decision: size === 1 ? "EXECUTE_NOW" : "EXECUTE_REDUCED", sizeMultiplier: size, nextSafeAt };
}

interface InternalBlackout {
  title: string;
  importance: number;
  eventMs: number;
  startMs: number;
  endMs: number;
}

function buildBlackouts(events: BriefEvent[], beforeMin: number, afterMin: number) {
  const timed: InternalBlackout[] = [];
  const undated: BriefEvent[] = [];
  for (const e of events) {
    const at = e.time ? easternToUtc(e.date, e.time) : null;
    if (!at) {
      undated.push(e);
      continue;
    }
    const ms = at.getTime();
    timed.push({ title: e.title, importance: e.importance, eventMs: ms, startMs: ms - beforeMin * MIN, endMs: ms + afterMin * MIN });
  }
  timed.sort((a, b) => a.startMs - b.startMs);
  // Merge overlapping windows so "next safe" never lands inside a following blackout.
  const merged: InternalBlackout[] = [];
  for (const b of timed) {
    const last = merged[merged.length - 1];
    if (last && b.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, b.endMs);
      last.title = `${last.title} + ${b.title}`;
      last.importance = Math.max(last.importance, b.importance);
    } else {
      merged.push({ ...b });
    }
  }
  return { blackouts: merged, undated };
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
