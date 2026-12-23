import type { Plugin, SolanaAgentKit } from "solana-agent-kit";
import { createActions } from "./actions.js";
import { BlockchainIQ, type EventRiskInput, type ExecutionWindowInput, type NetworkActivityInput } from "./api.js";
import { resolveSigner } from "./signer.js";
import { BiqX402Client, type BiqClientOptions } from "./x402.js";

export type BlockchainIQPluginOptions = BiqClientOptions;

/**
 * Create the Blockchain IQ plugin for Solana Agent Kit v2.
 *
 * The Base payer is taken from `options.signer`, else the agent's `evmWallet`, else
 * `config.ETHEREUM_PRIVATE_KEY`. Each plugin instance keeps its own spend ledger, so the
 * session budget applies per instance.
 *
 * ```ts
 * const agent = new SolanaAgentKit(wallet, rpcUrl, { ETHEREUM_PRIVATE_KEY: process.env.BIQ_EVM_PRIVATE_KEY })
 *   .use(createBlockchainIQPlugin({ maxPerCallUsd: 0.05, sessionBudgetUsd: 0.5 }));
 * const plan = await agent.methods.biqSolExecutionWindow(agent, { horizonHours: 12 });
 * ```
 */
export function createBlockchainIQPlugin(options: BlockchainIQPluginOptions = {}) {
  let api: BlockchainIQ | undefined;

  const getApi = (agent?: SolanaAgentKit): BlockchainIQ => {
    if (!api) api = new BlockchainIQ(new BiqX402Client({ ...options, signer: resolveSigner(options.signer, agent) }));
    return api;
  };

  const methods = {
    /** $0.01 market brief. */
    biqMarketBrief: (agent: SolanaAgentKit) => getApi(agent).marketBrief(),
    /** $0.01 execute / reduce / wait plan for a trade. */
    biqSolExecutionWindow: (agent: SolanaAgentKit, input: ExecutionWindowInput = {}) => getApi(agent).executionWindow(input),
    /** $0.05 event calendar. */
    biqEventRisk: (agent: SolanaAgentKit, input: EventRiskInput = {}) => getApi(agent).eventRisk(input),
    /** $0.03 on-chain activity for one chain. */
    biqNetworkActivity: (agent: SolanaAgentKit, input: NetworkActivityInput) => getApi(agent).networkActivity(input),
    /** Free: spend ledger and receipts. */
    biqSpendReport: (agent: SolanaAgentKit) => getApi(agent).client.spendReport(),
  };

  const plugin = {
    name: "blockchainiq",
    methods,
    actions: createActions(getApi, (agent) => getApi(agent).client.spendReport()),
    initialize(agent: SolanaAgentKit) {
      getApi(agent);
    },
  } satisfies Plugin;
  return plugin;
}

export default createBlockchainIQPlugin;

export { BlockchainIQ, toNetworkSlug, parseInput } from "./api.js";
export type { Paid, EventRiskInput, ExecutionWindowInput, NetworkActivityInput } from "./api.js";
export { BiqX402Client } from "./x402.js";
export type { BiqClientOptions, PaymentReceipt, SpendReport, BiqResult } from "./x402.js";
export { BiqError } from "./errors.js";
export type { BiqErrorCode } from "./errors.js";
export { planExecutionWindow, easternToUtc } from "./window.js";
export type { ExecutionWindowPlan, WindowOptions, WindowDecision, Blackout } from "./window.js";
export { evmWalletToSigner, resolveSigner } from "./signer.js";
export { atomicToUsd, usdToAtomic } from "./money.js";
export * from "./constants.js";
export type * from "./types.js";
