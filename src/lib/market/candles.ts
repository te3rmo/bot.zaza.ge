import { INTERVAL_MS } from "@/lib/time";
import { MarketDataError } from "./errors";

export const REQUIRED_CANDLES = 60;
/** Two extra rows: the still-open candle plus one spare, so 60 closed candles always remain. */
export const KLINE_REQUEST_LIMIT = REQUIRED_CANDLES + 2;

export interface Candle {
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

const DECIMAL_PATTERN = /^\d+(\.\d+)?$/;

function invalid(message: string): MarketDataError {
  return new MarketDataError("MARKET_INVALID_DATA", message);
}

function parsePrice(raw: unknown, label: string, index: number, allowZero = false): number {
  if (typeof raw !== "string" || !DECIMAL_PATTERN.test(raw)) {
    throw invalid(`Candle ${index}: ${label} is not a decimal string`);
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || (!allowZero && value === 0)) {
    throw invalid(`Candle ${index}: ${label} is out of range`);
  }
  return value;
}

function parseCandle(row: unknown, index: number, intervalMs: number): Candle {
  if (!Array.isArray(row) || row.length < 7) throw invalid(`Candle ${index}: unexpected row shape`);
  const [openTime, open, high, low, close, volume, closeTime] = row as unknown[];
  if (typeof openTime !== "number" || !Number.isSafeInteger(openTime) || openTime <= 0) {
    throw invalid(`Candle ${index}: open time is not an integer`);
  }
  if (openTime % intervalMs !== 0) throw invalid(`Candle ${index}: open time is not on a candle boundary`);
  if (closeTime !== openTime + intervalMs - 1) throw invalid(`Candle ${index}: close time does not match the candle length`);

  const candle: Candle = {
    openTime,
    closeTime,
    open: parsePrice(open, "open", index),
    high: parsePrice(high, "high", index),
    low: parsePrice(low, "low", index),
    close: parsePrice(close, "close", index),
    volume: parsePrice(volume, "volume", index, true),
  };
  if (candle.high < Math.max(candle.open, candle.close) || candle.low > Math.min(candle.open, candle.close) || candle.low > candle.high) {
    throw invalid(`Candle ${index}: high/low do not contain open/close`);
  }
  return candle;
}

/**
 * Validates a raw kline payload and returns every candle in it, including a still-open
 * last one. For display only: trading decisions use selectClosedCandles below.
 */
export function parseCandles(raw: unknown, intervalMs: number): Candle[] {
  if (!Array.isArray(raw) || raw.length === 0) throw invalid("Kline response is not a non-empty array");
  const all = raw.map((row, index) => parseCandle(row, index, intervalMs));
  for (let i = 1; i < all.length; i += 1) {
    if ((all[i] as Candle).openTime !== (all[i - 1] as Candle).openTime + intervalMs) {
      throw invalid(`Candle ${i}: gap or disorder in the candle sequence`);
    }
  }
  return all;
}

/**
 * Validates a raw Binance kline payload and returns exactly the latest 60 COMPLETED
 * candles of the given length (four hours by default). The still-open candle is dropped by comparing its close time
 * with `nowMs`. The newest completed candle must be the claimed interval, otherwise
 * the data is stale (or from the future) and the cycle must not trade on it.
 */
export function selectClosedCandles(raw: unknown, nowMs: number, expectedOpenMs: number, intervalMs: number = INTERVAL_MS): Candle[] {
  if (!Array.isArray(raw) || raw.length === 0) throw invalid("Kline response is not a non-empty array");

  const all = raw.map((row, index) => parseCandle(row, index, intervalMs));
  for (let i = 1; i < all.length; i += 1) {
    const previous = all[i - 1] as Candle;
    const current = all[i] as Candle;
    if (current.openTime !== previous.openTime + intervalMs) {
      throw invalid(`Candle ${i}: gap or disorder in the candle sequence`);
    }
  }

  const closed = all.filter((candle) => candle.closeTime < nowMs);
  const last = closed[closed.length - 1];
  if (!last) throw new MarketDataError("MARKET_STALE_DATA", "No completed candle in the response", { retryable: true });

  if (last.openTime !== expectedOpenMs) {
    throw new MarketDataError(
      "MARKET_STALE_DATA",
      `Latest completed candle opens at ${new Date(last.openTime).toISOString()} but the claimed interval opens at ${new Date(expectedOpenMs).toISOString()}`,
      { retryable: last.openTime < expectedOpenMs },
    );
  }
  if (closed.length < REQUIRED_CANDLES) {
    throw invalid(`Only ${closed.length} completed candles available, ${REQUIRED_CANDLES} required`);
  }
  return closed.slice(-REQUIRED_CANDLES);
}
