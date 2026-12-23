import { test } from "node:test";
import assert from "node:assert/strict";
import { easternToUtc, planExecutionWindow } from "../src/window.js";
import type { MarketBrief } from "../src/types.js";

// 2026-12-22 is in EST (UTC-5).
const NOW = new Date("2026-12-22T12:00:00Z"); // 07:00 ET

function brief(over: Partial<MarketBrief> = {}): MarketBrief {
  return {
    asOf: "2026-12-22T11:55:00Z",
    coins: [{ coinId: "solana", symbol: "sol", price: 124.5, change24h: -1.2, change7d: 3, change30d: -5, marketCapRank: 5, priceSource: "biq" }],
    events: [],
    flags: [],
    ...over,
  };
}

test("easternToUtc handles EST, EDT and the DST switch", () => {
  assert.equal(easternToUtc("2026-12-22", "08:30")?.toISOString(), "2026-12-22T13:30:00.000Z");
  assert.equal(easternToUtc("2026-07-15", "08:30")?.toISOString(), "2026-07-15T12:30:00.000Z");
  assert.equal(easternToUtc("2026-03-08", "03:00")?.toISOString(), "2026-03-08T07:00:00.000Z"); // first EDT hour
  assert.equal(easternToUtc("2026-11-01", "12:00")?.toISOString(), "2026-11-01T17:00:00.000Z"); // back on EST
  assert.equal(easternToUtc("2026-13-01", "08:30"), null);
  assert.equal(easternToUtc("tomorrow", "08:30"), null);
  assert.equal(easternToUtc("2026-12-22", "8:30"), null);
});

test("EXECUTE_NOW when nothing important is near and the market is calm", () => {
  const p = planExecutionWindow(brief(), { now: NOW });
  assert.equal(p.decision, "EXECUTE_NOW");
  assert.equal(p.sizeMultiplier, 1);
  assert.equal(p.nextSafeAt, null);
  assert.equal(p.market.price, 124.5);
});

test("WAIT inside the blackout, safe again 120 min after the event", () => {
  const p = planExecutionWindow(brief({ events: [{ date: "2026-12-22", time: "07:30", title: "CPI", category: "Macro", importance: 3 }] }), { now: NOW });
  assert.equal(p.decision, "WAIT");
  assert.equal(p.sizeMultiplier, 0);
  assert.equal(p.nextSafeAt, "2026-12-22T14:30:00.000Z"); // 12:30Z + 120 min
});

test("overlapping blackouts merge so nextSafeAt is truly clear", () => {
  const events = [
    { date: "2026-12-22", time: "07:30", title: "CPI", importance: 3 },
    { date: "2026-12-22", time: "09:00", title: "Jobless claims", importance: 3 },
  ];
  const p = planExecutionWindow(brief({ events }), { now: NOW });
  assert.equal(p.decision, "WAIT");
  assert.equal(p.nextSafeAt, "2026-12-22T16:00:00.000Z"); // 14:00Z + 120 min
  assert.equal(p.blackouts.length, 1);
  assert.match(p.blackouts[0]!.title, /CPI \+ Jobless claims/);
});

test("EXECUTE_REDUCED when an event falls inside the horizon", () => {
  const p = planExecutionWindow(brief({ events: [{ date: "2026-12-22", time: "14:00", title: "FOMC", importance: 3 }] }), { now: NOW, horizonHours: 24 });
  assert.equal(p.decision, "EXECUTE_REDUCED");
  assert.equal(p.sizeMultiplier, 0.5);
  assert.equal(p.nextSafeAt, "2026-12-22T21:00:00.000Z");
  // A short horizon ignores it.
  const q = planExecutionWindow(brief({ events: [{ date: "2026-12-22", time: "14:00", title: "FOMC", importance: 3 }] }), { now: NOW, horizonHours: 2 });
  assert.equal(q.decision, "EXECUTE_NOW");
});

test("a big 24h move halves the size again", () => {
  const b = brief({
    coins: [{ coinId: "solana", symbol: "sol", price: 110, change24h: -8.4, change7d: -12, change30d: -20, marketCapRank: 5 }],
    events: [{ date: "2026-12-22", time: "14:00", title: "FOMC", importance: 3 }],
  });
  const p = planExecutionWindow(b, { now: NOW });
  assert.equal(p.decision, "EXECUTE_REDUCED");
  assert.equal(p.sizeMultiplier, 0.25);
  assert.equal(p.reasons.length, 2);
});

test("importance filter", () => {
  const b = brief({ events: [{ date: "2026-12-22", time: "07:30", title: "Retail sales", importance: 2 }] });
  assert.equal(planExecutionWindow(b, { now: NOW }).decision, "EXECUTE_NOW");
  assert.equal(planExecutionWindow(b, { now: NOW, minImportance: 2 }).decision, "WAIT");
});

test("past events do not block", () => {
  const b = brief({ events: [{ date: "2026-12-21", time: "08:30", title: "PPI", importance: 3 }] });
  assert.equal(planExecutionWindow(b, { now: NOW }).decision, "EXECUTE_NOW");
});

test("undated important event inside the horizon reduces size", () => {
  const b = brief({ events: [{ date: "2026-12-22", time: null, title: "Token unlock", importance: 3 }] });
  const p = planExecutionWindow(b, { now: NOW });
  assert.equal(p.decision, "EXECUTE_REDUCED");
  assert.equal(p.undatedEvents.length, 1);
});

test("NO_DATA when the brief is stale or the coin is missing", () => {
  assert.equal(planExecutionWindow(brief({ asOf: "2026-12-22T10:00:00Z" }), { now: NOW }).decision, "NO_DATA");
  assert.equal(planExecutionWindow(brief(), { now: NOW, symbol: "xrp" }).decision, "NO_DATA");
  const unpriced = brief({ coins: [{ coinId: "solana", symbol: "sol", price: null, change24h: null, change7d: null, change30d: null, marketCapRank: null }] });
  assert.equal(planExecutionWindow(unpriced, { now: NOW }).decision, "NO_DATA");
});

test("custom blackout widths", () => {
  const b = brief({ events: [{ date: "2026-12-22", time: "07:30", title: "CPI", importance: 3 }] });
  const p = planExecutionWindow(b, { now: NOW, blackoutBeforeMin: 15, blackoutAfterMin: 30 });
  assert.equal(p.decision, "EXECUTE_REDUCED"); // 12:00Z is before 12:15Z
  assert.equal(p.nextSafeAt, "2026-12-22T13:00:00.000Z");
});
