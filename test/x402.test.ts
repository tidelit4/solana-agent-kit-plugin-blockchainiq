import { test } from "node:test";
import assert from "node:assert/strict";
import { BiqX402Client } from "../src/x402.js";
import { BiqError } from "../src/errors.js";
import { BIQ_BASE_PAYTO } from "../src/constants.js";
import {
  FAKE_TX,
  baseRequirement,
  envelope,
  mockFetch,
  paidRoute,
  paymentRequired,
  res200,
  res402,
  solanaRequirement,
  testAccount,
  verifyEip3009,
} from "./helpers.js";

const code = (c: string) => (e: unknown) => e instanceof BiqError && e.code === c;

test("free resource: no 402, no signing, no receipt", async () => {
  const m = mockFetch(() => res200(envelope({ ok: true })));
  const c = new BiqX402Client({ fetch: m.fetch });
  const r = await c.get("/sample");
  assert.deepEqual((r.body as any).data, { ok: true });
  assert.equal(r.receipt, null);
  assert.equal(m.calls.length, 1);
  assert.equal(m.calls[0]!.url.pathname, "/api/x402/v1/sample");
});

test("402 -> signs a valid EIP-3009 authorization to the pinned payee on Base -> retries once", async () => {
  const signer = testAccount();
  const { route, payloads } = paidRoute([baseRequirement()], envelope({ hello: "world" }));
  const m = mockFetch(route);
  const seen: string[] = [];
  const c = new BiqX402Client({ fetch: m.fetch, signer, onReceipt: (r) => seen.push(r.transaction ?? "") });
  const r = await c.get("/brief", { expectedAtomic: 10_000n });

  assert.equal(m.calls.length, 2);
  assert.ok(m.calls[1]!.headers["payment-signature"], "retry carries PAYMENT-SIGNATURE");
  assert.equal(payloads.length, 1);
  const p = payloads[0]!;
  assert.equal(p.x402Version, 2);
  assert.equal(p.accepted.network, "eip155:8453");
  const auth = (p.payload as any).authorization;
  assert.equal(auth.to.toLowerCase(), BIQ_BASE_PAYTO.toLowerCase());
  assert.equal(auth.from.toLowerCase(), signer.address.toLowerCase());
  assert.equal(String(auth.value), "10000");
  assert.ok(await verifyEip3009(p), "signature recovers to the payer under the USDC domain");

  assert.deepEqual((r.body as any).data, { hello: "world" });
  assert.equal(r.receipt?.transaction, FAKE_TX);
  assert.equal(r.receipt?.amountUsd, "0.010000");
  assert.deepEqual(seen, [FAKE_TX]);
  const rep = c.spendReport();
  assert.equal(rep.spentUsd, "0.010000");
  assert.equal(rep.paidCalls, 1);
  assert.equal(rep.remainingUsd, "0.990000");
});

test("picks the Base option even when Solana is listed first", async () => {
  const { route, payloads } = paidRoute([solanaRequirement, baseRequirement()], envelope({}));
  const c = new BiqX402Client({ fetch: mockFetch(route).fetch, signer: testAccount() });
  await c.get("/brief");
  assert.equal(payloads[0]!.accepted.network, "eip155:8453");
});

test("refuses a 402 that pays anyone but the pinned payee, without signing", async () => {
  const evil = baseRequirement({ payTo: "0x000000000000000000000000000000000000dEaD" });
  const m = mockFetch(() => res402(paymentRequired([evil, solanaRequirement])));
  const c = new BiqX402Client({ fetch: m.fetch, signer: testAccount() });
  await assert.rejects(c.get("/brief"), code("PAYMENT_REJECTED_POLICY"));
  assert.equal(m.calls.length, 1);
  assert.equal(c.spendReport().spentUsd, "0.000000");
});

test("refuses a non-USDC asset on Base", async () => {
  const m = mockFetch(() => res402(paymentRequired([baseRequirement({ asset: "0x4200000000000000000000000000000000000006" })])));
  const c = new BiqX402Client({ fetch: m.fetch, signer: testAccount() });
  await assert.rejects(c.get("/brief"), code("PAYMENT_REJECTED_POLICY"));
});

test("price guard: refuses more than the catalog price unless allowed", async () => {
  const pricey = [baseRequirement({ amount: "20000" })];
  const m1 = mockFetch(paidRoute(pricey, envelope({})).route);
  await assert.rejects(new BiqX402Client({ fetch: m1.fetch, signer: testAccount() }).get("/brief", { expectedAtomic: 10_000n }), code("PRICE_CHANGED"));
  assert.equal(m1.calls.length, 1);

  const m2 = mockFetch(paidRoute(pricey, envelope({})).route);
  const r = await new BiqX402Client({ fetch: m2.fetch, signer: testAccount(), allowPriceIncrease: true }).get("/brief", { expectedAtomic: 10_000n });
  assert.equal(r.receipt?.amountUsd, "0.020000");
});

test("per-call cap", async () => {
  const m = mockFetch(paidRoute([baseRequirement({ amount: "250000" })], envelope({})).route);
  const c = new BiqX402Client({ fetch: m.fetch, signer: testAccount(), maxPerCallUsd: 0.1 });
  await assert.rejects(c.get("/dashboards/x"), code("OVER_CALL_CAP"));
  assert.equal(m.calls.length, 1);
});

