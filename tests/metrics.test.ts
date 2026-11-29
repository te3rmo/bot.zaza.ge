import { describe, expect, it } from "vitest";
import type { ExperimentView } from "@/lib/db/repo";
import { describeCycle } from "@/lib/labels";
import { computeMetrics, estimateAiCostUsd } from "@/lib/metrics";
import { formatTbilisi, nextScheduledRun } from "@/lib/time";

const pricing = { inputUsdPer1M: "2", cachedInputUsdPer1M: "0.5", outputUsdPer1M: "8", usdToUsdt: "1" };

function dashboard(): ExperimentView {
  return {
    experiment: {
      id: "33333333-3333-4333-8333-333333333333",
      owner_id: "11111111-1111-4111-8111-111111111111",
      symbol: "BTCUSDT",
      status: "running",
      strategy_key: "trend-4h",
      started_at: "2026-01-10T07:00:00.000Z",
      paused_at: null,
      ended_at: null,
      auto_end_at: null,
      interval_seconds: 14400,
      initial_cash_usdt: "1000.00000000",
      trade_notional_usdt: "100.00000000",
      min_trade_usdt: "5.00000000",
      fee_bps: "10.0000",
      slippage_bps: "5.0000",
      grace_seconds: 1200,
      max_quote_age_seconds: 15,
      model: "test-model",
      prompt_version: "btc-4h-trend-v1",
      cash_usdt: "800.00000000",
      btc_qty: "0.00200000",
      benchmark_cash_usdt: "0.00000500",
      benchmark_btc_qty: "0.00998000",
      benchmark_entry_price: "100060.00500000",
      benchmark_entry_gross_usdt: "998.59884990",
      benchmark_entry_fee_usdt: "0.99859885",
      start_bid: "100000.00000000",
      start_ask: "100010.00000000",
      start_quote_at: "2026-01-10T07:00:00.000Z",
    },
    eligibility: { eligible: false, reason: "already_done", interval_open_at: "2026-01-11T04:00:00.000Z", interval_close_at: "2026-01-11T08:00:00.000Z", deadline_at: "2026-01-11T08:20:00.000Z" },
    totals: { cycles: 6, ai_calls: 6, input_tokens: 9000, cached_input_tokens: 1000, output_tokens: 500, calls_without_usage: 0, last_cycle_at: "2026-01-11T08:02:09.000Z", trade_count: 2, fees_usdt: "0.19980000" },
    cycles: [],
    snapshots: [
      { taken_at: "2026-01-10T07:00:00.000Z", bid: "100000.00000000", strategy_equity_usdt: "1000.00000000", benchmark_equity_usdt: "998.00000500" },
      { taken_at: "2026-01-10T12:02:00.000Z", bid: "105000.00000000", strategy_equity_usdt: "1010.00000000", benchmark_equity_usdt: "1047.90000500" },
      { taken_at: "2026-01-10T16:02:00.000Z", bid: "95000.00000000", strategy_equity_usdt: "989.80000000", benchmark_equity_usdt: "948.10000500" },
    ],
  };
}

describe("computeMetrics", () => {
  it("marks both portfolios at the same bid and reports returns, fees and drawdown", () => {
    const metrics = computeMetrics(dashboard(), { bid: "110000.00", ask: "110010.00", at: "2026-01-11T08:03:00.000Z" }, pricing);
    expect(metrics.valuation).toEqual({ bid: "110000.00", at: "2026-01-11T08:03:00.000Z", source: "live" });
    // 800 + 0.002 * 110000 = 1020
    expect(metrics.strategy.equityUsdt).toBe("1020.00000000");
    expect(metrics.strategy.netReturn).toBe("0.020000");
    // 0.000005 + 0.00998 * 110000 = 1097.800005
    expect(metrics.benchmark.equityUsdt).toBe("1097.80000500");
    expect(metrics.benchmark.netReturn).toBe("0.097800");
    // strategy peak 1010 -> 989.8 = 2%; benchmark peak 1047.900005 -> 948.100005
    expect(metrics.strategy.maxDrawdown).toBe("0.020000");
    expect(metrics.benchmark.maxDrawdown).toBe("0.095238");
    expect(metrics.feesUsdt).toBe("0.19980000");
    expect(metrics.tradeCount).toBe(2);
  });

  it("reports the profit or loss as if the open position were sold for real money", () => {
    const metrics = computeMetrics(dashboard(), { bid: "110000.00", ask: "110010.00", at: "2026-01-11T08:03:00.000Z" }, pricing);
    // Sell 0.002 BTC at 110000 * 0.9995 = 109945 -> 219.89 gross, fee 0.21989 -> 219.67011
    expect(metrics.cashOut.valueUsdt).toBe("1019.67011000");
    expect(metrics.cashOut.pnlUsdt).toBe("19.67011000");
    // mark-to-market 1020 minus cash-out value
    expect(metrics.cashOut.exitCostUsdt).toBe("0.32989000");
    // AI cost 0.0205 USD at 1 USD = 1 USDT
    expect(metrics.cashOut.pnlAfterAiCostUsdt).toBe("19.64961000");

    const flat = dashboard();
    flat.experiment.cash_usdt = "997.50000000";
    flat.experiment.btc_qty = "0.00000000";
    const loss = computeMetrics(flat, null, { ...pricing, outputUsdPer1M: undefined });
    expect(loss.cashOut).toEqual({ valueUsdt: "997.50000000", pnlUsdt: "-2.50000000", exitCostUsdt: "0.00000000", pnlAfterAiCostUsdt: null });
  });

  it("falls back to the last sampled valuation when no live quote is available", () => {
    const metrics = computeMetrics(dashboard(), null, pricing);
    expect(metrics.valuation).toEqual({ bid: "95000.00000000", at: "2026-01-10T16:02:00.000Z", source: "sampled" });
    expect(metrics.strategy.equityUsdt).toBe("990.00000000");
  });

  it("estimates the AI cost separately and subtracts it under the disclosed USD/USDT assumption", () => {
    // (8000 * 2 + 1000 * 0.5 + 500 * 8) / 1e6 = 0.0205 USD
    expect(estimateAiCostUsd({ inputTokens: 9000, cachedInputTokens: 1000, outputTokens: 500 }, pricing)).toBe("0.020500");
    const metrics = computeMetrics(dashboard(), { bid: "110000.00", ask: "110010.00", at: "x" }, { ...pricing, usdToUsdt: "1.001" });
    expect(metrics.ai.costUsd).toBe("0.020500");
    expect(metrics.ai.costUsdt).toBe("0.020521");
    // (1020 - 0.0205205 - 1000) / 1000
    expect(metrics.netReturnAfterAiCost).toBe("0.019979");
  });

  it("shows the cost as unknown when a price is missing", () => {
    const metrics = computeMetrics(dashboard(), null, { ...pricing, outputUsdPer1M: undefined });
    expect(metrics.ai.costUsd).toBeNull();
    expect(metrics.ai.costUsdt).toBeNull();
    expect(metrics.netReturnAfterAiCost).toBeNull();
  });
});

