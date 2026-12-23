import type { Action, SolanaAgentKit } from "solana-agent-kit";
import { z } from "zod";
import { eventRiskInput, executionWindowInput, marketBriefInput, networkActivityInput, parseInput, type BlockchainIQ, type Paid } from "./api.js";
import { BiqError } from "./errors.js";
import type { SpendReport } from "./x402.js";

type ApiGetter = (agent: SolanaAgentKit) => BlockchainIQ;

function ok<T>(r: Paid<T>, price: string): Record<string, unknown> {
  return {
    status: "success",
    price,
    data: r.data,
    paymentTx: r.receipt?.transaction ?? null,
    receipt: r.receipt,
    warnings: r.warnings,
    source: r.source,
    disclaimer: r.disclaimer,
  };
}

function fail(e: unknown): Record<string, unknown> {
  if (e instanceof BiqError) return { status: "error", code: e.code, message: e.message, details: e.details };
  return { status: "error", code: "EXECUTION_ERROR", message: (e as Error)?.message ?? String(e) };
}

/** Wrap a handler: validate input ourselves (LangChain tools skip it), never throw into the agent loop. */
function guarded<S extends z.ZodTypeAny>(schema: S, run: (agent: SolanaAgentKit, input: z.infer<S>) => Promise<Record<string, unknown>>) {
  return async (agent: SolanaAgentKit, input: Record<string, any>) => {
    try {
      return await run(agent, parseInput(schema, input));
    } catch (e) {
      return fail(e);
    }
  };
}

export function createActions(getApi: ApiGetter, spendReport: (agent: SolanaAgentKit) => SpendReport): Action[] {
  const marketBrief: Action = {
    name: "BIQ_MARKET_BRIEF",
    similes: ["crypto market brief", "market overview", "what is the market doing", "btc eth sol xrp prices"],
    description:
      "Buy Blockchain IQ's market brief for $0.01 USDC (paid on Base via x402): BTC, ETH, SOL and XRP price with 24h/7d/30d moves and rank, scheduled macro and crypto events in the next 48 hours, and short risk flags. Use as the opening call of a trading or research loop.",
    examples: [
      [
        {
          input: {},
          output: { status: "success", price: "$0.01", data: { asOf: "2026-12-21T21:30:00.000Z", coins: [{ symbol: "sol", price: 123.4, change24h: -1.2 }], events: [], flags: [] } },
          explanation: "Get the current market brief before deciding anything.",
        },
      ],
    ],
    schema: marketBriefInput,
    handler: guarded(marketBriefInput, async (agent) => ok(await getApi(agent).marketBrief(), "$0.01")),
  };

  const executionWindow: Action = {
    name: "BIQ_SOL_EXECUTION_WINDOW",
    similes: ["is now a good time to trade sol", "should I swap now", "trade timing", "event blackout check", "execution window"],
    description:
      "Decide whether to execute a SOL (or BTC/ETH/XRP) trade now, at reduced size, or wait, from one $0.01 Blockchain IQ brief. Builds blackout windows around high-importance scheduled events (CPI, FOMC, jobs...), halves size if an event falls inside the trade horizon or the 24h move is large, and returns when it is next safe. Advisory only: it never trades. Call it before a swap.",
    examples: [
      [
        {
          input: { symbol: "sol", horizonHours: 12 },
          output: { status: "success", price: "$0.01", data: { decision: "WAIT", sizeMultiplier: 0, nextSafeAt: "2026-12-22T15:30:00.000Z", reasons: ["inside the blackout for \"Consumer Price Index (CPI)\""] } },
          explanation: "A CPI release is 40 minutes away, so the agent should hold off until the blackout ends.",
        },
      ],
    ],
    schema: executionWindowInput,
    handler: guarded(executionWindowInput, async (agent, input) => ok(await getApi(agent).executionWindow(input), "$0.01")),
  };

  const eventRisk: Action = {
    name: "BIQ_EVENT_RISK",
    similes: ["economic calendar", "upcoming macro events", "fomc cpi dates", "event risk"],
    description:
      "Buy Blockchain IQ's event-risk calendar for $0.05 USDC (Base, x402): US data releases with times, FOMC/ECB/BoJ decisions, Treasury auctions and dated crypto/regulatory milestones for the next N days (1-90), each with importance 1-3 and its official source.",
    examples: [
      [
        {
          input: { days: 7, minImportance: 3 },
          output: { status: "success", price: "$0.05", data: { from: "2026-12-21", days: 7, events: [{ date: "2026-12-23", time: "08:30", title: "GDP", importance: 3 }] } },
          explanation: "List only the top-importance events of the next week.",
        },
      ],
    ],
    schema: eventRiskInput,
    handler: guarded(eventRiskInput, async (agent, input) => ok(await getApi(agent).eventRisk(input), "$0.05")),
  };

  const networkActivity: Action = {
    name: "BIQ_NETWORK_ACTIVITY",
    similes: ["solana network activity", "on-chain activity", "chain metrics", "active addresses"],
    description:
      "Buy one chain's on-chain activity from Blockchain IQ for $0.03 USDC (Base, x402): latest weekly value and 7-day change for each metric (transactions, active addresses, fees...), ranked tables and the analyst's read. Accepts a symbol (sol, btc, eth, xrp...) or a dashboard slug.",
    examples: [
      [
        {
          input: { chain: "sol" },
          output: { status: "success", price: "$0.03", data: { dashboardSlug: "solana-network", metrics: [{ panelSlug: "weekly-transactions", change7dPct: 2.1 }] } },
          explanation: "Check whether Solana usage is rising or falling this week.",
        },
      ],
    ],
    schema: networkActivityInput,
    handler: guarded(networkActivityInput, async (agent, input) => ok(await getApi(agent).networkActivity(input), "$0.03")),
  };

  const spend = z.object({}).strict();
  const spendStatus: Action = {
    name: "BIQ_SPEND_STATUS",
    similes: ["how much have I spent on data", "x402 budget", "payment receipts"],
    description: "Free. Show this session's Blockchain IQ spending: per-call cap, budget, amount spent, remaining, and every payment receipt with its Base transaction hash.",
    examples: [[{ input: {}, output: { status: "success", spentUsd: "0.010000", remainingUsd: "0.990000", paidCalls: 1 }, explanation: "Check the budget before another paid call." }]],
    schema: spend,
    handler: guarded(spend, async (agent) => ({ status: "success", ...spendReport(agent) })),
  };

  return [marketBrief, executionWindow, eventRisk, networkActivity, spendStatus];
}
