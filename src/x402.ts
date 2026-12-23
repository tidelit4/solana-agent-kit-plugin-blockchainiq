import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { PaymentRequired, PaymentRequirements, SettleResponse } from "@x402/core/types";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import type { ClientEvmSigner } from "@x402/evm";
import { BASE_NETWORK, BASE_USDC, BIQ_API_PREFIX, BIQ_BASE_PAYTO, BIQ_BASE_URL } from "./constants.js";
import { BiqError } from "./errors.js";
import { atomicToUsd, usdToAtomic } from "./money.js";

export interface PaymentReceipt {
  /** Resource path, e.g. /api/x402/v1/brief */
  resource: string;
  amountAtomic: string;
  amountUsd: string;
  network: string;
  payTo: string;
  payer?: string;
  /** Settlement transaction hash from the PAYMENT-RESPONSE header, or null if the server sent none. */
  transaction: string | null;
  settledAt: string;
}

export interface BiqClientOptions {
  /** Payer on Base. A viem `privateKeyToAccount(...)` works as is. Free resources work without one. */
  signer?: ClientEvmSigner;
  /** Defaults to https://www.blockchainiq.co */
  baseUrl?: string;
  /** Payee to accept. Defaults to Blockchain IQ's published Base address. */
  payTo?: string;
  /** Refuse any single payment above this many USD. Default 0.10. */
  maxPerCallUsd?: number;
  /** Refuse payments once this many USD have been spent by this client. Default 1.00. */
  sessionBudgetUsd?: number;
  /** Pay even if the 402 asks more than the catalog price this plugin knows. Default false. */
  allowPriceIncrease?: boolean;
  /** Per-request timeout. Default 20000 ms. */
  timeoutMs?: number;
  /** Injected fetch (tests, proxies). Defaults to globalThis.fetch. */
  fetch?: typeof fetch;
  /** Called after every settled payment. */
  onReceipt?: (receipt: PaymentReceipt) => void;
}

export interface GetOptions {
  query?: Record<string, string | number | undefined>;
  /** Catalog price in USDC atomic units; a higher 402 amount is refused unless allowPriceIncrease. */
  expectedAtomic?: bigint;
}

export interface BiqResult<T = unknown> {
  body: T;
  receipt: PaymentReceipt | null;
  warnings: string[];
}

export interface SpendReport {
  network: string;
  asset: string;
  payTo: string;
  payer: string | null;
  maxPerCallUsd: string;
  sessionBudgetUsd: string;
  spentUsd: string;
  remainingUsd: string;
  paidCalls: number;
  receipts: PaymentReceipt[];
}

const lower = (s: string) => s.toLowerCase();

/**
 * Minimal x402 buyer for the Blockchain IQ API.
 *
 * Flow: GET -> 402 with PAYMENT-REQUIRED -> pick the Base USDC option that pays the pinned payee ->
 * check per-call cap, price guard and session budget -> sign an EIP-3009 transferWithAuthorization
 * (via @x402/evm) -> retry once with PAYMENT-SIGNATURE -> read PAYMENT-RESPONSE for the settlement tx.
 * A paid request is never retried automatically, so a flaky network cannot make it pay twice.
 */
export class BiqX402Client {
  readonly baseUrl: string;
  readonly payTo: string;
  readonly maxPerCallAtomic: bigint;
  readonly budgetAtomic: bigint;
  private readonly signer?: ClientEvmSigner;
  private readonly allowPriceIncrease: boolean;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onReceipt?: (r: PaymentReceipt) => void;
  private readonly http: x402HTTPClient;
  private spentAtomic = 0n;
  private reservedAtomic = 0n;
  private readonly receipts: PaymentReceipt[] = [];

  constructor(opts: BiqClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? BIQ_BASE_URL).replace(/\/+$/, "");
    this.payTo = opts.payTo ?? BIQ_BASE_PAYTO;
    if (!/^0x[0-9a-fA-F]{40}$/.test(this.payTo)) throw new BiqError("BAD_CONFIG", "payTo must be a 0x address");
    this.maxPerCallAtomic = usdToAtomic(opts.maxPerCallUsd ?? 0.1, "maxPerCallUsd");
    this.budgetAtomic = usdToAtomic(opts.sessionBudgetUsd ?? 1, "sessionBudgetUsd");
    this.signer = opts.signer;
    this.allowPriceIncrease = opts.allowPriceIncrease ?? false;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    const f = opts.fetch ?? globalThis.fetch;
    if (typeof f !== "function") throw new BiqError("BAD_CONFIG", "no fetch implementation available (Node >= 20 required)");
    this.fetchImpl = f;
    this.onReceipt = opts.onReceipt;

