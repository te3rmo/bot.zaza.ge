import type { Quote } from "@/lib/trading/math";
import { QuoteError, validateQuote } from "@/lib/trading/math";
import { KLINE_REQUEST_LIMIT } from "./candles";
import { MarketDataError } from "./errors";

export const DEFAULT_SYMBOL = "BTCUSDT";

export interface MarketClient {
  /** Raw kline rows (unvalidated) at the given candle length (default 4h, BTCUSDT). */
  fetchKlines(interval?: "4h" | "1h" | "15m", symbol?: string, endTimeMs?: number): Promise<unknown>;
  /** A fresh, uncached best bid/ask (default BTCUSDT). */
  fetchQuote(symbol?: string): Promise<Quote>;
  /** Exchange server time in ms; used by the connectivity check. */
  fetchServerTime(): Promise<number>;
}

export interface BinanceClientOptions {
  baseUrl: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

function classifyHttp(status: number, retryAfter: string | null): MarketDataError {
  if (status === 451) {
    return new MarketDataError(
      "MARKET_REGION_RESTRICTED",
      "Binance refused the request for this server region (HTTP 451). Move the Vercel function region or change BINANCE_API_BASE_URL.",
      { httpStatus: status },
    );
  }
  if (status === 403) {
    return new MarketDataError(
      "MARKET_REGION_RESTRICTED",
      "Binance blocked the request (HTTP 403), usually a region or WAF restriction for this server.",
      { httpStatus: status },
    );
  }
  if (status === 429 || status === 418) {
    const hint = retryAfter && /^\d+$/.test(retryAfter) ? ` Retry-After: ${retryAfter}s.` : "";
    return new MarketDataError("MARKET_RATE_LIMITED", `Binance rate limit hit (HTTP ${status}).${hint}`, {
      httpStatus: status,
      retryable: status === 429,
    });
  }
  return new MarketDataError("MARKET_HTTP_ERROR", `Binance answered HTTP ${status}.`, {
    httpStatus: status,
    retryable: status >= 500,
  });
}

/**
 * Client for Binance's public market-data API. No API key, no account endpoints.
 * Every request is uncached and bounded by a timeout.
 */
export function createBinanceClient(options: BinanceClientOptions): MarketClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => new Date());
  const base = options.baseUrl.replace(/\/+$/, "");

  async function getJson(path: string): Promise<unknown> {
    let response: Response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(options.timeoutMs),
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      if (name === "TimeoutError" || name === "AbortError") {
        throw new MarketDataError("MARKET_TIMEOUT", `Binance did not answer within ${options.timeoutMs} ms.`, { retryable: true });
      }
      throw new MarketDataError("MARKET_NETWORK_ERROR", "Network error while calling Binance.", { retryable: true });
    }
    if (!response.ok) throw classifyHttp(response.status, response.headers.get("retry-after"));
    try {
      return (await response.json()) as unknown;
    } catch {
      throw new MarketDataError("MARKET_INVALID_DATA", "Binance returned a body that is not JSON.");
    }
  }

  return {
    fetchKlines(interval = "4h", symbol = DEFAULT_SYMBOL, endTimeMs) {
      // endTimeMs is only used to draw the chart of a finished experiment; decisions never pass it.
      const end = endTimeMs === undefined ? "" : `&endTime=${Math.floor(endTimeMs)}`;
      return getJson(`/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${KLINE_REQUEST_LIMIT}${end}`);
    },

    async fetchQuote(symbol = DEFAULT_SYMBOL) {
      // Timestamp taken BEFORE the request: the quote can only be newer than this,
      // so age checks based on it are conservative.
      const at = now().toISOString();
      const body = await getJson(`/api/v3/ticker/bookTicker?symbol=${symbol}`);
      if (typeof body !== "object" || body === null) {
        throw new MarketDataError("MARKET_INVALID_DATA", "Book ticker response is not an object.");
      }
      const record = body as Record<string, unknown>;
      if (record.symbol !== symbol || typeof record.bidPrice !== "string" || typeof record.askPrice !== "string") {
        throw new MarketDataError("MARKET_INVALID_DATA", `Book ticker response is missing bid/ask for ${symbol}.`);
      }
      try {
        validateQuote({ bid: record.bidPrice, ask: record.askPrice });
      } catch (error) {
        const detail = error instanceof QuoteError ? error.message : "invalid quote";
        throw new MarketDataError("MARKET_INVALID_DATA", `Book ticker rejected: ${detail}.`);
      }
      return { bid: record.bidPrice, ask: record.askPrice, at };
    },

    async fetchServerTime() {
      const body = await getJson("/api/v3/time");
      const serverTime = (body as { serverTime?: unknown } | null)?.serverTime;
      if (typeof serverTime !== "number" || !Number.isFinite(serverTime)) {
        throw new MarketDataError("MARKET_INVALID_DATA", "Server time response is malformed.");
      }
      return serverTime;
    },
  };
}
