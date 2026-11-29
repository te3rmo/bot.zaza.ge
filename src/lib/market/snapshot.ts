import type { Candle } from "./candles";

/** Indicators are descriptive inputs for the model; they never touch the accounting. */

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function sma(values: readonly number[], period: number): number {
  const slice = values.slice(-period);
  return slice.reduce((sum, value) => sum + value, 0) / slice.length;
}

function rsi(closes: readonly number[], period: number): number {
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i += 1) {
    const change = (closes[i] as number) - (closes[i - 1] as number);
    if (change >= 0) gain += change;
    else loss -= change;
  }
  gain /= period;
  loss /= period;
  for (let i = period + 1; i < closes.length; i += 1) {
    const change = (closes[i] as number) - (closes[i - 1] as number);
    gain = (gain * (period - 1) + Math.max(change, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-change, 0)) / period;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

function atrPercent(candles: readonly Candle[], period: number): number {
  const ranges: number[] = [];
  for (let i = 1; i < candles.length; i += 1) {
    const current = candles[i] as Candle;
    const previousClose = (candles[i - 1] as Candle).close;
    ranges.push(Math.max(current.high - current.low, Math.abs(current.high - previousClose), Math.abs(current.low - previousClose)));
  }
  const last = candles[candles.length - 1] as Candle;
  return (sma(ranges, period) / last.close) * 100;
}

function pctChange(closes: readonly number[], candlesBack: number): number {
  const last = closes[closes.length - 1] as number;
  const earlier = closes[closes.length - 1 - candlesBack] as number;
  return ((last - earlier) / earlier) * 100;
}

export interface MarketSnapshot {
  symbol: string;
  interval: "4h" | "1h" | "15m";
  candle_count: number;
  last_closed_candle_close_time_utc: string;
  last_close: number;
  /** Percentage change over three look-backs; the keys name the period (e.g. "4h", "24h", "7d"). */
  change_pct: Record<string, number>;
  sma20: number;
  sma50: number;
  close_vs_sma20_pct: number;
  close_vs_sma50_pct: number;
  rsi14: number;
  atr14_pct: number;
  range_60: { high: number; low: number; position_pct: number };
  /** Newest last. Each row: [close_time_utc, open, high, low, close, volume_btc]. */
  recent_candles: Array<[string, number, number, number, number, number]>;
}

export interface SnapshotSpec {
  symbol?: string;
  interval: "4h" | "1h" | "15m";
  changes: ReadonlyArray<readonly [label: string, candlesBack: number]>;
}

const DEFAULT_SPEC: SnapshotSpec = { interval: "4h", changes: [["4h", 1], ["24h", 6], ["7d", 42]] };

/** Compact description of the 60 completed candles sent to the model. */
export function buildMarketSnapshot(candles: readonly Candle[], spec: SnapshotSpec = DEFAULT_SPEC): MarketSnapshot {
  if (candles.length < 51) throw new Error("At least 51 candles are required to build a snapshot");
  const closes = candles.map((candle) => candle.close);
  const last = candles[candles.length - 1] as Candle;
  const high = Math.max(...candles.map((candle) => candle.high));
  const low = Math.min(...candles.map((candle) => candle.low));
  const sma20 = sma(closes, 20);
  const sma50 = sma(closes, 50);

  return {
    symbol: spec.symbol ?? "BTCUSDT",
    interval: spec.interval,
    candle_count: candles.length,
    last_closed_candle_close_time_utc: new Date(last.closeTime + 1).toISOString(),
    last_close: round(last.close, 2),
    change_pct: Object.fromEntries(spec.changes.map(([label, back]) => [label, round(pctChange(closes, back), 2)])),
    sma20: round(sma20, 2),
    sma50: round(sma50, 2),
    close_vs_sma20_pct: round(((last.close - sma20) / sma20) * 100, 2),
    close_vs_sma50_pct: round(((last.close - sma50) / sma50) * 100, 2),
    rsi14: round(rsi(closes, 14), 1),
    atr14_pct: round(atrPercent(candles, 14), 2),
    range_60: {
      high: round(high, 2),
      low: round(low, 2),
      position_pct: high === low ? 50 : round(((last.close - low) / (high - low)) * 100, 1),
    },
    recent_candles: candles.slice(-12).map((candle) => [
      new Date(candle.closeTime + 1).toISOString(),
      round(candle.open, 2),
      round(candle.high, 2),
      round(candle.low, 2),
      round(candle.close, 2),
      round(candle.volume, 2),
    ]),
  };
}
