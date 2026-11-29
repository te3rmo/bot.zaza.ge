import type { ExperimentView } from "@/lib/db/repo";
import { D, equityAtBid, fractionReturn, maxDrawdown, sellExecPrice, type Quote } from "@/lib/trading/math";

export interface PricingInput {
  inputUsdPer1M: string | undefined;
  cachedInputUsdPer1M: string | undefined;
  outputUsdPer1M: string | undefined;
  usdToUsdt: string;
}

export interface PortfolioMetrics {
  equityUsdt: string;
  /** (equity - initial) / initial, after simulated trading fees and slippage. */
  netReturn: string;
  /** Largest peak-to-trough decline over the sampled equity points. */
  maxDrawdown: string;
}

export interface DashboardMetrics {
  valuation: { bid: string; at: string; source: "live" | "sampled" };
  strategy: PortfolioMetrics & { cashUsdt: string; btcQty: string; btcValueUsdt: string };
  benchmark: PortfolioMetrics;
  feesUsdt: string;
  tradeCount: number;
  ai: {
    calls: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    /** null = unknown (prices not configured). */
    costUsd: string | null;
    costUsdt: string | null;
    /** True when some model calls reported no usage, so the estimate is a lower bound. */
    incomplete: boolean;
  };
  /** Strategy return after subtracting the estimated AI cost; null when the cost is unknown. */
  netReturnAfterAiCost: string | null;
  /**
   * "If this had been real money": profit or loss in USDT after also selling whatever
   * position is still open, at the bid with the experiment's own slippage and fee.
   */
  cashOut: {
    /** What the portfolio would be worth fully in USDT. */
    valueUsdt: string;
    /** valueUsdt minus the initial cash. Negative = loss. */
    pnlUsdt: string;
    /** Cost of selling the open position (slippage + fee); 0 when nothing is held. */
    exitCostUsdt: string;
    /** pnlUsdt minus the estimated AI cost; null when that cost is unknown. */
    pnlAfterAiCostUsdt: string | null;
  };
}

const MILLION = new D(1_000_000);

/**
 * Estimated model cost in USD from recorded token usage. Output tokens already
 * include reasoning tokens. Cached input tokens use their own price when it is
 * configured, otherwise the normal input price (a conservative over-estimate).
 */
export function estimateAiCostUsd(
  usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number },
  pricing: PricingInput,
): string | null {
  if (pricing.inputUsdPer1M === undefined || pricing.outputUsdPer1M === undefined) return null;
  const cached = Math.min(usage.cachedInputTokens, usage.inputTokens);
  const uncached = usage.inputTokens - cached;
  const cost = new D(uncached)
    .mul(pricing.inputUsdPer1M)
    .plus(new D(cached).mul(pricing.cachedInputUsdPer1M ?? pricing.inputUsdPer1M))
    .plus(new D(usage.outputTokens).mul(pricing.outputUsdPer1M))
    .div(MILLION);
  return cost.toFixed(6);
}

/**
 * Both portfolios are valued at the same bid and the same instant. Equity is
 * mark-to-market: hypothetical liquidation fees and slippage are NOT deducted,
 * for either portfolio.
 */
export function computeMetrics(
  data: ExperimentView,
  liveQuote: Quote | null,
  pricing: PricingInput,
): DashboardMetrics {
  const { experiment, snapshots, totals } = data;
  const lastSnapshot = snapshots[snapshots.length - 1];
  const valuation = liveQuote
    ? { bid: liveQuote.bid, at: liveQuote.at, source: "live" as const }
    : { bid: lastSnapshot?.bid ?? experiment.start_bid, at: lastSnapshot?.taken_at ?? experiment.start_quote_at, source: "sampled" as const };

  const initial = new D(experiment.initial_cash_usdt);
  const strategyEquity = equityAtBid(experiment.cash_usdt, experiment.btc_qty, valuation.bid);
  const benchmarkEquity = equityAtBid(experiment.benchmark_cash_usdt, experiment.benchmark_btc_qty, valuation.bid);

  const usage = {
    inputTokens: totals.input_tokens,
    cachedInputTokens: totals.cached_input_tokens,
    outputTokens: totals.output_tokens,
  };
  const costUsd = estimateAiCostUsd(usage, pricing);
  const costUsdt = costUsd === null ? null : new D(costUsd).mul(pricing.usdToUsdt);

  // Selling the open position: bid minus slippage, then the fee, exactly like a SELL fill.
  const qty = new D(experiment.btc_qty);
  const exitGross = qty.mul(sellExecPrice(new D(valuation.bid), new D(experiment.slippage_bps)));
  const exitFee = exitGross.mul(new D(experiment.fee_bps)).div(10_000);
  const cashOutValue = new D(experiment.cash_usdt).plus(exitGross).minus(exitFee);
  const pnl = cashOutValue.minus(initial);

  return {
    valuation,
    cashOut: {
      valueUsdt: cashOutValue.toFixed(8),
      pnlUsdt: pnl.toFixed(8),
      exitCostUsdt: strategyEquity.minus(cashOutValue).toFixed(8),
      pnlAfterAiCostUsdt: costUsdt === null ? null : pnl.minus(costUsdt).toFixed(8),
    },
    strategy: {
      equityUsdt: strategyEquity.toFixed(8),
      netReturn: fractionReturn(strategyEquity, initial).toFixed(6),
      maxDrawdown: maxDrawdown(snapshots.map((s) => s.strategy_equity_usdt)).toFixed(6),
      cashUsdt: experiment.cash_usdt,
      btcQty: experiment.btc_qty,
      btcValueUsdt: new D(experiment.btc_qty).mul(valuation.bid).toFixed(8),
    },
    benchmark: {
      equityUsdt: benchmarkEquity.toFixed(8),
      netReturn: fractionReturn(benchmarkEquity, initial).toFixed(6),
      maxDrawdown: maxDrawdown(snapshots.map((s) => s.benchmark_equity_usdt)).toFixed(6),
    },
    feesUsdt: totals.fees_usdt,
    tradeCount: totals.trade_count,
    ai: {
      calls: totals.ai_calls,
      ...usage,
      costUsd,
      costUsdt: costUsdt === null ? null : costUsdt.toFixed(6),
      incomplete: totals.calls_without_usage > 0,
    },
    netReturnAfterAiCost: costUsdt === null ? null : fractionReturn(strategyEquity.minus(costUsdt), initial).toFixed(6),
  };
}
