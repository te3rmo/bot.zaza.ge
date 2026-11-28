import type { DecisionClient } from "@/lib/ai/openai";
import { PROMPT_VERSION, type DecisionInput } from "@/lib/ai/prompt";
import type { ClaimResult, Cycle, Experiment, FinalizePayload, RecentDecision, Repo } from "@/lib/db/repo";
import type { MarketClient } from "@/lib/market/binance";
import { selectClosedCandles, type Candle } from "@/lib/market/candles";
import { MarketDataError } from "@/lib/market/errors";
import { buildMarketSnapshot } from "@/lib/market/snapshot";
import { sanitizeMessage } from "@/lib/sanitize";
import { D, QuoteError, planTrade, type Action, type Quote } from "@/lib/trading/math";

/** The claim is a lease. It must outlive the bounded function duration (60 s). */
export const LEASE_SECONDS = 90;
export const MAX_ATTEMPTS = 3;

export interface CycleDeps {
  repo: Repo;
  market: MarketClient;
  ai: DecisionClient;
  ownerId: string;
  now: () => Date;
}

export type CycleRunResult =
  | { outcome: Exclude<ClaimResult["outcome"], "claimed" | "in_progress" | "already_done"> }
  | { outcome: "in_progress" | "already_done"; cycle: Cycle }
  | { outcome: "finished"; cycle: Cycle }
  /** Another worker took over the lease; this worker wrote nothing. */
  | { outcome: "lease_lost" };

function buildDecisionInput(
  nowIso: string,
  experiment: Experiment,
  candles: readonly Candle[],
  recent: readonly RecentDecision[],
): DecisionInput {
  const market = buildMarketSnapshot(candles);
  const lastClose = new D((candles[candles.length - 1] as Candle).close);
  const cash = new D(experiment.cash_usdt);
  const btcValue = new D(experiment.btc_qty).mul(lastClose);
  const equity = cash.plus(btcValue);
  return {
    decision_time_utc: nowIso,
    market,
    portfolio: {
      cash_usdt: cash.toFixed(2),
      btc_qty: experiment.btc_qty,
      btc_value_usdt_at_last_close: btcValue.toFixed(2),
      equity_usdt_at_last_close: equity.toFixed(2),
      exposure_pct: equity.gt(0) ? btcValue.div(equity).mul(100).toFixed(1) : "0.0",
      trade_step_usdt: new D(experiment.trade_notional_usdt).toFixed(2),
    },
    recent_decisions: recent.map((decision) => ({
      interval_close_utc: decision.interval_close_at,
      status: decision.status,
      suggested: decision.ai_action,
      executed: decision.executed_action,
      outcome: decision.outcome_code,
      exec_price: decision.exec_price,
    })),
  };
}

/**
 * Runs one decision cycle. Scheduled and manual invocations both go through this
 * function, so they share the same claim, freshness and execution rules.
 *
 * Failure policy: any upstream problem ends the cycle as `failed` with NO trade.
 * Nothing is ever back-filled, and fixtures are never substituted for live data.
 */
export async function runCycle(deps: CycleDeps, trigger: "cron" | "manual"): Promise<CycleRunResult> {
  const { repo, ownerId } = deps;
  const claim = await repo.claimCycle(ownerId, trigger, LEASE_SECONDS, MAX_ATTEMPTS);

  if (claim.outcome === "in_progress" || claim.outcome === "already_done") {
    return { outcome: claim.outcome, cycle: claim.cycle };
  }
  if (claim.outcome !== "claimed") return { outcome: claim.outcome };

  const { cycle, experiment, lease_token: leaseToken } = claim;

  const finalize = async (payload: FinalizePayload): Promise<CycleRunResult> => {
    const result = await repo.finalizeCycle(ownerId, cycle.id, leaseToken, payload);
    return result.ok ? { outcome: "finished", cycle: result.cycle } : { outcome: "lease_lost" };
  };

  /** Valuation only: a failed cycle still gets an equity sample when a quote is available. */
  const quoteForValuation = async (): Promise<Quote | null> => {
    try {
      return await deps.market.fetchQuote();
    } catch {
      return null;
    }
  };

  try {
    if (experiment.prompt_version !== PROMPT_VERSION) {
      return await finalize({
        status: "failed",
        outcome_code: "PROMPT_VERSION_MISMATCH",
        error_message: `Experiment was started with prompt ${experiment.prompt_version} but the deployed code has ${PROMPT_VERSION}.`,
      });
    }

    // A reclaimed cycle that already holds a valid decision reuses it: one decision per interval.
    let action: Action | null = claim.reclaimed ? cycle.ai_action : null;

    if (action === null) {
      const raw = await deps.market.fetchKlines();
      const candles = selectClosedCandles(raw, deps.now().getTime(), new Date(cycle.interval_open_at).getTime());
      const input = buildDecisionInput(deps.now().toISOString(), experiment, candles, claim.recent_decisions);

      const ai = await deps.ai.decide(experiment.model, input);
      const recorded = await repo.recordAiResult(cycle.id, leaseToken, PROMPT_VERSION, input, ai);
      if (!recorded.ok) return { outcome: "lease_lost" };

      if (!ai.ok) {
        return await finalize({
          status: "failed",
          outcome_code: ai.code,
          error_message: sanitizeMessage(ai.message),
          retryable: ai.retryable,
          quote: await quoteForValuation(),
        });
      }
      action = ai.action;
    }

    // Fresh, uncached quote AFTER the decision. It prices the fill and values both portfolios.
    const quote = await deps.market.fetchQuote();
    const plan = planTrade(
      action,
      { cashUsdt: experiment.cash_usdt, btcQty: experiment.btc_qty },
      quote,
      {
        feeBps: experiment.fee_bps,
        slippageBps: experiment.slippage_bps,
        tradeNotionalUsdt: experiment.trade_notional_usdt,
        minTradeUsdt: experiment.min_trade_usdt,
      },
    );

    if (plan.kind === "none") {
      return await finalize({ status: "completed", outcome_code: plan.reason, quote });
    }
    return await finalize({
      status: "completed",
      outcome_code: "FILLED",
      quote,
      fill: plan.fill,
      expected_cash_usdt: experiment.cash_usdt,
      expected_btc_qty: experiment.btc_qty,
    });
  } catch (error) {
    if (error instanceof MarketDataError) {
      return await finalize({
        status: "failed",
        outcome_code: error.code,
        error_message: sanitizeMessage(error.message),
        retryable: error.retryable,
      });
    }
    if (error instanceof QuoteError) {
      return await finalize({
        status: "failed",
        outcome_code: "MARKET_INVALID_DATA",
        error_message: sanitizeMessage(error.message),
      });
    }
    // Unknown failure (including a database error): try to record it, then rethrow.
    // If recording fails too, the lease simply expires and the cycle is recovered later.
    await finalize({
      status: "failed",
      outcome_code: "INTERNAL_ERROR",
      error_message: "Unexpected internal error; no trade was made.",
      retryable: true,
    }).catch(() => undefined);
    throw error;
  }
}
