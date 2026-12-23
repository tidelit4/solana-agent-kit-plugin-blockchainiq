/**
 * Free: check on Base that a settlement tx really moved USDC to Blockchain IQ.
 *
 *   npm run verify-receipt -- 0x<txHash>
 */
import { createPublicClient, decodeEventLog, http, parseAbiItem, type Hex } from "viem";
import { base } from "viem/chains";
import { BASE_USDC, BIQ_BASE_PAYTO } from "../src/constants.js";
import { atomicToUsd } from "../src/money.js";

const transfer = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

async function main() {
  const hash = process.argv[2] as Hex | undefined;
  if (!hash || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
    console.error("usage: npm run verify-receipt -- 0x<64 hex tx hash>");
    process.exit(2);
  }
  const client = createPublicClient({ chain: base, transport: http(process.env.BASE_RPC_URL ?? "https://mainnet.base.org") });
  const receipt = await client.getTransactionReceipt({ hash });
  const payments = receipt.logs
    .filter((l) => l.address.toLowerCase() === BASE_USDC.toLowerCase())
    .flatMap((l) => {
      try {
        const ev = decodeEventLog({ abi: [transfer], data: l.data, topics: l.topics });
        return [{ from: ev.args.from, to: ev.args.to, usdc: atomicToUsd(ev.args.value) }];
      } catch {
        return [];
      }
    });
  const toBiq = payments.filter((p) => p.to.toLowerCase() === BIQ_BASE_PAYTO.toLowerCase());
  console.log(JSON.stringify({ tx: hash, status: receipt.status, block: Number(receipt.blockNumber), usdcTransfers: payments, paidBlockchainIQ: toBiq.length > 0 }, null, 2));
  if (receipt.status !== "success" || toBiq.length === 0) process.exit(1);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
