export type BiqErrorCode =
  | "BAD_CONFIG"
  | "BAD_INPUT"
  | "NO_SIGNER"
  | "PAYMENT_REJECTED_POLICY"
  | "PRICE_CHANGED"
  | "OVER_CALL_CAP"
  | "OVER_BUDGET"
  | "PAYMENT_FAILED"
  | "BAD_PAYMENT_REQUIRED"
  | "HTTP_ERROR"
  | "BAD_RESPONSE"
  | "TIMEOUT"
  | "NETWORK_ERROR";

/** Every failure the plugin raises carries a stable machine-readable code. */
export class BiqError extends Error {
  readonly code: BiqErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: BiqErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "BiqError";
    this.code = code;
    this.details = details;
  }
}