describe("schedule and time zone", () => {
  it("computes the next run of the 2 */4 UTC schedule", () => {
    expect(nextScheduledRun(new Date("2026-01-10T08:01:59Z")).toISOString()).toBe("2026-01-10T08:02:00.000Z");
    expect(nextScheduledRun(new Date("2026-01-10T08:02:00Z")).toISOString()).toBe("2026-01-10T12:02:00.000Z");
    expect(nextScheduledRun(new Date("2026-01-10T23:30:00Z")).toISOString()).toBe("2026-01-11T00:02:00.000Z");
    // 1-hour experiments run at minute 2 of every hour.
    const hour = 60 * 60 * 1000;
    expect(nextScheduledRun(new Date("2026-01-10T08:02:00Z"), hour).toISOString()).toBe("2026-01-10T09:02:00.000Z");
    expect(nextScheduledRun(new Date("2026-01-10T08:01:00Z"), hour).toISOString()).toBe("2026-01-10T08:02:00.000Z");
  });

  it("renders stored UTC instants in Asia/Tbilisi (UTC+4)", () => {
    const text = formatTbilisi("2026-01-10T20:02:00.000Z");
    expect(text).toContain("11");
    expect(text).toContain("00:02");
    expect(formatTbilisi(null)).toBe("—");
  });
});

describe("journal wording", () => {
  const base = dashboardCycle();

  it("distinguishes HOLD from an upstream failure", () => {
    const hold = describeCycle({ ...base, status: "completed", ai_action: "HOLD", outcome_code: "HOLD", executed_action: "NONE" }, base.claimed_at);
    const failed = describeCycle({ ...base, status: "failed", ai_action: null, outcome_code: "AI_TIMEOUT", executed_action: "NONE" }, base.claimed_at);
    expect(hold.tone).toBe("hold");
    expect(failed.tone).toBe("fail");
    expect(hold.badge).not.toBe(failed.badge);
    expect(hold.happened).not.toBe(failed.happened);
  });

  it("explains a skipped trade and an executed one", () => {
    const skipped = describeCycle({ ...base, status: "completed", ai_action: "BUY", outcome_code: "INSUFFICIENT_CASH", executed_action: "NONE" }, base.claimed_at);
    expect(skipped.tone).toBe("skip");
    const traded = describeCycle({
      ...base, status: "completed", ai_action: "BUY", outcome_code: "FILLED", executed_action: "BUY",
      fill: { side: "BUY", exec_price: "100060.00500000", qty_btc: "0.00099840", gross_usdt: "99.89990899", fee_usdt: "0.09989991", cash_after: "900.00019110", btc_after: "0.00099840" },
    }, base.claimed_at);
    expect(traded.tone).toBe("trade");
    expect(traded.happened).toContain("100 060.01");
  });
});

function dashboardCycle() {
  return {
    id: "44444444-4444-4444-8444-444444444444",
    interval_open_at: "2026-01-10T04:00:00.000Z",
    interval_close_at: "2026-01-10T08:00:00.000Z",
    status: "completed" as "completed" | "failed" | "skipped" | "claimed",
    trigger: "cron" as const,
    attempt: 1,
    lease_expires_at: null,
    claimed_at: "2026-01-10T08:02:00.000Z",
    finished_at: "2026-01-10T08:02:09.000Z",
    model: "test-model",
    prompt_version: "btc-4h-trend-v1",
    ai_action: null as "BUY" | "SELL" | "HOLD" | null,
    ai_rationale: null,
    ai_calls: 1,
    input_tokens: 1200,
    cached_input_tokens: 0,
    output_tokens: 80,
    reasoning_tokens: 0,
    total_tokens: 1280,
    usage_reported: true,
    executed_action: "NONE" as "BUY" | "SELL" | "NONE" | null,
    outcome_code: null as string | null,
    error_message: null,
    retryable: false,
    quote_bid: null,
    quote_ask: null,
    quote_at: null,
    fill: null as null | { side: "BUY" | "SELL"; exec_price: string; qty_btc: string; gross_usdt: string; fee_usdt: string; cash_after: string; btc_after: string },
  };
}
