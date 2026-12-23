import { encodePaymentRequiredHeader, encodePaymentResponseHeader, decodePaymentSignatureHeader } from "@x402/core/http";
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { verifyTypedData } from "viem";
import { BASE_NETWORK, BASE_USDC, BIQ_BASE_PAYTO } from "../src/constants.js";

export const testAccount = () => privateKeyToAccount(generatePrivateKey());

export const FAKE_TX = "0x" + "ab".repeat(32);

export function baseRequirement(over: Partial<PaymentRequirements> = {}): PaymentRequirements {
  return {
    scheme: "exact",
    network: BASE_NETWORK,
    amount: "10000",
    asset: BASE_USDC,
    payTo: BIQ_BASE_PAYTO,
    maxTimeoutSeconds: 300,
    extra: { name: "USD Coin", version: "2" },
    ...over,
  };
}

/** The Solana option Blockchain IQ also advertises (the plugin must ignore it). */
export const solanaRequirement: PaymentRequirements = {
  scheme: "exact",
  network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  amount: "10000",
  asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  payTo: "HJF8qQWbgwHM3yzVSnsGDupTaZ2mfpjwwyzUfgqwvZUu",
  maxTimeoutSeconds: 300,
  extra: { feePayer: "BENrLoUbndxoNMUS5JXApGMtNykLjFXXixMtpDwDR9SP" },
};

export function paymentRequired(accepts: PaymentRequirements[], url = "https://www.blockchainiq.co/api/x402/v1/brief", error = "Payment required"): PaymentRequired {
  return { x402Version: 2, error, resource: { url, description: "test", mimeType: "application/json" }, accepts };
}

export function envelope(data: unknown, extra: Record<string, unknown> = {}) {
  return { source: "Blockchain IQ", disclaimer: "Market data and analysis, not investment advice.", terms: "https://www.blockchainiq.co/terms", ...extra, data };
}

export function briefData(over: Record<string, unknown> = {}) {
  return {
    asOf: new Date().toISOString(),
    coins: [
      { coinId: "bitcoin", symbol: "btc", price: 88000, change24h: 0.4, change7d: -2, change30d: 3, marketCapRank: 1, priceSource: "biq" },
      { coinId: "solana", symbol: "sol", price: 124.5, change24h: -1.1, change7d: 4.2, change30d: -6, marketCapRank: 5, priceSource: "biq" },
    ],
    events: [],
    flags: [],
    ...over,
  };
}

export interface Call {
  url: URL;
  headers: Record<string, string>;
}

export type Route = (call: Call, n: number) => Response | Promise<Response>;

/** A fetch mock that records each call and answers from `route`. */
export function mockFetch(route: Route) {
  const calls: Call[] = [];
  const fn = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k.toLowerCase()] = v));
    const call = { url, headers };
    calls.push(call);
    return route(call, calls.length);
  }) as typeof fetch;
  return { fetch: fn, calls };
}

export function res402(pr: PaymentRequired): Response {
  return new Response(JSON.stringify({ error: "Payment required." }), {
    status: 402,
    headers: { "content-type": "application/json", "PAYMENT-REQUIRED": encodePaymentRequiredHeader(pr) },
  });
}

export function res200(body: unknown, settle?: { success: boolean; transaction?: string; payer?: string; errorReason?: string }): Response {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (settle) {
    headers["PAYMENT-RESPONSE"] = encodePaymentResponseHeader({
      success: settle.success,
      transaction: settle.transaction ?? "",
      network: BASE_NETWORK,
      payer: settle.payer,
      errorReason: settle.errorReason,
    });
  }
  return new Response(JSON.stringify(body), { status: 200, headers });
}

/**
 * Standard paid route: no PAYMENT-SIGNATURE -> 402, with one -> 200 + settlement header.
 * Exposes the decoded payloads for assertions.
 */
export function paidRoute(accepts: PaymentRequirements[], body: unknown, opts: { settle?: boolean } = {}) {
  const payloads: PaymentPayload[] = [];
  const route: Route = (call) => {
    const sig = call.headers["payment-signature"];
    if (!sig) return res402(paymentRequired(accepts, call.url.toString()));
    const p = decodePaymentSignatureHeader(sig);
    payloads.push(p);
    const auth = (p.payload as { authorization: { from: string } }).authorization;
    return res200(body, opts.settle === false ? undefined : { success: true, transaction: FAKE_TX, payer: auth.from });
  };
  return { route, payloads };
}

/** Check an EIP-3009 TransferWithAuthorization payload the way the USDC contract would. */
export async function verifyEip3009(p: PaymentPayload): Promise<boolean> {
  const { signature, authorization: a } = p.payload as {
    signature: `0x${string}`;
    authorization: { from: `0x${string}`; to: `0x${string}`; value: string; validAfter: string; validBefore: string; nonce: `0x${string}` };
  };
  return verifyTypedData({
    address: a.from,
    domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: BASE_USDC as `0x${string}` },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce },
    signature,
  });
}
