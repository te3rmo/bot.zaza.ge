import type { DashboardWithExperiment } from "@/lib/db/repo";
import { D, equityAtBid, fractionReturn, maxDrawdown, type Quote } from "@/lib/trading/math";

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
  data: DashboardWithExperiment,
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

  return {
    valuation,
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
