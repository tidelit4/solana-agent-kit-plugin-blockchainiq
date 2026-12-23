import { z } from "zod";
import { EXPECTED_PRICE_ATOMIC, NETWORK_SLUGS } from "./constants.js";
import { BiqError } from "./errors.js";
import {
  eventRiskSchema,
  marketBriefSchema,
  networkActivitySchema,
  type BiqEnvelope,
  type EventRisk,
  type MarketBrief,
  type NetworkActivity,
} from "./types.js";
import { planExecutionWindow, type ExecutionWindowPlan } from "./window.js";
import type { BiqX402Client, PaymentReceipt } from "./x402.js";

/** What every paid helper returns: the data, the receipt (tx hash) and any warnings. */
export interface Paid<T> {
  data: T;
  receipt: PaymentReceipt | null;
  warnings: string[];
  source: string;
  disclaimer: string;
}

const SYMBOL_TO_SLUG: Record<string, (typeof NETWORK_SLUGS)[number]> = {
  apt: "aptos-network",
  arb: "arbitrum-network",
  avax: "avalanche-network",
  btc: "bitcoin-network",
  bnb: "bnb-network",
  cro: "cronos-network",
  eth: "ethereum-network",
  ftm: "fantom-network",
  inj: "injective-network",
  mnt: "mantle-network",
  near: "near-network",
  op: "optimism-network",
  pol: "polygon-network",
  matic: "polygon-network",
  hash: "provenance-network",
  sol: "solana-network",
  xlm: "stellar-network",
  sui: "sui-network",
  xtz: "tezos-network",
  ton: "ton-network",
  trx: "tron-network",
  xrp: "xrp-ledger",
};

/** Normalise "SOL", "solana", "solana-network" -> "solana-network"; null if unknown. */
export function toNetworkSlug(input: string): (typeof NETWORK_SLUGS)[number] | null {
  const s = input.trim().toLowerCase();
  if ((NETWORK_SLUGS as readonly string[]).includes(s)) return s as (typeof NETWORK_SLUGS)[number];
  if (SYMBOL_TO_SLUG[s]) return SYMBOL_TO_SLUG[s]!;
  const named = `${s}-network`;
  if ((NETWORK_SLUGS as readonly string[]).includes(named)) return named as (typeof NETWORK_SLUGS)[number];
  if (s === "xrp-ledger" || s === "ripple") return "xrp-ledger";
  return null;
}

export const marketBriefInput = z.object({}).strict();

export const eventRiskInput = z
  .object({
    days: z.number().int().min(1).max(90).optional().describe("Window length in days, 1-90 (default 7)"),
    minImportance: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional().describe("Lowest importance to include: 1, 2 or 3"),
  })
  .strict();

export const networkActivityInput = z
  .object({
    chain: z
      .string()
      .min(2)
      .max(40)
      .refine((c) => toNetworkSlug(c) !== null, { message: `unknown chain; use a symbol (sol, btc, eth...) or one of: ${NETWORK_SLUGS.join(", ")}` })
      .describe("Chain symbol (sol, btc, eth, xrp...) or dashboard slug (solana-network...)"),
  })
  .strict();

export const executionWindowInput = z
  .object({
    symbol: z.enum(["btc", "eth", "sol", "xrp"]).optional().describe("Coin to plan for (default sol)"),
    horizonHours: z.number().min(0.25).max(168).optional().describe("Hours ahead that matter for this trade (default 24)"),
    minImportance: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional().describe("Lowest event importance that blocks execution (default 3)"),
    blackoutBeforeMin: z.number().int().min(0).max(1440).optional().describe("Minutes before an event to avoid (default 60)"),
    blackoutAfterMin: z.number().int().min(0).max(1440).optional().describe("Minutes after an event to avoid (default 120)"),
    volatilityThresholdPct: z.number().min(0.1).max(100).optional().describe("24h move that halves the size (default 5)"),
    maxDataAgeMin: z.number().int().min(1).max(1440).optional().describe("Max brief age in minutes (default 30)"),
  })
  .strict();

export type EventRiskInput = z.infer<typeof eventRiskInput>;
export type NetworkActivityInput = z.infer<typeof networkActivityInput>;
export type ExecutionWindowInput = z.infer<typeof executionWindowInput>;

/** Parse untrusted input (LLM tool calls skip schema validation in some adapters). */
export function parseInput<S extends z.ZodTypeAny>(schema: S, input: unknown): z.infer<S> {
  const r = schema.safeParse(input ?? {});
  if (!r.success) {
    const msg = r.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
    throw new BiqError("BAD_INPUT", msg, { issues: r.error.issues });
  }
  return r.data;
}

function unwrap<S extends z.ZodTypeAny>(schema: S, body: unknown, resource: string): { data: z.infer<S>; source: string; disclaimer: string } {
  const env = body as Partial<BiqEnvelope<unknown>> | null;
  if (!env || typeof env !== "object" || !("data" in env)) throw new BiqError("BAD_RESPONSE", `${resource}: response has no data field`);
  const r = schema.safeParse(env.data);
  if (!r.success) throw new BiqError("BAD_RESPONSE", `${resource}: unexpected data shape: ${r.error.issues[0]?.message ?? "invalid"}`);
  return { data: r.data, source: String(env.source ?? "Blockchain IQ"), disclaimer: String(env.disclaimer ?? "") };
}

/** Typed helpers over the Blockchain IQ x402 resources this plugin uses. */
export class BlockchainIQ {
  constructor(readonly client: BiqX402Client) {}

  /** GET /brief ($0.01): BTC, ETH, SOL, XRP prices and moves, events in the next 48h, risk flags. */
  async marketBrief(): Promise<Paid<MarketBrief>> {
    const r = await this.client.get("/brief", { expectedAtomic: EXPECTED_PRICE_ATOMIC.brief });
    return { ...unwrap(marketBriefSchema, r.body, "/brief"), receipt: r.receipt, warnings: r.warnings };
  }

  /** GET /event-risk ($0.05): scheduled market-moving events for the next N days. */
  async eventRisk(input: EventRiskInput = {}): Promise<Paid<EventRisk>> {
    const { days, minImportance } = parseInput(eventRiskInput, input);
    const r = await this.client.get("/event-risk", { query: { days, minImportance }, expectedAtomic: EXPECTED_PRICE_ATOMIC["event-risk"] });
    return { ...unwrap(eventRiskSchema, r.body, "/event-risk"), receipt: r.receipt, warnings: r.warnings };
  }

  /** GET /network/{chain} ($0.03): weekly on-chain activity and 7-day changes for one chain. */
  async networkActivity(input: NetworkActivityInput): Promise<Paid<NetworkActivity>> {
    const { chain } = parseInput(networkActivityInput, input);
    const slug = toNetworkSlug(chain)!;
    const r = await this.client.get(`/network/${encodeURIComponent(slug)}`, { expectedAtomic: EXPECTED_PRICE_ATOMIC.network });
    return { ...unwrap(networkActivitySchema, r.body, `/network/${slug}`), receipt: r.receipt, warnings: r.warnings };
  }

  /** One $0.01 brief turned into an execute / reduce / wait decision for a trade. */
  async executionWindow(input: ExecutionWindowInput = {}, now?: Date): Promise<Paid<ExecutionWindowPlan>> {
    const opts = parseInput(executionWindowInput, input);
    const brief = await this.marketBrief();
    return { ...brief, data: planExecutionWindow(brief.data, { ...opts, now }) };
  }
}
