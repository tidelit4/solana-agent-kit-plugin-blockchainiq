/** Blockchain IQ x402 API root. The catalog at this URL is free. */
export const BIQ_BASE_URL = "https://www.blockchainiq.co";
export const BIQ_API_PREFIX = "/api/x402/v1";

/** Base mainnet, CAIP-2 id. */
export const BASE_NETWORK = "eip155:8453" as const;

/** Native USDC on Base (Circle). */
export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

/**
 * Blockchain IQ's published Base payee, from the free catalog's `paymentRails`
 * (https://www.blockchainiq.co/api/x402/v1). A 402 that asks for payment to any
 * other address is refused unless you pass a different `payTo` option.
 */
export const BIQ_BASE_PAYTO = "0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e";

/** USDC has 6 decimals: 1 USD = 1_000_000 atomic units. */
export const USDC_DECIMALS = 6;

/**
 * Catalog prices (USDC atomic units) of the resources this plugin calls, as of December 2026.
 * A 402 that asks for more than this is refused by default (price-change guard).
 */
export const EXPECTED_PRICE_ATOMIC = {
  brief: 10_000n, // P3 $0.01
  "event-risk": 50_000n, // P5 $0.05
  network: 30_000n, // P6 $0.03
} as const;

export type BiqResourceId = keyof typeof EXPECTED_PRICE_ATOMIC;

/** Network dashboards accepted by /network/{chain} (catalog `pathParamsSchema`). */
export const NETWORK_SLUGS = [
  "aptos-network",
  "arbitrum-network",
  "avalanche-network",
  "bitcoin-network",
  "bnb-network",
  "cronos-network",
  "ethereum-network",
  "fantom-network",
  "injective-network",
  "mantle-network",
  "near-network",
  "optimism-network",
  "polygon-network",
  "provenance-network",
  "solana-network",
  "stellar-network",
  "sui-network",
  "tezos-network",
  "ton-network",
  "tron-network",
  "xrp-ledger",
] as const;
