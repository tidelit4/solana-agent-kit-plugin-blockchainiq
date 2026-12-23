# solana-agent-kit-plugin-blockchainiq

A [Solana Agent Kit](https://github.com/sendaifun/solana-agent-kit) v2 plugin that buys
[Blockchain IQ](https://www.blockchainiq.co) market data over **x402**, paying USDC on Base, and turns it into
one decision a trading agent needs before every swap: **trade now, trade smaller, or wait?**

- **`BIQ_SOL_EXECUTION_WINDOW`** ($0.01): one market brief becomes an `EXECUTE_NOW` / `EXECUTE_REDUCED` / `WAIT` /
  `NO_DATA` decision, with a size multiplier and the time it is next safe to trade. It builds blackout windows
  around high-importance scheduled events (CPI, FOMC, GDP, jobs...), converting US Eastern release times to
  UTC with daylight saving handled. It halves the size when an event falls inside the trade horizon or the
  24h move is large, and refuses to act on stale data.
- **Safe payments.** It accepts only Base USDC paid to Blockchain IQ's published address. Every payment is
  checked against a per-call cap, a session budget and the known catalog price. It never retries a paid
  request, and it keeps a ledger of settlement transaction hashes.
- **Typed and validated.** Handlers validate their own input (some framework adapters skip schema
  validation), check the shape of each response, and return `status: "error"` with a stable `code` instead
  of throwing into the agent loop.

> Market data, not investment advice. The plugin never places trades; it tells your agent whether and how much.

## Live proof

This repository's own `paid-call` flow made a real paid call on Base on 2026-12-21:

| | |
|---|---|
| Action | `BIQ_SOL_EXECUTION_WINDOW` (GET `/api/x402/v1/brief`, $0.01) |
| Settlement tx | [`0x5ce6683e795b5060bb108ff3868ec2f2b7731a5666293c89bf8a36fe841f5511`](https://basescan.org/tx/0x5ce6683e795b5060bb108ff3868ec2f2b7731a5666293c89bf8a36fe841f5511) |
| Transfer | 0.010000 USDC, `0x1CBf…c360` → `0x617d…7C9e` (Blockchain IQ), block 73504522 |
| Result | `EXECUTE_NOW`, size 1. It listed the US GDP + PCE blackout (2026-12-23 12:30–15:30 UTC), which was outside the 24h horizon. |

Check it yourself without paying anything: `npm run verify-receipt -- 0x5ce6683e795b5060bb108ff3868ec2f2b7731a5666293c89bf8a36fe841f5511`.

## Quick start: one paid call in five minutes

You need Node 22+ (Solana Agent Kit v2 requires it) and a Base wallet holding a few cents of USDC. Use a dedicated low-balance wallet,
not your main one. No ETH is needed for gas: x402 payments are gasless signatures (EIP-3009), and the
facilitator submits them on-chain.

```bash
git clone https://github.com/tidelit4/solana-agent-kit-plugin-blockchainiq.git
cd solana-agent-kit-plugin-blockchainiq
npm install
npm test                      # typecheck + 37 unit tests, all offline (mocked 402s)
npm run catalog               # free: live prices of the resources this plugin calls
```

Then make the paid call ($0.01). Either put the key in a git-ignored `.env`:

```bash
cp .env.example .env          # then edit BIQ_EVM_PRIVATE_KEY=0x...
npm run paid-call:env
```

or pass it inline (macOS/Linux shells):

```bash
BIQ_EVM_PRIVATE_KEY=0x... npm run paid-call
```

The script prints the decision, the receipt and a BaseScan link to the settlement transaction. Other actions:

```bash
npm run paid-call:env -- BIQ_MARKET_BRIEF                      # $0.01
npm run paid-call:env -- BIQ_NETWORK_ACTIVITY '{"chain":"sol"}' # $0.03
npm run paid-call:env -- BIQ_EVENT_RISK '{"days":7,"minImportance":3}'  # $0.05
```

(`paid-call` caps itself at $0.05 per call and $0.05 per run.)

## Use it in your agent

```ts
import { SolanaAgentKit, KeypairWallet, createVercelAITools } from "solana-agent-kit";
import { createBlockchainIQPlugin } from "solana-agent-kit-plugin-blockchainiq";

const agent = new SolanaAgentKit(wallet, rpcUrl, {
  ETHEREUM_PRIVATE_KEY: process.env.BIQ_EVM_PRIVATE_KEY, // the Base payer
}).use(
  createBlockchainIQPlugin({
    maxPerCallUsd: 0.05,     // refuse any single payment above this (default 0.10)
    sessionBudgetUsd: 0.5,   // stop paying after this much (default 1.00)
  }),
);

// Direct, deterministic use:
const plan = await agent.methods.biqSolExecutionWindow(agent, { horizonHours: 6 });
if (plan.data.decision === "WAIT") console.log("retry after", plan.data.nextSafeAt);
else if (plan.data.decision !== "NO_DATA") {
  const size = 2 * plan.data.sizeMultiplier; // then call your swap action with `size` SOL
}
console.log("paid:", plan.receipt?.transaction);

// Or give the actions to an LLM (Vercel AI SDK shown; createLangchainTools / createOpenAITools work too):
const tools = createVercelAITools(agent, agent.actions);
// await generateText({ model: openai("gpt-4o-mini"), tools, maxSteps: 4, prompt: "Is now a good time to buy 2 SOL?" });
```

The payer is chosen in this order: the `signer` option (any viem account, e.g. `privateKeyToAccount`), then the
kit's `evmWallet` slot (anything with ethers-style `_signTypedData`), then `config.ETHEREUM_PRIVATE_KEY`.
Free features (the spend report) work without one.

A runnable example is in [`examples/trade-gate.ts`](examples/trade-gate.ts) (`npm run example`). Without a key it
lists the LLM tools and shows the `NO_SIGNER` path without paying anything.

Until it is published to npm, install it from GitHub: `npm install github:tidelit4/solana-agent-kit-plugin-blockchainiq`
(the `prepare` script builds `dist/`).

## Actions

| Action | Price | Input | Returns |
|---|---|---|---|
| `BIQ_SOL_EXECUTION_WINDOW` | $0.01 | `symbol` (btc/eth/sol/xrp, default sol), `horizonHours` (default 24), `minImportance` (default 3), `blackoutBeforeMin` (60), `blackoutAfterMin` (120), `volatilityThresholdPct` (5), `maxDataAgeMin` (30) | `decision`, `sizeMultiplier`, `nextSafeAt`, `reasons[]`, `blackouts[]`, `undatedEvents[]`, `market`, `briefFlags` |
| `BIQ_MARKET_BRIEF` | $0.01 | none | BTC/ETH/SOL/XRP price, 24h/7d/30d moves, rank; events in the next 48h; risk flags |
| `BIQ_EVENT_RISK` | $0.05 | `days` 1–90, `minImportance` 1–3 | scheduled macro, monetary, Treasury, regulatory and crypto events with sources |
| `BIQ_NETWORK_ACTIVITY` | $0.03 | `chain`: symbol (`sol`, `btc`, `eth`…) or slug (`solana-network`…) | weekly on-chain metrics, 7-day changes, rankings, analyst reads |
| `BIQ_SPEND_STATUS` | free | none | cap, budget, spent, remaining, every receipt with its Base tx hash |

Every paid action returns `{ status, price, data, paymentTx, receipt, warnings, source, disclaimer }`.
The same calls are on `agent.methods` (`biqSolExecutionWindow`, `biqMarketBrief`, `biqEventRisk`,
`biqNetworkActivity`, `biqSpendReport`). `BlockchainIQ`, `BiqX402Client` and `planExecutionWindow` are
exported for use outside the kit.

### How the execution window decides

1. **NO_DATA** if the coin is missing or unpriced, or the brief is older than `maxDataAgeMin`.
2. Each timed event with importance ≥ `minImportance` gets a blackout `[t − before, t + after]`.
   Overlapping blackouts are merged, so `nextSafeAt` never lands inside the next one.
3. **WAIT** (size 0) while inside a blackout. `nextSafeAt` is when it ends.
4. Otherwise start at size 1. Halve it if a blackout starts, or an undated important event falls, inside
   `horizonHours`. Halve it again if |24h move| ≥ `volatilityThresholdPct`. The result is **EXECUTE_NOW**
   (1) or **EXECUTE_REDUCED** (0.5 or 0.25).

## Payment handling

```
GET resource ──► 402 + PAYMENT-REQUIRED (base64 JSON, x402 v2)
   │  pick the option that is: scheme "exact", network eip155:8453, asset = Base USDC,
   │  payTo = 0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e (from the free catalog)
   │  refuse if: amount > catalog price (PRICE_CHANGED) | > maxPerCallUsd (OVER_CALL_CAP)
   │             | spent + reserved + amount > sessionBudgetUsd (OVER_BUDGET)
   │  reserve the amount, sign EIP-3009 transferWithAuthorization via @x402/evm
   ▼
GET resource + PAYMENT-SIGNATURE ──► 200 + PAYMENT-RESPONSE (settlement tx hash) ──► receipt in ledger
                                └──► 402 again ──► PAYMENT_FAILED (with the server's reason), nothing counted
```

- **The payee is pinned.** A 402 asking for payment to any other address, network or token is refused
  before anything is signed. Pass `payTo` if Blockchain IQ ever rotates its address.
- **Budget accounting cannot overshoot.** The amount is reserved before signing, so concurrent calls cannot
  exceed the budget together. A 200 without a `PAYMENT-RESPONSE` header still counts against the budget,
  with a warning. A settlement the server reports as failed does not count.
- **No double payment.** A paid request is never retried automatically. Requests time out (default 20 s).
- **The x402 library is a second line of defence.** The same pinned-rail filter is also registered as an
  `@x402/core` payment policy.

### Error codes

`BAD_INPUT`, `BAD_CONFIG`, `NO_SIGNER`, `PAYMENT_REJECTED_POLICY`, `PRICE_CHANGED`, `OVER_CALL_CAP`,
`OVER_BUDGET`, `PAYMENT_FAILED`, `BAD_PAYMENT_REQUIRED`, `HTTP_ERROR` (a 503 means the data was stale;
Blockchain IQ does not charge for it), `BAD_RESPONSE`, `TIMEOUT`, `NETWORK_ERROR`.

## Tests

`npm test` runs `tsc --noEmit` and 37 `node:test` tests against a mocked Blockchain IQ server that sends
real x402 v2 `PAYMENT-REQUIRED` / `PAYMENT-RESPONSE` headers. No network and no funds are needed. They
cover:

- the full 402 → sign → retry flow. The signed EIP-3009 authorization is checked with `verifyTypedData`
  under the USDC domain, as the token contract would check it.
- choosing Base when Solana is listed first; refusing a wrong payee or a non-USDC asset without signing.
- the price guard, per-call cap, session budget, and budget reservation under concurrency.
- 402 after payment, a missing or failed settlement header, a 503, a malformed 402, timeouts and path
  injection.
- the plugin inside a real `SolanaAgentKit` through `use()`, with the `evmWallet` adapter and the
  `ETHEREUM_PRIVATE_KEY` path, and through the kit's `executeAction`.
- the execution-window rules, including US Eastern ↔ UTC across daylight saving changes.

## Security

- No secrets are in this repository. `.env` is git-ignored, and keys are read from the environment only by
  the scripts.
- Use a dedicated wallet holding only what you are willing to spend on data. The defaults cap spending at
  $0.10 per call and $1.00 per plugin instance.

## Credits

Built with AI assistance (Anthropic's Claude), then reviewed, tested and run against the live API as
described above. Data from [Blockchain IQ](https://www.blockchainiq.co) (x402 catalog:
https://www.blockchainiq.co/api/x402/v1). Payments use the [x402](https://github.com/x402-foundation/x402)
reference packages `@x402/core` and `@x402/evm`.

## License

[MIT](LICENSE)