    const core = new x402Client();
    if (this.signer) {
      registerExactEvmScheme(core, {
        signer: this.signer,
        networks: [BASE_NETWORK],
        // Defence in depth: even if a caller bypasses selectRequirement, only the pinned rail is signable.
        policies: [(_v, reqs) => reqs.filter((r) => this.isAcceptable(r))],
      });
    }
    this.http = new x402HTTPClient(core);
  }

  get payerAddress(): string | null {
    return this.signer?.address ?? null;
  }

  /** GET a resource under /api/x402/v1, paying if the server answers 402. */
  async get<T = unknown>(path: string, opts: GetOptions = {}): Promise<BiqResult<T>> {
    if (!path.startsWith("/") || path.includes("..") || /[?#\s]/.test(path)) {
      throw new BiqError("BAD_INPUT", `invalid resource path: ${path}`);
    }
    const resource = BIQ_API_PREFIX + path;
    const url = new URL(this.baseUrl + resource);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));

    const first = await this.send(url, {});
    if (first.status !== 402) return { body: await this.readBody<T>(first, resource), receipt: null, warnings: [] };

    const required = await this.readPaymentRequired(first);
    const chosen = this.selectRequirement(required, opts.expectedAtomic);
    const amount = BigInt(chosen.amount);

    if (!this.signer) {
      throw new BiqError("NO_SIGNER", `${resource} costs ${atomicToUsd(amount)} USDC on Base but no EVM signer is configured`);
    }
    this.reservedAtomic += amount; // reserve before signing so concurrent calls cannot overshoot the budget
    try {
      const payload = await this.http.createPaymentPayload({ ...required, accepts: [chosen] });
      const paid = await this.send(url, this.http.encodePaymentSignatureHeader(payload));
      const getHeader = (n: string) => paid.headers.get(n);

      if (paid.status === 402) {
        const reason = this.safeReason(paid);
        throw new BiqError("PAYMENT_FAILED", `payment was not accepted for ${resource}${reason ? `: ${reason}` : ""}`);
      }

      let settle: SettleResponse | null = null;
      if (paid.headers.get("PAYMENT-RESPONSE") || paid.headers.get("X-PAYMENT-RESPONSE")) {
        try {
          settle = this.http.getPaymentSettleResponse(getHeader);
        } catch {
          settle = null;
        }
      }
      const warnings: string[] = [];
      let receipt: PaymentReceipt | null = null;
      if (settle && settle.success === false) {
        warnings.push(`server reported settlement failure: ${settle.errorReason ?? "unknown"}`);
      } else {
        // Money may have moved: either a successful settlement, or no receipt header at all
        // (count it so the budget stays conservative).
        if (!settle) warnings.push("server sent no PAYMENT-RESPONSE header; payment counted against the budget anyway");
        receipt = {
          resource,
          amountAtomic: amount.toString(),
          amountUsd: atomicToUsd(amount),
          network: settle?.network ?? chosen.network,
          payTo: chosen.payTo,
          payer: settle?.payer ?? this.signer.address,
          transaction: settle?.transaction || null,
          settledAt: new Date().toISOString(),
        };
        this.commit(receipt, amount);
      }

      if (!paid.ok) {
        const snippet = (await paid.text().catch(() => "")).slice(0, 300);
        throw new BiqError("HTTP_ERROR", `${resource} answered ${paid.status} after payment: ${snippet}`, { status: paid.status, receipt });
      }
      return { body: await this.readBody<T>(paid, resource), receipt, warnings };
    } finally {
      this.reservedAtomic -= amount;
    }
  }

  spendReport(): SpendReport {
    const remaining = this.budgetAtomic > this.spentAtomic ? this.budgetAtomic - this.spentAtomic : 0n;
    return {
      network: BASE_NETWORK,
      asset: BASE_USDC,
      payTo: this.payTo,
      payer: this.payerAddress,
      maxPerCallUsd: atomicToUsd(this.maxPerCallAtomic),
      sessionBudgetUsd: atomicToUsd(this.budgetAtomic),
      spentUsd: atomicToUsd(this.spentAtomic),
      remainingUsd: atomicToUsd(remaining),
      paidCalls: this.receipts.length,
      receipts: [...this.receipts],
    };
  }

  /** Is this requirement the pinned rail: exact scheme, Base, native USDC, pinned payee? */
  isAcceptable(r: PaymentRequirements): boolean {
    return (
      r.scheme === "exact" &&
      r.network === BASE_NETWORK &&
      typeof r.asset === "string" &&
      lower(r.asset) === lower(BASE_USDC) &&
      typeof r.payTo === "string" &&
      lower(r.payTo) === lower(this.payTo) &&
      typeof r.amount === "string" &&
      /^[0-9]{1,30}$/.test(r.amount)
    );
  }

  /** Choose the payment option, or throw a policy error explaining why none is acceptable. */
  selectRequirement(required: PaymentRequired, expectedAtomic?: bigint): PaymentRequirements {
    const candidates = (required.accepts ?? []).filter((r) => this.isAcceptable(r));
    if (candidates.length === 0) {
      const offered = (required.accepts ?? []).map((r) => `${r.scheme}/${r.network}/${r.asset}->${r.payTo}`);
      throw new BiqError("PAYMENT_REJECTED_POLICY", "no offered payment option matches Base USDC to the pinned payee", { offered });
    }
    const chosen = candidates.reduce((a, b) => (BigInt(b.amount) < BigInt(a.amount) ? b : a));
    const amount = BigInt(chosen.amount);
    if (amount === 0n) throw new BiqError("PAYMENT_REJECTED_POLICY", "refusing a zero-amount payment requirement");
    if (expectedAtomic !== undefined && amount > expectedAtomic && !this.allowPriceIncrease) {
      throw new BiqError(
        "PRICE_CHANGED",
        `price is ${atomicToUsd(amount)} USDC, above the expected ${atomicToUsd(expectedAtomic)}; pass allowPriceIncrease to accept`,
      );
    }
    if (amount > this.maxPerCallAtomic) {
      throw new BiqError("OVER_CALL_CAP", `price ${atomicToUsd(amount)} USDC exceeds maxPerCallUsd ${atomicToUsd(this.maxPerCallAtomic)}`);
    }
    if (this.spentAtomic + this.reservedAtomic + amount > this.budgetAtomic) {
      throw new BiqError(
        "OVER_BUDGET",
        `paying ${atomicToUsd(amount)} USDC would exceed the session budget (${atomicToUsd(this.spentAtomic)} of ${atomicToUsd(this.budgetAtomic)} spent)`,
      );
    }
    return chosen;
  }

  private commit(receipt: PaymentReceipt, amount: bigint) {
    this.spentAtomic += amount;
    this.receipts.push(receipt);
    try {
      this.onReceipt?.(receipt);
    } catch {
      /* a faulty listener must not break the paid call */
    }
  }

  private async send(url: URL, headers: Record<string, string>): Promise<Response> {
    // A ref'd timer, not AbortSignal.timeout(): that one is unref'd, so a request stalled before any
    // socket exists (or a custom fetch) could let the event loop exit with the promise still pending.
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new DOMException("request timed out", "TimeoutError")),
      this.timeoutMs,
    );
    try {
      return await this.fetchImpl(url, {
        method: "GET",
        headers: { Accept: "application/json", ...headers },
        signal: controller.signal,
      });
    } catch (e) {
      const name = (e as Error)?.name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new BiqError("TIMEOUT", `request to ${url.pathname} timed out after ${this.timeoutMs} ms`);
      }
      throw new BiqError("NETWORK_ERROR", `request to ${url.pathname} failed: ${(e as Error)?.message ?? e}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async readPaymentRequired(res: Response): Promise<PaymentRequired> {
    let body: unknown = undefined;
    try {
      body = await res.json();
    } catch {
      /* v2 servers put everything in the header */
    }
    try {
      const pr = this.http.getPaymentRequiredResponse((n) => res.headers.get(n), body);
      if (!pr || !Array.isArray(pr.accepts)) throw new Error("no accepts list");
      return pr;
    } catch (e) {
      throw new BiqError("BAD_PAYMENT_REQUIRED", `could not parse the 402 payment requirements: ${(e as Error).message}`);
    }
  }

  private safeReason(res: Response): string | undefined {
    try {
      return this.http.getPaymentRequiredResponse((n) => res.headers.get(n)).error;
    } catch {
      return undefined;
    }
  }

  private async readBody<T>(res: Response, resource: string): Promise<T> {
    if (!res.ok) {
      const snippet = (await res.text().catch(() => "")).slice(0, 300);
      const hint = res.status === 503 ? " (data stale or missing; Blockchain IQ does not charge for a 503)" : "";
      throw new BiqError("HTTP_ERROR", `${resource} answered ${res.status}${hint}: ${snippet}`, { status: res.status });
    }
    try {
      return (await res.json()) as T;
    } catch {
      throw new BiqError("BAD_RESPONSE", `${resource} did not return JSON`);
    }
  }
}
