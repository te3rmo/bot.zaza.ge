import { describe, expect, it } from "vitest";
import { REQUIRED_CANDLES, selectClosedCandles } from "@/lib/market/candles";
import { MarketDataError } from "@/lib/market/errors";
import { buildMarketSnapshot } from "@/lib/market/snapshot";
import { INTERVAL_MS } from "@/lib/time";
import { makeKlines } from "./fixtures/market";

const CLOSE = Date.parse("2026-01-10T08:00:00Z");
const OPEN = CLOSE - INTERVAL_MS;
const NOW = CLOSE + 2 * 60 * 1000;

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof MarketDataError) return error.code;
    throw error;
  }
  return "no error";
}

describe("selectClosedCandles", () => {
  it("drops the still-open candle and returns the latest 60 completed ones", () => {
    const candles = selectClosedCandles(makeKlines(OPEN, 61, true), NOW, OPEN);
    expect(candles).toHaveLength(REQUIRED_CANDLES);
    expect(candles[candles.length - 1]?.openTime).toBe(OPEN);
    expect(candles.every((candle) => candle.closeTime < NOW)).toBe(true);
  });

  it("rejects data whose newest completed candle is not the claimed interval", () => {
    // Binance has not published the just-closed candle yet: newest closed is one interval behind.
    expect(codeOf(() => selectClosedCandles(makeKlines(OPEN - INTERVAL_MS, 61, false), NOW, OPEN))).toBe("MARKET_STALE_DATA");
    // Only an incomplete candle would match the claimed interval: it must not be used.
    const onlyOpenMatches = makeKlines(OPEN - INTERVAL_MS, 61, true);
    expect(codeOf(() => selectClosedCandles(onlyOpenMatches, CLOSE - 60_000, OPEN))).toBe("MARKET_STALE_DATA");
  });

  it("rejects too few candles, gaps, bad boundaries and malformed numbers", () => {
    expect(codeOf(() => selectClosedCandles(makeKlines(OPEN, 40, true), NOW, OPEN))).toBe("MARKET_INVALID_DATA");

    const gap = makeKlines(OPEN, 61, true);
    gap.splice(10, 1);
    expect(codeOf(() => selectClosedCandles(gap, NOW, OPEN))).toBe("MARKET_INVALID_DATA");

    const badNumber = makeKlines(OPEN, 61, true) as unknown[][];
    (badNumber[5] as unknown[])[4] = "NaN";
    expect(codeOf(() => selectClosedCandles(badNumber, NOW, OPEN))).toBe("MARKET_INVALID_DATA");

    const badHigh = makeKlines(OPEN, 61, true) as unknown[][];
    (badHigh[5] as unknown[])[2] = "1.00";
    expect(codeOf(() => selectClosedCandles(badHigh, NOW, OPEN))).toBe("MARKET_INVALID_DATA");

    const badTime = makeKlines(OPEN, 61, true) as unknown[][];
    (badTime[5] as unknown[])[6] = ((badTime[5] as unknown[])[0] as number) + 1000;
    expect(codeOf(() => selectClosedCandles(badTime, NOW, OPEN))).toBe("MARKET_INVALID_DATA");

    expect(codeOf(() => selectClosedCandles({ code: -1121 }, NOW, OPEN))).toBe("MARKET_INVALID_DATA");
    expect(codeOf(() => selectClosedCandles([], NOW, OPEN))).toBe("MARKET_INVALID_DATA");
  });
});

describe("buildMarketSnapshot", () => {
  it("summarises the 60 candles into a compact, finite snapshot", () => {
    const snapshot = buildMarketSnapshot(selectClosedCandles(makeKlines(OPEN, 61, true), NOW, OPEN));
    expect(snapshot.candle_count).toBe(60);
    expect(snapshot.last_closed_candle_close_time_utc).toBe("2026-01-10T08:00:00.000Z");
    expect(snapshot.recent_candles).toHaveLength(12);
    expect(snapshot.rsi14).toBeGreaterThanOrEqual(0);
    expect(snapshot.rsi14).toBeLessThanOrEqual(100);
    expect(JSON.stringify(snapshot).length).toBeLessThan(2500);
    expect(JSON.stringify(snapshot)).not.toMatch(/NaN|Infinity/);
  });
});
