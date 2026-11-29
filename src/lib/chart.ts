import type { Cycle } from "@/lib/db/repo";
import type { Candle } from "@/lib/market/candles";
import { D } from "@/lib/trading/math";

export interface CandleRow {
  candle: Candle;
  /** The decision cycle that ran right after this candle closed, if any. */
  cycle: Cycle | null;
  /**
   * Change of the strategy's equity (USDT) between the valuation taken after the
   * previous candle and the one taken after this candle. It contains the price move
   * of the held position during this candle plus the cost of a trade made at its close.
   * null when there is no pair of valuations for this candle.
   */
  equityDelta: string | null;
  /** Strategy equity at the valuation taken after this candle closed. */
  equityAfter: string | null;
}

interface SnapshotPoint {
  taken_at: string;
  strategy_equity_usdt: string;
}

/**
 * Joins candles with the experiment's decisions and valuations. A cycle belongs to the
 * candle whose close it processed; a valuation belongs to the candle that had most
 * recently closed when it was taken (within one candle length).
 */
export function buildCandleRows(
  candles: readonly Candle[],
  cycles: readonly Cycle[],
  snapshots: readonly SnapshotPoint[],
  intervalMs: number,
): CandleRow[] {
  const cycleByOpen = new Map<number, Cycle>();
  for (const cycle of cycles) cycleByOpen.set(new Date(cycle.interval_open_at).getTime(), cycle);

  const ordered = [...snapshots].sort((a, b) => new Date(a.taken_at).getTime() - new Date(b.taken_at).getTime());
  const afterByOpen = new Map<number, { equity: string; previous: string | null }>();
  ordered.forEach((snapshot, index) => {
    const takenAt = new Date(snapshot.taken_at).getTime();
    const closeBoundary = Math.floor(takenAt / intervalMs) * intervalMs;
    const candleOpen = closeBoundary - intervalMs;
    // Later valuations for the same candle (there should be none) do not overwrite the first.
    if (!afterByOpen.has(candleOpen)) {
      afterByOpen.set(candleOpen, {
        equity: snapshot.strategy_equity_usdt,
        previous: index > 0 ? (ordered[index - 1] as SnapshotPoint).strategy_equity_usdt : null,
      });
    }
  });

  return candles.map((candle) => {
    const valuation = afterByOpen.get(candle.openTime);
    return {
      candle,
      cycle: cycleByOpen.get(candle.openTime) ?? null,
      equityAfter: valuation?.equity ?? null,
      equityDelta: valuation && valuation.previous !== null ? new D(valuation.equity).minus(valuation.previous).toFixed(8) : null,
    };
  });
}
