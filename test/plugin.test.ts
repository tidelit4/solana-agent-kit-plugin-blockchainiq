import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { KeypairWallet, SolanaAgentKit, executeAction, type EvmWallet } from "solana-agent-kit";
import { generatePrivateKey } from "viem/accounts";
import { createBlockchainIQPlugin, toNetworkSlug } from "../src/index.js";
import { FAKE_TX, baseRequirement, briefData, envelope, mockFetch, paidRoute, testAccount, verifyEip3009 } from "./helpers.js";

const RPC = "http://127.0.0.1:8899"; // never contacted: the plugin only talks to Blockchain IQ

/** An ethers-style EVM wallet for the kit's evmWallet slot, backed by a viem account. */
function evmWalletFrom(account = testAccount()): EvmWallet {
  return {
    address: account.address,
    getAddress: async () => account.address,
    signMessage: async (m) => account.signMessage({ message: typeof m === "string" ? m : { raw: m } }),
    _signTypedData: async (domain, types, message) => {
      assert.ok(!("EIP712Domain" in types), "adapter strips EIP712Domain for ethers");
      const primaryType = Object.keys(types)[0]!;
      return account.signTypedData({ domain, types, primaryType, message } as any);
    },
  };
}

function agentWith(fetchImpl: typeof fetch, opts: { evm?: EvmWallet; pk?: string } = {}) {
  const wallet = new KeypairWallet(Keypair.generate(), RPC);
  const kit = new SolanaAgentKit(wallet, RPC, opts.pk ? { ETHEREUM_PRIVATE_KEY: opts.pk } : {}, opts.evm);
  return kit.use(createBlockchainIQPlugin({ fetch: fetchImpl, sessionBudgetUsd: 0.2 }));
}

test("plugin shape", () => {
  const p = createBlockchainIQPlugin();
  assert.equal(p.name, "blockchainiq");
  const names = p.actions.map((a) => a.name);
  assert.deepEqual(names, ["BIQ_MARKET_BRIEF", "BIQ_SOL_EXECUTION_WINDOW", "BIQ_EVENT_RISK", "BIQ_NETWORK_ACTIVITY", "BIQ_SPEND_STATUS"]);
  for (const a of p.actions) {
    assert.ok(a.description.length > 40);
    assert.ok(a.examples.length > 0);
    assert.equal(typeof a.handler, "function");
  }
});

test("agent.use() + evmWallet: method pays on Base and returns typed data with a tx hash", async () => {
  const { route, payloads } = paidRoute([baseRequirement()], envelope(briefData(), { flagCount: 0, eventCount: 0 }));
  const m = mockFetch(route);
  const agent = agentWith(m.fetch, { evm: evmWalletFrom() });
  const r = await agent.methods.biqMarketBrief(agent);
  assert.equal(r.data.coins.find((c) => c.symbol === "sol")?.price, 124.5);
  assert.equal(r.receipt?.transaction, FAKE_TX);
  assert.ok(await verifyEip3009(payloads[0]!));
  assert.equal(agent.actions.length, 5);
});

test("config.ETHEREUM_PRIVATE_KEY works as the payer", async () => {
  const { route, payloads } = paidRoute([baseRequirement()], envelope(briefData()));
  const agent = agentWith(mockFetch(route).fetch, { pk: generatePrivateKey() });
  const r = await agent.methods.biqSolExecutionWindow(agent, { horizonHours: 6 });
  assert.equal(r.data.decision, "EXECUTE_NOW");
  assert.ok(await verifyEip3009(payloads[0]!));
});

test("handlers validate input themselves and never hit the network on bad input", async () => {
  const m = mockFetch(() => {
    throw new Error("must not be called");
  });
  const agent = agentWith(m.fetch, { evm: evmWalletFrom() });
  const byName = (n: string) => agent.actions.find((a) => a.name === n)!;

  const bad1 = await byName("BIQ_NETWORK_ACTIVITY").handler(agent, { chain: "../../admin" });
  assert.equal(bad1.status, "error");
  assert.equal(bad1.code, "BAD_INPUT");
  const bad2 = await byName("BIQ_EVENT_RISK").handler(agent, { days: 500 });
  assert.equal(bad2.code, "BAD_INPUT");
  const bad3 = await byName("BIQ_MARKET_BRIEF").handler(agent, { surprise: true });
  assert.equal(bad3.code, "BAD_INPUT");
  const bad4 = await byName("BIQ_SOL_EXECUTION_WINDOW").handler(agent, { symbol: "doge" });
  assert.equal(bad4.code, "BAD_INPUT");
  assert.equal(m.calls.length, 0);
});

test("network action normalises the chain and event-risk passes query params", async () => {
  const net = { dashboardSlug: "solana-network", metrics: [{ panelSlug: "weekly-transactions", latest: { t: "2026-12-14T00:00:00Z", v: 1 }, prior: null, change7dPct: 1 }] };
  const risk = { from: "2026-12-21", days: 7, events: [], highImportance: 0 };
  const m = mockFetch((call, n) => {
    const body = call.url.pathname.includes("/network/") ? envelope(net) : envelope(risk);
    return paidRoute([baseRequirement({ amount: call.url.pathname.includes("/network/") ? "30000" : "50000" })], body).route(call, n);
  });
  const agent = agentWith(m.fetch, { evm: evmWalletFrom() });
  const byName = (n: string) => agent.actions.find((a) => a.name === n)!;

  const r1 = await byName("BIQ_NETWORK_ACTIVITY").handler(agent, { chain: "SOL" });
  assert.equal(r1.status, "success");
  assert.equal(r1.paymentTx, FAKE_TX);
  assert.equal(m.calls[0]!.url.pathname, "/api/x402/v1/network/solana-network");

  const r2 = await byName("BIQ_EVENT_RISK").handler(agent, { days: 7, minImportance: 3 });
  assert.equal(r2.status, "success");
  assert.equal(m.calls[2]!.url.search, "?days=7&minImportance=3");

  const spend = await byName("BIQ_SPEND_STATUS").handler(agent, {});
  assert.equal(spend.spentUsd, "0.080000");
  assert.equal(spend.paidCalls, 2);
});

test("errors come back as status:error with a code (works through the kit's executeAction)", async () => {
  const { route } = paidRoute([baseRequirement()], envelope(briefData()));
  const wallet = new KeypairWallet(Keypair.generate(), RPC);
  const agent = new SolanaAgentKit(wallet, RPC, {}).use(createBlockchainIQPlugin({ fetch: mockFetch(route).fetch }));
  const action = agent.actions.find((a) => a.name === "BIQ_MARKET_BRIEF")!;
  const r = await executeAction(action, agent, {});
  assert.equal(r.status, "error");
  assert.equal(r.code, "NO_SIGNER");
});

test("malformed upstream data is reported, not passed through", async () => {
  const { route } = paidRoute([baseRequirement()], envelope({ asOf: "x", coins: "nope" }));
  const agent = agentWith(mockFetch(route).fetch, { evm: evmWalletFrom() });
  const r = await agent.actions.find((a) => a.name === "BIQ_MARKET_BRIEF")!.handler(agent, {});
  assert.equal(r.code, "BAD_RESPONSE");
});

test("toNetworkSlug", () => {
  assert.equal(toNetworkSlug("SOL"), "solana-network");
  assert.equal(toNetworkSlug("solana"), "solana-network");
  assert.equal(toNetworkSlug("xrp"), "xrp-ledger");
  assert.equal(toNetworkSlug("bitcoin-network"), "bitcoin-network");
  assert.equal(toNetworkSlug("dogecoin"), null);
});
