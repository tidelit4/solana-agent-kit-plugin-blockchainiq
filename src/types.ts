import { z } from "zod";

/** Every Blockchain IQ response wraps its payload like this. */
export interface BiqEnvelope<T> {
  source: string;
  disclaimer: string;
  terms: string;
  data: T;
  [extra: string]: unknown;
}

const num = z.number().nullable();

export const briefCoinSchema = z
  .object({
    coinId: z.string(),
    symbol: z.string(),
    price: num,
    change24h: num,
    change7d: num,
    change30d: num,
    marketCapRank: num,
    priceSource: z.string().optional(),
  })
  .passthrough();

export const briefEventSchema = z
  .object({
    date: z.string(),
    time: z.string().nullable().optional(),
    title: z.string(),
    category: z.string().optional(),
    importance: z.number(),
  })
  .passthrough();

export const marketBriefSchema = z
  .object({
    asOf: z.string(),
    coins: z.array(briefCoinSchema),
    events: z.array(briefEventSchema),
    flags: z.array(z.string()),
  })
  .passthrough();

export const riskEventSchema = briefEventSchema
  .extend({
    id: z.string().optional(),
    region: z.string().optional(),
    firm: z.boolean().optional(),
    source: z.string().optional(),
    sourceUrl: z.string().optional(),
  })
  .passthrough();

export const eventRiskSchema = z
  .object({
    from: z.string(),
    days: z.number(),
    events: z.array(riskEventSchema),
    highImportance: z.number().optional(),
  })
  .passthrough();

export const networkActivitySchema = z
  .object({
    dashboardSlug: z.string(),
    title: z.string().optional(),
    chain: z.string().optional(),
    metrics: z.array(
      z
        .object({
          panelSlug: z.string(),
          title: z.string().optional(),
          unit: z.string().optional(),
          latest: z.object({ t: z.string(), v: z.number().nullable() }).passthrough().nullable().optional(),
          prior: z.object({ t: z.string(), v: z.number().nullable() }).passthrough().nullable().optional(),
          change7dPct: z.number().nullable().optional(),
        })
        .passthrough(),
    ),
    rankings: z.array(z.unknown()).optional(),
    analystReads: z.record(z.string()).optional(),
    refreshedAt: z.string().optional(),
  })
  .passthrough();

export type BriefCoin = z.infer<typeof briefCoinSchema>;
export type BriefEvent = z.infer<typeof briefEventSchema>;
export type MarketBrief = z.infer<typeof marketBriefSchema>;
export type RiskEvent = z.infer<typeof riskEventSchema>;
export type EventRisk = z.infer<typeof eventRiskSchema>;
export type NetworkActivity = z.infer<typeof networkActivitySchema>;
