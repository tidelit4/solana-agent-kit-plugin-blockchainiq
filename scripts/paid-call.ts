/**
 * Make one real paid call through the plugin, inside a real SolanaAgentKit.
 *
 *   BIQ_EVM_PRIVATE_KEY=0x... npm run paid-call                 # BIQ_SOL_EXECUTION_WINDOW, $0.01
 *   BIQ_EVM_PRIVATE_KEY=0x... npm run paid-call -- BIQ_MARKET_BRIEF
 *   BIQ_EVM_PRIVATE_KEY=0x... npm run paid-call -- BIQ_NETWORK_ACTIVITY '{"chain":"sol"}'
 *
 * Or put the key in a .env file (git-ignored) and run `npm run paid-call:env`.
 * The key pays USDC on Base and never leaves this process. No SOL is needed: the kit's Solana
 * wallet is a throwaway keypair because this plugin only buys data.
 */
import { Keypair } from "@solana/web3.js";
import { KeypairWallet, SolanaAgentKit } from "solana-agent-kit";
import { pathToFileURL } from "node:url";
import { createBlockchainIQPlugin } from "../src/index.js";

export interface PaidCallOptions {
  privateKey: string;
  action?: string;
  input?: Record<string, unknown>;
  sessionBudgetUsd?: number;
  rpcUrl?: string;
}

export async function runPaidCall(o: PaidCallOptions): Promise<Record<string, any>> {
  const rpc = o.rpcUrl ?? "https://api.mainnet-beta.solana.com";
  const kit = new SolanaAgentKit(new KeypairWallet(Keypair.generate(), rpc), rpc, { ETHEREUM_PRIVATE_KEY: o.privateKey });
  const agent = kit.use(createBlockchainIQPlugin({ maxPerCallUsd: 0.05, sessionBudgetUsd: o.sessionBudgetUsd ?? 0.05 }));
  const name = o.action ?? "BIQ_SOL_EXECUTION_WINDOW";
  const action = agent.actions.find((a) => a.name === name);
  if (!action) throw new Error(`unknown action ${name}; choose one of ${agent.actions.map((a) => a.name).join(", ")}`);
  const result = await action.handler(agent, o.input ?? {});
  const spend = agent.methods.biqSpendReport(agent);
  return { action: name, result, spend };
}

async function main() {
  const pk = process.env.BIQ_EVM_PRIVATE_KEY;
  if (!pk) {
    console.error("Set BIQ_EVM_PRIVATE_KEY to a Base key holding a little USDC (see README).");
    process.exit(2);
  }
  const [action, json] = process.argv.slice(2);
  const input = json ? (JSON.parse(json) as Record<string, unknown>) : undefined;
  const out = await runPaidCall({ privateKey: pk, action, input });
  console.log(JSON.stringify(out, null, 2));
  const tx = out.result?.paymentTx;
  if (tx) console.log(`\nPaid. Settlement tx: https://basescan.org/tx/${tx}`);
  if (out.result?.status !== "success") process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
