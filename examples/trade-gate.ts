/**
 * Example: gate a SOL trade on Blockchain IQ's event calendar, and expose the plugin to an LLM.
 *
 *   BIQ_EVM_PRIVATE_KEY=0x... npm run example        # one $0.01 call
 *   npm run example                                  # no key: shows the tools and the NO_SIGNER path
 *
 * Nothing here trades. Where the comment says so, a real agent would call its swap action
 * (for example the token plugin's `trade`) with `amount * plan.sizeMultiplier`.
 */
import { Keypair } from "@solana/web3.js";
import { KeypairWallet, SolanaAgentKit, createVercelAITools } from "solana-agent-kit";
import { createBlockchainIQPlugin } from "../src/index.js";

const rpc = process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com";
const kit = new SolanaAgentKit(new KeypairWallet(Keypair.generate(), rpc), rpc, {
  ETHEREUM_PRIVATE_KEY: process.env.BIQ_EVM_PRIVATE_KEY, // pays USDC on Base; optional for free features
});
const agent = kit.use(createBlockchainIQPlugin({ maxPerCallUsd: 0.02, sessionBudgetUsd: 0.05 }));

// 1) Hand the actions to an LLM framework. With the Vercel AI SDK:
//    await generateText({ model: openai("gpt-4o-mini"), tools, maxSteps: 4, prompt: "Is now a good time to buy 2 SOL?" })
const tools = createVercelAITools(agent, agent.actions); // keyed "0", "1", ... with id = action name
console.log("Tools an LLM can call:", Object.values(tools).map((t) => (t as { id?: string }).id));

// 2) Or call the plugin directly in a deterministic loop.
const intendedSol = 2;
try {
  const plan = await agent.methods.biqSolExecutionWindow(agent, { horizonHours: 6 });
  const { decision, sizeMultiplier, nextSafeAt, reasons } = plan.data;
  console.log({ decision, sizeMultiplier, nextSafeAt, reasons, paymentTx: plan.receipt?.transaction });
  if (decision === "EXECUTE_NOW" || decision === "EXECUTE_REDUCED") {
    console.log(`Would swap ${intendedSol * sizeMultiplier} SOL now.`); // <- call your swap action here
  } else if (decision === "WAIT") {
    console.log(`Would wait until ${nextSafeAt} and ask again.`);
  } else {
    console.log("No fresh data: do nothing.");
  }
} catch (e) {
  console.log("Paid call not made:", (e as Error).message);
}
console.log("Spend so far:", agent.methods.biqSpendReport(agent).spentUsd, "USDC");
