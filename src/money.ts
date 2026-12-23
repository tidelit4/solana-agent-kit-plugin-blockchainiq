import { USDC_DECIMALS } from "./constants.js";
import { BiqError } from "./errors.js";

const SCALE = 10n ** BigInt(USDC_DECIMALS);

/** USD amount (number) -> USDC atomic units. Rejects negatives, NaN and more than 6 decimals of precision noise. */
export function usdToAtomic(usd: number, label = "amount"): bigint {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0 || usd > 1_000_000) {
    throw new BiqError("BAD_CONFIG", `${label} must be a finite number between 0 and 1,000,000 USD`);
  }
  return BigInt(Math.round(usd * Number(SCALE)));
}

/** USDC atomic units -> "0.010000" style decimal string (exact, no float). */
export function atomicToUsd(atomic: bigint): string {
  const neg = atomic < 0n;
  const a = neg ? -atomic : atomic;
  const whole = a / SCALE;
  const frac = (a % SCALE).toString().padStart(USDC_DECIMALS, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}
