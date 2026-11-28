import type { MarketClient } from "@/lib/market/binance";
import { INTERVAL_MS } from "@/lib/time";

/**
 * Deterministic kline fixture in Binance's wire format. Prices follow a fixed
 * formula (no randomness), so every run sees identical data.
 */
export function makeKlines(lastClosedOpenMs: number, closedCount = 61, includeOpenCandle = true): unknown[] {
  const rows: unknown[] = [];
  const total = closedCount + (includeOpenCandle ? 1 : 0);
  const firstOpen = lastClosedOpenMs - (closedCount - 1) * INTERVAL_MS;
  let previousClose = 100_000;
  for (let i = 0; i < total; i += 1) {
    const openTime = firstOpen + i * INTERVAL_MS;
    const open = previousClose;
    const close = Math.round((100_000 + i * 35 + Math.sin(i / 3) * 400) * 100) / 100;
    const high = Math.max(open, close) + 120;
    const low = Math.min(open, close) - 110;
    rows.push([
      openTime,
      open.toFixed(2),
      high.toFixed(2),
      low.toFixed(2),
      close.toFixed(2),
      (150 + (i % 7) * 11.5).toFixed(5),
      openTime + INTERVAL_MS - 1,
      "0",
      1000 + i,
      "0",
      "0",
      "0",
    ]);
    previousClose = close;
  }
  return rows;
}

export interface FakeMarket extends MarketClient {
  klineCalls: number;
  quoteCalls: number;
  quote: { bid: string; ask: string };
  klines: unknown;
  failQuote: Error | null;
  failKlines: Error | null;
}

export function createFakeMarket(now: () => Date, klines: unknown, quote = { bid: "100000.00", ask: "100010.00" }): FakeMarket {
  const market: FakeMarket = {
    klineCalls: 0,
    quoteCalls: 0,
    quote,
    klines,
    failQuote: null,
    failKlines: null,
    async fetchKlines() {
      market.klineCalls += 1;
      if (market.failKlines) throw market.failKlines;
      return market.klines;
    },
    async fetchQuote() {
      market.quoteCalls += 1;
      if (market.failQuote) throw market.failQuote;
      return { ...market.quote, at: now().toISOString() };
    },
    async fetchServerTime() {
      return now().getTime();
    },
  };
  return market;
}
