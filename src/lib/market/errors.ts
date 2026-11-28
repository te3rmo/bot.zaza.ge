export type MarketErrorCode =
  | "MARKET_TIMEOUT"
  | "MARKET_RATE_LIMITED"
  | "MARKET_REGION_RESTRICTED"
  | "MARKET_HTTP_ERROR"
  | "MARKET_NETWORK_ERROR"
  | "MARKET_INVALID_DATA"
  | "MARKET_STALE_DATA";

/** A visible, classified market-data failure. Never carries request headers or secrets. */
export class MarketDataError extends Error {
  readonly code: MarketErrorCode;
  readonly retryable: boolean;
  readonly httpStatus: number | null;

  constructor(code: MarketErrorCode, message: string, options: { retryable?: boolean; httpStatus?: number | null } = {}) {
    super(message);
    this.name = "MarketDataError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.httpStatus = options.httpStatus ?? null;
  }
}
