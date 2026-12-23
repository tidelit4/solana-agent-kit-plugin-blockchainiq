/**
 * Free: print the live Blockchain IQ catalog price of every resource this plugin calls,
 * so you can see what a paid call will cost before making one.
 *
 *   npm run catalog
 */
import { BIQ_API_PREFIX, BIQ_BASE_URL, EXPECTED_PRICE_ATOMIC } from "../src/constants.js";
import { atomicToUsd } from "../src/money.js";

async function main() {
  const res = await fetch(BIQ_BASE_URL + BIQ_API_PREFIX, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`catalog answered ${res.status}`);
  const cat = (await res.json()) as { data: { id: string; path: string; price: string }[]; paymentRails: unknown };
  const rows = Object.entries(EXPECTED_PRICE_ATOMIC).map(([id, expected]) => {
    const live = cat.data.find((d) => d.id === id);
    return { id, path: live?.path ?? "(missing)", livePrice: live?.price ?? "(missing)", pluginExpects: `$${atomicToUsd(expected)}` };
  });
  console.table(rows);
  console.log("Payment rails:", JSON.stringify(cat.paymentRails, null, 2));
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