test("session budget stops further payments", async () => {
  const m = mockFetch(paidRoute([baseRequirement()], envelope({})).route);
  const c = new BiqX402Client({ fetch: m.fetch, signer: testAccount(), sessionBudgetUsd: 0.015 });
  await c.get("/brief");
  await assert.rejects(c.get("/brief"), code("OVER_BUDGET"));
  assert.equal(m.calls.length, 3, "second call stops at the 402, no signed retry");
  assert.equal(c.spendReport().spentUsd, "0.010000");
});

test("concurrent calls cannot overshoot the budget (reservation)", async () => {
  const m = mockFetch(paidRoute([baseRequirement()], envelope({})).route);
  const c = new BiqX402Client({ fetch: m.fetch, signer: testAccount(), sessionBudgetUsd: 0.01 });
  const results = await Promise.allSettled([c.get("/brief"), c.get("/brief")]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
  assert.ok(code("OVER_BUDGET")(rejected.reason));
  assert.equal(c.spendReport().spentUsd, "0.010000");
});

test("402 after paying -> PAYMENT_FAILED with the server's reason, nothing counted", async () => {
  const m = mockFetch((call) => res402(paymentRequired([baseRequirement()], call.url.toString(), call.headers["payment-signature"] ? "insufficient_funds" : "Payment required")));
  const c = new BiqX402Client({ fetch: m.fetch, signer: testAccount() });
  await assert.rejects(c.get("/brief"), (e: unknown) => code("PAYMENT_FAILED")(e) && /insufficient_funds/.test((e as Error).message));
  assert.equal(m.calls.length, 2, "never retries a paid request twice");
  assert.equal(c.spendReport().spentUsd, "0.000000");
});

test("missing PAYMENT-RESPONSE is counted conservatively with a warning", async () => {
  const m = mockFetch(paidRoute([baseRequirement()], envelope({}), { settle: false }).route);
  const c = new BiqX402Client({ fetch: m.fetch, signer: testAccount() });
  const r = await c.get("/brief");
  assert.equal(r.receipt?.transaction, null);
  assert.match(r.warnings[0]!, /no PAYMENT-RESPONSE/);
  assert.equal(c.spendReport().spentUsd, "0.010000");
});

test("settlement reported as failed is not counted", async () => {
  const m = mockFetch((call) =>
    call.headers["payment-signature"] ? res200(envelope({}), { success: false, errorReason: "nonce_used" }) : res402(paymentRequired([baseRequirement()])),
  );
  const c = new BiqX402Client({ fetch: m.fetch, signer: testAccount() });
  const r = await c.get("/brief");
  assert.equal(r.receipt, null);
  assert.match(r.warnings[0]!, /nonce_used/);
  assert.equal(c.spendReport().spentUsd, "0.000000");
});

test("no signer -> NO_SIGNER with the price in the message", async () => {
  const m = mockFetch(() => res402(paymentRequired([baseRequirement()])));
  await assert.rejects(new BiqX402Client({ fetch: m.fetch }).get("/brief"), (e: unknown) => code("NO_SIGNER")(e) && /0\.010000 USDC/.test((e as Error).message));
});

test("503 is an HTTP_ERROR that explains no charge", async () => {
  const m = mockFetch(() => new Response("stale", { status: 503 }));
  await assert.rejects(new BiqX402Client({ fetch: m.fetch, signer: testAccount() }).get("/stablecoins"), (e: unknown) => code("HTTP_ERROR")(e) && /does not charge/.test((e as Error).message));
});

test("402 without a usable PAYMENT-REQUIRED -> BAD_PAYMENT_REQUIRED", async () => {
  const m = mockFetch(() => new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": "not-base64-json" } }));
  await assert.rejects(new BiqX402Client({ fetch: m.fetch, signer: testAccount() }).get("/brief"), code("BAD_PAYMENT_REQUIRED"));
});

test("timeout -> TIMEOUT", async () => {
  const hang = (async (_u: unknown, init?: RequestInit) =>
    new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
  await assert.rejects(new BiqX402Client({ fetch: hang, timeoutMs: 30 }).get("/brief"), code("TIMEOUT"));
});

test("rejects path traversal and query smuggling in resource paths", async () => {
  const c = new BiqX402Client({ fetch: mockFetch(() => res200({})).fetch });
  await assert.rejects(c.get("/../admin"), code("BAD_INPUT"));
  await assert.rejects(c.get("/brief?x=1"), code("BAD_INPUT"));
  await assert.rejects(c.get("brief"), code("BAD_INPUT"));
});

test("rejects bad configuration", () => {
  assert.throws(() => new BiqX402Client({ payTo: "nope" }), code("BAD_CONFIG"));
  assert.throws(() => new BiqX402Client({ maxPerCallUsd: -1 }), code("BAD_CONFIG"));
  assert.throws(() => new BiqX402Client({ sessionBudgetUsd: Number.NaN }), code("BAD_CONFIG"));
});
