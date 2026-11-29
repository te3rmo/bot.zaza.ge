import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DIP_4H_PROMPT, PROMPT_VERSION, SYSTEM_PROMPT, TREND_1H_PROMPT } from "@/lib/ai/prompt";
import { runAllCycles, runCycle as runCycleFor, LEASE_SECONDS, MAX_ATTEMPTS, type CycleDeps } from "@/lib/cycle/run-cycle";
import type { ExperimentConfig } from "@/lib/db/repo";
import { MarketDataError } from "@/lib/market/errors";
import { getStrategy } from "@/lib/strategies";
import { INTERVAL_MS } from "@/lib/time";
import { D, computeBenchmarkEntry, planTrade } from "@/lib/trading/math";
import { aiFailure, createFakeAi, decision, type FakeAi } from "./fixtures/ai";
import { createFakeMarket, makeKlines, type FakeMarket } from "./fixtures/market";
import { createTestDb, type TestDb } from "./helpers/db";

const OWNER = "11111111-1111-4111-8111-111111111111";
const STRANGER = "22222222-2222-4222-8222-222222222222";

const START = "2026-01-10T07:00:00.000Z";
const CLOSE = "2026-01-10T08:00:00.000Z";
const RUN = "2026-01-10T08:02:00.000Z";
const OPEN_MS = Date.parse(CLOSE) - INTERVAL_MS;

const config: ExperimentConfig = {
  strategy_key: "trend-4h",
  symbol: "BTCUSDT",
  interval_seconds: 14400,
  duration_seconds: null,
  initial_cash_usdt: "1000",
  trade_notional_usdt: "100",
  min_trade_usdt: "5",
  fee_bps: "10",
  slippage_bps: "5",
  grace_seconds: 1200,
  max_quote_age_seconds: 15,
  model: "test-model",
  prompt_version: PROMPT_VERSION,
};

let db: TestDb;
let clock: Date;
let market: FakeMarket;
let ai: FakeAi;
let deps: CycleDeps;
/** Id of the experiment created by the last startExperiment() call. */
let expId = "00000000-0000-4000-8000-000000000000";

/** Runs a cycle for the current experiment (the common case in these tests). */
function runCycle(d: CycleDeps, trigger: "cron" | "manual") {
  return runCycleFor(d, expId, trigger);
}

async function setTime(iso: string) {
  clock = new Date(iso);
  await db.setNow(iso);
}

async function advance(seconds: number) {
  await setTime(new Date(clock.getTime() + seconds * 1000).toISOString());
}

async function startExperiment(owner = OWNER, overrides: Partial<ExperimentConfig> = {}) {
  const quote = await market.fetchQuote();
  const benchmark = computeBenchmarkEntry(config.initial_cash_usdt, quote, { feeBps: config.fee_bps, slippageBps: config.slippage_bps });
  const result = await db.repo.startExperiment(owner, { ...config, ...overrides }, quote, benchmark);
  if (result.ok) expId = result.experiment.id;
  return result;
}

async function startStrategy(key: string) {
  const strategy = getStrategy(key);
  if (!strategy) throw new Error(`unknown strategy ${key}`);
  const result = await startExperiment(OWNER, {
    strategy_key: strategy.key,
    symbol: strategy.symbol,
    interval_seconds: strategy.intervalSeconds,
    duration_seconds: strategy.durationSeconds,
    grace_seconds: strategy.graceSeconds,
    prompt_version: strategy.promptVersion,
  });
  if (!result.ok) throw new Error(result.reason);
  return result.experiment;
}

async function balances() {
  const [row] = await db.rows<{ cash_usdt: string; btc_qty: string; status: string }>(
    "select cash_usdt::text, btc_qty::text, status from experiments where id = $1",
    [expId],
  );
  if (!row) throw new Error("no experiment");
  return row;
}

async function count(table: string): Promise<number> {
  const [row] = await db.rows<{ n: number }>(`select count(*)::int as n from ${table}`);
  return row?.n ?? -1;
}

/** The strategy ledger must always reproduce the stored balances exactly. */
async function expectLedgerReconciles() {
  const [row] = await db.rows<{ cash_diff: string; btc_diff: string }>(`
    select (e.cash_usdt - coalesce(sum(l.amount) filter (where l.asset = 'USDT'), 0))::text as cash_diff,
           (e.btc_qty - coalesce(sum(l.amount) filter (where l.asset <> 'USDT'), 0))::text as btc_diff
    from experiments e
    left join ledger_entries l on l.experiment_id = e.id and l.portfolio = 'strategy'
    group by e.id`);
  const rows = await db.rows<{ cash_diff: string; btc_diff: string }>(`
    select (e.cash_usdt - coalesce(sum(l.amount) filter (where l.asset = 'USDT'), 0))::text as cash_diff,
           (e.btc_qty - coalesce(sum(l.amount) filter (where l.asset <> 'USDT'), 0))::text as btc_diff
    from experiments e
    left join ledger_entries l on l.experiment_id = e.id and l.portfolio = 'strategy'
    group by e.id`);
  expect(row).toBeDefined();
  for (const item of rows) {
    expect(new D(item.cash_diff).isZero()).toBe(true);
    expect(new D(item.btc_diff).isZero()).toBe(true);
  }
}

beforeEach(async () => {
  db = await createTestDb();
  await setTime(START);
  market = createFakeMarket(() => clock, makeKlines(OPEN_MS, 61, true));
  ai = createFakeAi("HOLD");
  deps = { repo: db.repo, market, ai, ownerId: OWNER, now: () => clock };
});

afterEach(async () => {
  await db.close();
});

describe("fresh installation", () => {
  it("reports an honest empty state", async () => {
    const dashboard = await db.repo.getDashboard(OWNER);
    expect(dashboard.experiments).toEqual([]);
    expect(dashboard.ended_count).toBe(0);
    expect(await runAllCycles(deps, "cron")).toEqual([]);
    expect(await runCycle(deps, "cron")).toEqual({ outcome: "no_experiment" });
    expect(await count("cycles")).toBe(0);
  });
});

describe("experiment start and benchmark", () => {
  it("funds the strategy with 1000 USDT and buys the benchmark once from the same quote", async () => {
    const result = await startExperiment();
    if (!result.ok) throw new Error(result.reason);
    const exp = result.experiment;

    expect(exp.cash_usdt).toBe("1000.00000000");
    expect(exp.btc_qty).toBe("0.00000000");
    expect(exp.benchmark_entry_price).toBe("100060.00500000");
    const invested = new D(exp.benchmark_entry_gross_usdt).plus(exp.benchmark_entry_fee_usdt).plus(exp.benchmark_cash_usdt);
    expect(invested.toFixed(8)).toBe("1000.00000000");

    const snapshots = await db.rows<{ strategy: string; benchmark: string; bid: string }>(
      "select strategy_equity_usdt::text as strategy, benchmark_equity_usdt::text as benchmark, bid::text from equity_snapshots",
    );
    expect(exp.strategy_key).toBe("trend-4h");
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.strategy).toBe("1000.00000000");
    // same bid, same timestamp; the benchmark already carries its entry costs
    expect(new D(snapshots[0]?.benchmark ?? "0").lt(1000)).toBe(true);
    await expectLedgerReconciles();
  });

  it("allows only one live experiment per strategy and rejects a stale start quote", async () => {
    expect((await startExperiment()).ok).toBe(true);
    expect(await startExperiment()).toEqual({ ok: false, reason: "already_active" });

    const other = await createTestDb();
    try {
      await other.setNow(START);
      const staleQuote = { bid: "100000.00", ask: "100010.00", at: "2026-01-10T06:59:00.000Z" };
      const benchmark = computeBenchmarkEntry("1000", staleQuote, { feeBps: "10", slippageBps: "5" });
      expect(await other.repo.startExperiment(OWNER, config, staleQuote, benchmark)).toEqual({ ok: false, reason: "stale_quote" });
    } finally {
      await other.close();
    }
  });
});

describe("one cycle", () => {
  beforeEach(async () => {
    await startExperiment();
    await setTime(RUN);
  });

  it("BUY: fills at ask plus slippage, charges the fee and updates balances atomically", async () => {
    ai.next = (model) => decision("BUY", model);
    const result = await runCycle(deps, "cron");
    if (result.outcome !== "finished") throw new Error(result.outcome);

    expect(result.cycle.status).toBe("completed");
    expect(result.cycle.outcome_code).toBe("FILLED");
    expect(result.cycle.ai_action).toBe("BUY");
    expect(result.cycle.executed_action).toBe("BUY");
    expect(result.cycle.fill?.exec_price).toBe("100060.00500000");
    expect(result.cycle.input_tokens).toBe(1200);
    expect(result.cycle.model).toBe("test-model");
    expect(result.cycle.prompt_version).toBe(PROMPT_VERSION);

    const after = await balances();
    const spent = new D(1000).minus(after.cash_usdt);
    expect(spent.lte(100)).toBe(true);
    expect(spent.gt("99.99")).toBe(true);
    expect(after.btc_qty).toBe(result.cycle.fill?.qty_btc);
    expect(await count("fills")).toBe(1);
    expect(await count("equity_snapshots")).toBe(2);
    await expectLedgerReconciles();

    // The model received market data, balances and exposure, and nothing else decided the size.
    expect(ai.lastInput?.market.candle_count).toBe(60);
    expect(ai.lastInput?.portfolio.cash_usdt).toBe("1000.00");
    expect(ai.lastInput?.portfolio.btc_qty).toBe("0.00000000");
    expect(ai.lastInput?.portfolio.exposure_pct).toBe("0.0");
  });

  it("SELL: disposes of at most 100 USDT of held BTC at bid minus slippage", async () => {
    ai.next = (model) => decision("BUY", model);
    await runCycle(deps, "cron");
    const held = (await balances()).btc_qty;

    await setTime("2026-01-10T12:02:00.000Z");
    market.klines = makeKlines(OPEN_MS + INTERVAL_MS, 61, true);
    ai.next = (model) => decision("SELL", model);
    const result = await runCycle(deps, "cron");
    if (result.outcome !== "finished") throw new Error(result.outcome);

    expect(result.cycle.executed_action).toBe("SELL");
    expect(result.cycle.fill?.exec_price).toBe("99950.00000000");
    expect(new D(result.cycle.fill?.gross_usdt ?? "999").lte(100)).toBe(true);
    expect(new D(result.cycle.fill?.qty_btc ?? "999").lte(held)).toBe(true);
    expect(new D((await balances()).btc_qty).gte(0)).toBe(true);
    expect(await count("fills")).toBe(2);
    // recent decisions are passed to the next call
    expect(ai.lastInput?.recent_decisions).toHaveLength(1);
    expect(ai.lastInput?.recent_decisions[0]?.executed).toBe("BUY");
    await expectLedgerReconciles();
  });

  it("HOLD: completes with no fill and still records a valuation", async () => {
    const result = await runCycle(deps, "cron");
    if (result.outcome !== "finished") throw new Error(result.outcome);
    expect(result.cycle.status).toBe("completed");
    expect(result.cycle.outcome_code).toBe("HOLD");
    expect(result.cycle.executed_action).toBe("NONE");
    expect(result.cycle.fill).toBeNull();
    expect(await count("fills")).toBe(0);
    expect(await count("equity_snapshots")).toBe(2);
    expect((await balances()).cash_usdt).toBe("1000.00000000");
  });

  it("SELL without a position is recorded as a decision that could not be executed", async () => {
    ai.next = (model) => decision("SELL", model);
    const result = await runCycle(deps, "cron");
    if (result.outcome !== "finished") throw new Error(result.outcome);
    expect(result.cycle.status).toBe("completed");
    expect(result.cycle.ai_action).toBe("SELL");
    expect(result.cycle.executed_action).toBe("NONE");
    expect(result.cycle.outcome_code).toBe("NO_POSITION");
    expect(await count("fills")).toBe(0);
  });

  it("duplicate and overlapping requests resolve to one cycle and one fill", async () => {
    ai.next = (model) => decision("BUY", model);

    // Overlap: a second invocation arrives while the first one is still inside the model call.
    let overlapping: Awaited<ReturnType<typeof runCycle>> | null = null;
    ai.during = async () => {
      ai.during = null;
      overlapping = await runCycle({ ...deps, ai: createFakeAi("SELL") }, "manual");
    };
    const first = await runCycle(deps, "cron");
    expect(first.outcome).toBe("finished");
    expect(overlapping).toMatchObject({ outcome: "in_progress" });

    // Repeat after completion: same cycle, nothing new.
    const repeat = await runCycle(deps, "manual");
    expect(repeat.outcome).toBe("already_done");
    if (first.outcome !== "finished" || repeat.outcome !== "already_done") throw new Error("unexpected");
    expect(repeat.cycle.id).toBe(first.cycle.id);

    expect(await count("cycles")).toBe(1);
    expect(await count("fills")).toBe(1);
    expect(ai.calls).toBe(1);
    await expectLedgerReconciles();
  });

  it("lease recovery: an expired claim is taken over and the superseded worker is discarded", async () => {
    const stale = await db.repo.claimCycle(OWNER, expId, "cron", LEASE_SECONDS, MAX_ATTEMPTS);
    if (stale.outcome !== "claimed") throw new Error(stale.outcome);

    // Still leased: nobody else may take it.
    await advance(LEASE_SECONDS - 1);
    expect((await db.repo.claimCycle(OWNER, expId, "manual", LEASE_SECONDS, MAX_ATTEMPTS)).outcome).toBe("in_progress");

    // Lease expired (worker crashed): a new invocation recovers the same cycle.
    await advance(2);
    ai.next = (model) => decision("BUY", model);
    const recovered = await runCycle(deps, "manual");
    if (recovered.outcome !== "finished") throw new Error(recovered.outcome);
    expect(recovered.cycle.id).toBe(stale.cycle.id);
    expect(recovered.cycle.attempt).toBe(2);
    expect(recovered.cycle.status).toBe("completed");

    // The old worker wakes up and tries to write with its old token: rejected, nothing changes.
    const before = await balances();
    const quote = await market.fetchQuote();
    const plan = planTrade("BUY", { cashUsdt: before.cash_usdt, btcQty: before.btc_qty }, quote, {
      feeBps: "10", slippageBps: "5", tradeNotionalUsdt: "100", minTradeUsdt: "5",
    });
    if (plan.kind !== "fill") throw new Error("expected fill");
    const late = await db.repo.finalizeCycle(OWNER, stale.cycle.id, stale.lease_token, {
      status: "completed", outcome_code: "FILLED", quote, fill: plan.fill,
      expected_cash_usdt: before.cash_usdt, expected_btc_qty: before.btc_qty,
    });
    expect(late).toEqual({ ok: false, reason: "lease_lost" });
    expect(await db.repo.recordAiResult(stale.cycle.id, stale.lease_token, PROMPT_VERSION, ai.lastInput!, decision("SELL"))).toEqual({ ok: false, reason: "lease_lost" });
    expect(await balances()).toEqual(before);
    expect(await count("fills")).toBe(1);
    expect(await count("cycles")).toBe(1);
  });

  it("a worker that finishes after its own lease expired writes nothing", async () => {
    ai.next = (model) => decision("BUY", model);
    ai.during = async () => {
      await advance(LEASE_SECONDS + 1);
    };
    expect(await runCycle(deps, "cron")).toEqual({ outcome: "lease_lost" });
    expect(await count("fills")).toBe(0);
    expect((await balances()).cash_usdt).toBe("1000.00000000");
  });

  it("stops recovering after the maximum number of attempts", async () => {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      const claim = await db.repo.claimCycle(OWNER, expId, "cron", 30, MAX_ATTEMPTS);
      expect(claim.outcome).toBe("claimed");
      await advance(31);
    }
    const exhausted = await db.repo.claimCycle(OWNER, expId, "cron", 30, MAX_ATTEMPTS);
    if (exhausted.outcome !== "already_done") throw new Error(exhausted.outcome);
    expect(exhausted.cycle.status).toBe("failed");
    expect(exhausted.cycle.outcome_code).toBe("LEASE_EXPIRED");
    expect(await count("fills")).toBe(0);
  });

  it("pause during inference blocks the pending fill but keeps the decision", async () => {
    ai.next = (model) => decision("BUY", model);
    ai.during = async () => {
      expect((await db.repo.setStatus(OWNER, expId, "pause")).ok).toBe(true);
    };
    const result = await runCycle(deps, "cron");
    if (result.outcome !== "finished") throw new Error(result.outcome);

    expect(result.cycle.status).toBe("skipped");
    expect(result.cycle.outcome_code).toBe("PAUSED");
    expect(result.cycle.ai_action).toBe("BUY");
    expect(result.cycle.executed_action).toBe("NONE");
    expect(await count("fills")).toBe(0);
    expect((await balances()).cash_usdt).toBe("1000.00000000");

    // While paused nothing is claimed; after resume the finished interval is not re-traded.
    expect((await runCycle(deps, "manual")).outcome).toBe("paused");
    await db.repo.setStatus(OWNER, expId, "resume");
    expect((await runCycle(deps, "manual")).outcome).toBe("already_done");
    expect(await count("fills")).toBe(0);
  });

  it("AI timeout: failed cycle, no trade; a retry inside the window reuses the same cycle", async () => {
    ai.next = (model) => aiFailure("AI_TIMEOUT", true, model);
    const failed = await runCycle(deps, "cron");
    if (failed.outcome !== "finished") throw new Error(failed.outcome);
    expect(failed.cycle.status).toBe("failed");
    expect(failed.cycle.outcome_code).toBe("AI_TIMEOUT");
    expect(failed.cycle.ai_action).toBeNull();
    expect(failed.cycle.executed_action).toBe("NONE");
    expect(await count("fills")).toBe(0);

    const dashboard = await db.repo.getDashboard(OWNER);
    expect(dashboard.experiments[0]?.eligibility).toMatchObject({ eligible: true, reason: "eligible" });

    await advance(60);
    ai.next = (model) => decision("HOLD", model);
    const retried = await runCycle(deps, "manual");
    if (retried.outcome !== "finished") throw new Error(retried.outcome);
    expect(retried.cycle.id).toBe(failed.cycle.id);
    expect(retried.cycle.attempt).toBe(2);
    expect(retried.cycle.outcome_code).toBe("HOLD");
    expect(retried.cycle.ai_calls).toBe(2);
    expect(await count("cycles")).toBe(1);
  });

  it("refusal and invalid output are failures without a trade and are not retried", async () => {
    ai.next = (model) => aiFailure("AI_REFUSAL", false, model);
    const result = await runCycle(deps, "cron");
    if (result.outcome !== "finished") throw new Error(result.outcome);
    expect(result.cycle.status).toBe("failed");
    expect(result.cycle.outcome_code).toBe("AI_REFUSAL");
    expect((await runCycle(deps, "manual")).outcome).toBe("already_done");
    expect(ai.calls).toBe(1);
    expect(await count("fills")).toBe(0);
  });

  it("incomplete or stale candles fail the cycle before the model is called", async () => {
    // Binance still serves the previous candle as the newest closed one.
    market.klines = makeKlines(OPEN_MS - INTERVAL_MS, 61, false);
    const result = await runCycle(deps, "cron");
    if (result.outcome !== "finished") throw new Error(result.outcome);
    expect(result.cycle.status).toBe("failed");
    expect(result.cycle.outcome_code).toBe("MARKET_STALE_DATA");
    expect(result.cycle.retryable).toBe(true);
    expect(ai.calls).toBe(0);
    expect(await count("fills")).toBe(0);
  });

  it("market-data failures are visible and never replaced by fixtures", async () => {
    market.failKlines = new MarketDataError("MARKET_REGION_RESTRICTED", "Binance refused the request (HTTP 451).", { httpStatus: 451 });
    const result = await runCycle(deps, "cron");
    if (result.outcome !== "finished") throw new Error(result.outcome);
    expect(result.cycle.status).toBe("failed");
    expect(result.cycle.outcome_code).toBe("MARKET_REGION_RESTRICTED");
    expect(result.cycle.error_message).toContain("451");
    expect(ai.calls).toBe(0);
  });

  it("a quote failure after the decision keeps the decision and makes no trade", async () => {
    ai.next = (model) => decision("BUY", model);
    market.failQuote = new MarketDataError("MARKET_TIMEOUT", "Binance did not answer within 8000 ms.", { retryable: true });
    const failed = await runCycle(deps, "cron");
    if (failed.outcome !== "finished") throw new Error(failed.outcome);
    expect(failed.cycle.status).toBe("failed");
    expect(failed.cycle.ai_action).toBe("BUY");
    expect(await count("fills")).toBe(0);

    // Retry: the stored decision is reused (no second model call), then the trade happens once.
    market.failQuote = null;
    const retried = await runCycle(deps, "manual");
    if (retried.outcome !== "finished") throw new Error(retried.outcome);
    expect(retried.cycle.outcome_code).toBe("FILLED");
    expect(ai.calls).toBe(1);
    expect(await count("fills")).toBe(1);
  });
});

describe("freshness", () => {
  it("does not process an interval that closed before the experiment started", async () => {
    await setTime("2026-01-10T08:05:00.000Z");
    await startExperiment();
    expect((await runCycle(deps, "manual")).outcome).toBe("before_start");
    expect(await count("cycles")).toBe(0);
  });

  it("never back-fills a missed interval after the grace period", async () => {
    await startExperiment();
    await setTime("2026-01-10T08:20:01.000Z");
    expect((await runCycle(deps, "cron")).outcome).toBe("window_closed");
    await setTime("2026-01-11T03:59:00.000Z");
    expect((await runCycle(deps, "manual")).outcome).toBe("window_closed");
    expect(await count("cycles")).toBe(0);
    expect(await count("fills")).toBe(0);

    const dashboard = await db.repo.getDashboard(OWNER);
    expect(dashboard.experiments[0]?.eligibility).toMatchObject({ eligible: false, reason: "window_closed" });
  });
});

describe("database guards", () => {
  async function claimWithDecision(action: "BUY" | "SELL") {
    await startExperiment();
    await setTime(RUN);
    const claim = await db.repo.claimCycle(OWNER, expId, "cron", LEASE_SECONDS, MAX_ATTEMPTS);
    if (claim.outcome !== "claimed") throw new Error(claim.outcome);
    const input = { decision_time_utc: RUN } as never;
    await db.repo.recordAiResult(claim.cycle.id, claim.lease_token, PROMPT_VERSION, input, decision(action));
    return claim;
  }

  const base = { status: "completed" as const, outcome_code: "FILLED", expected_cash_usdt: "1000.00000000", expected_btc_qty: "0.00000000" };

  it("rejects overselling", async () => {
    const claim = await claimWithDecision("SELL");
    const quote = await market.fetchQuote();
    const result = await db.repo.finalizeCycle(OWNER, claim.cycle.id, claim.lease_token, {
      ...base, quote,
      fill: { side: "SELL", execPrice: "99950.00000000", qtyBtc: "0.00100000", grossUsdt: "99.95000000", feeUsdt: "0.09995000" },
    });
    if (!result.ok) throw new Error(result.reason);
    expect(result.cycle.status).toBe("failed");
    expect(result.cycle.outcome_code).toBe("INVALID_FILL");
    expect(await count("fills")).toBe(0);
    expect((await balances()).btc_qty).toBe("0.00000000");
  });

  it("rejects a buy above the notional limit, a fill that contradicts the decision and a favourable price", async () => {
    const quote = { bid: "100000.00", ask: "100010.00" };

    let claim = await claimWithDecision("BUY");
    let result = await db.repo.finalizeCycle(OWNER, claim.cycle.id, claim.lease_token, {
      ...base, quote: { ...quote, at: clock.toISOString() },
      fill: { side: "BUY", execPrice: "100060.00500000", qtyBtc: "0.00500000", grossUsdt: "500.30002500", feeUsdt: "0.50030003" },
    });
    expect(result).toMatchObject({ ok: true, cycle: { status: "failed", outcome_code: "INVALID_FILL" } });
    await db.close();

    db = await createTestDb();
    await setTime(START);
    deps = { ...deps, repo: db.repo };
    claim = await claimWithDecision("SELL");
    result = await db.repo.finalizeCycle(OWNER, claim.cycle.id, claim.lease_token, {
      ...base, quote: { ...quote, at: clock.toISOString() },
      fill: { side: "BUY", execPrice: "100060.00500000", qtyBtc: "0.00050000", grossUsdt: "50.03000250", feeUsdt: "0.05003001" },
    });
    expect(result).toMatchObject({ ok: true, cycle: { status: "failed", outcome_code: "INVALID_FILL" } });
    await db.close();

    db = await createTestDb();
    await setTime(START);
    claim = await claimWithDecision("BUY");
    result = await db.repo.finalizeCycle(OWNER, claim.cycle.id, claim.lease_token, {
      ...base, quote: { ...quote, at: clock.toISOString() },
      // cheaper than the ask: not allowed
      fill: { side: "BUY", execPrice: "90000.00000000", qtyBtc: "0.00100000", grossUsdt: "90.00000000", feeUsdt: "0.09000000" },
    });
    expect(result).toMatchObject({ ok: true, cycle: { status: "failed", outcome_code: "INVALID_FILL" } });
    expect(await count("fills")).toBe(0);
  });

  it("rejects stale quotes and balance mismatches", async () => {
    let claim = await claimWithDecision("BUY");
    const fill = { side: "BUY" as const, execPrice: "100060.00500000", qtyBtc: "0.00050000", grossUsdt: "50.03000250", feeUsdt: "0.05003001" };
    const staleAt = new Date(clock.getTime() - 16_000).toISOString();
    let result = await db.repo.finalizeCycle(OWNER, claim.cycle.id, claim.lease_token, {
      ...base, quote: { bid: "100000.00", ask: "100010.00", at: staleAt }, fill,
    });
    expect(result).toMatchObject({ ok: true, cycle: { status: "failed", outcome_code: "STALE_QUOTE", quote_bid: null } });
    expect(await count("fills")).toBe(0);
    expect(await count("equity_snapshots")).toBe(1);
    await db.close();

    db = await createTestDb();
    await setTime(START);
    claim = await claimWithDecision("BUY");
    result = await db.repo.finalizeCycle(OWNER, claim.cycle.id, claim.lease_token, {
      ...base, expected_cash_usdt: "999.00000000", quote: { bid: "100000.00", ask: "100010.00", at: clock.toISOString() }, fill,
    });
    expect(result).toMatchObject({ ok: true, cycle: { status: "failed", outcome_code: "BALANCE_MISMATCH" } });
    expect(await count("fills")).toBe(0);
  });

  it("enforces non-negative balances and one fill per cycle at the schema level", async () => {
    const claim = await claimWithDecision("BUY");
    await expect(db.pg.exec("update experiments set cash_usdt = -1")).rejects.toThrow();
    await expect(db.pg.exec("update experiments set btc_qty = -0.00000001")).rejects.toThrow();

    const insert = `insert into fills (experiment_id, cycle_id, side, quote_bid, quote_ask, quote_at, exec_price, qty_btc, gross_usdt, fee_usdt, fee_bps, slippage_bps, cash_after, btc_after, created_at)
      select experiment_id, id, 'BUY', 1, 1, now(), 1, 1, 1, 0, 10, 5, 0, 1, now() from cycles where id = '${claim.cycle.id}'`;
    await db.pg.exec(insert);
    await expect(db.pg.exec(insert)).rejects.toThrow();
  });
});

describe("unauthorized access at the database", () => {
  beforeEach(async () => {
    await startExperiment();
    await setTime(RUN);
  });

  it("another user id sees nothing and can change nothing", async () => {
    expect((await db.repo.getDashboard(STRANGER)).experiments).toEqual([]);
    expect(await db.repo.listRunning(STRANGER)).toEqual([]);
    expect(await db.repo.setStatus(STRANGER, expId, "pause")).toEqual({ ok: false, reason: "no_experiment" });
    expect((await db.repo.claimCycle(STRANGER, expId, "manual", LEASE_SECONDS, MAX_ATTEMPTS)).outcome).toBe("no_experiment");
    expect((await runCycle({ ...deps, ownerId: STRANGER }, "manual")).outcome).toBe("no_experiment");

    const claim = await db.repo.claimCycle(OWNER, expId, "cron", LEASE_SECONDS, MAX_ATTEMPTS);
    if (claim.outcome !== "claimed") throw new Error(claim.outcome);
    expect(await db.repo.finalizeCycle(STRANGER, claim.cycle.id, claim.lease_token, { status: "completed", outcome_code: "HOLD" }))
      .toEqual({ ok: false, reason: "forbidden" });
    expect((await balances()).status).toBe("running");
  });

  it("anon and authenticated have no table or function privileges, and RLS is on everywhere", async () => {
    const tables = ["experiments", "cycles", "fills", "ledger_entries", "equity_snapshots"];
    for (const role of ["anon", "authenticated"]) {
      for (const table of tables) {
        const [row] = await db.rows<{ allowed: boolean }>(
          `select has_table_privilege($1, $2, 'select') or has_table_privilege($1, $2, 'insert') or has_table_privilege($1, $2, 'update') or has_table_privilege($1, $2, 'delete') as allowed`,
          [role, `public.${table}`],
        );
        expect(row?.allowed, `${role} on ${table}`).toBe(false);
      }
      const functions = await db.rows<{ name: string; allowed: boolean }>(
        `select p.proname as name, has_function_privilege($1, p.oid, 'execute') as allowed
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'`,
        [role],
      );
      expect(functions.length).toBeGreaterThanOrEqual(12);
      expect(functions.filter((fn) => fn.allowed).map((fn) => fn.name)).toEqual([]);
    }
    const rls = await db.rows<{ relname: string; relrowsecurity: boolean }>(
      `select relname, relrowsecurity from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r'`,
    );
    expect(rls).toHaveLength(tables.length);
    expect(rls.every((row) => row.relrowsecurity)).toBe(true);
  });
});

describe("parallel experiments", () => {
  it("runs several strategies side by side without sharing balances, cycles or prompts", async () => {
    const trend = await startStrategy("trend-4h");
    const dip = await startStrategy("dip-4h");
    expect(dip.id).not.toBe(trend.id);
    await setTime(RUN);

    const prompts = new Map<string, string>();
    ai.next = (model) => decision("BUY", model);
    const results = await runAllCycles(deps, "cron");
    expect(results.map((item) => item.strategyKey)).toEqual(["trend-4h", "dip-4h"]);
    expect(results.every((item) => item.result.outcome === "finished")).toBe(true);
    for (const row of await db.rows<{ strategy_key: string; prompt_version: string }>(
      "select e.strategy_key, c.prompt_version from cycles c join experiments e on e.id = c.experiment_id",
    )) prompts.set(row.strategy_key, row.prompt_version);
    expect(prompts.get("trend-4h")).toBe(PROMPT_VERSION);
    expect(prompts.get("dip-4h")).toBe("btc-4h-dip-v1");

    // One cycle and one fill each; each portfolio spent its own 100 USDT.
    expect(await count("cycles")).toBe(2);
    expect(await count("fills")).toBe(2);
    const cash = await db.rows<{ cash_usdt: string }>("select cash_usdt::text from experiments order by started_at");
    expect(cash).toHaveLength(2);
    for (const row of cash) expect(new D(row.cash_usdt).lt(901)).toBe(true);
    await expectLedgerReconciles();

    // A repeat of the scheduler changes nothing.
    const again = await runAllCycles(deps, "cron");
    expect(again.every((item) => item.result.outcome === "already_done")).toBe(true);
    expect(await count("fills")).toBe(2);

    const dashboard = await db.repo.getDashboard(OWNER);
    expect(dashboard.experiments.map((view) => view.experiment.strategy_key)).toEqual(["trend-4h", "dip-4h"]);
    expect(dashboard.experiments.every((view) => view.totals.trade_count === 1)).toBe(true);
  });

  it("refuses a second live experiment of the same strategy but allows another strategy", async () => {
    await startStrategy("trend-4h");
    expect(await startExperiment()).toEqual({ ok: false, reason: "already_active" });
    await startStrategy("dip-4h");
    expect(await count("experiments")).toBe(2);
  });

  it("one experiment failing does not stop the others", async () => {
    const trend = await startStrategy("trend-4h");
    await startStrategy("dip-4h");
    await setTime(RUN);
    await db.pg.exec(`update experiments set prompt_version = 'something-else' where id = '${trend.id}'`);

    const results = await runAllCycles(deps, "cron");
    const byKey = new Map(results.map((item) => [item.strategyKey, item.result]));
    expect(byKey.get("trend-4h")).toMatchObject({ outcome: "finished", cycle: { status: "failed", outcome_code: "PROMPT_VERSION_MISMATCH" } });
    expect(byKey.get("dip-4h")).toMatchObject({ outcome: "finished", cycle: { status: "completed", outcome_code: "HOLD" } });
  });

  it("the 1-hour strategy decides every hour on 1-hour candles; the 4-hour one waits for its own close", async () => {
    const HOUR = 60 * 60 * 1000;
    await startStrategy("trend-4h");
    const hourly = await startStrategy("trend-1h");
    expect(hourly.interval_seconds).toBe(3600);

    // 09:02 UTC: a 1h candle closed at 09:00, but no 4h candle did.
    await setTime("2026-01-10T09:02:00.000Z");
    market.klines1h = makeKlines(Date.parse("2026-01-10T08:00:00.000Z"), 61, true, HOUR);
    let results = await runAllCycles(deps, "cron");
    let byKey = new Map(results.map((item) => [item.strategyKey, item.result]));
    expect(byKey.get("trend-1h")).toMatchObject({ outcome: "finished", cycle: { status: "completed", outcome_code: "HOLD" } });
    expect(byKey.get("trend-4h")).toMatchObject({ outcome: "window_closed" });
    expect(market.requestedIntervals).toEqual(["1h"]);
    expect(ai.lastInstructions).toBe(TREND_1H_PROMPT);
    expect(ai.lastInput?.market.interval).toBe("1h");
    expect(Object.keys(ai.lastInput?.market.change_pct ?? {})).toEqual(["1h", "6h", "24h"]);

    // 12:02 UTC: both have a fresh close.
    await setTime("2026-01-10T12:02:00.000Z");
    market.klines1h = makeKlines(Date.parse("2026-01-10T11:00:00.000Z"), 61, true, HOUR);
    market.klines = makeKlines(OPEN_MS + INTERVAL_MS, 61, true);
    results = await runAllCycles(deps, "cron");
    byKey = new Map(results.map((item) => [item.strategyKey, item.result]));
    expect(byKey.get("trend-1h")).toMatchObject({ outcome: "finished", cycle: { status: "completed" } });
    expect(byKey.get("trend-4h")).toMatchObject({ outcome: "finished", cycle: { status: "completed" } });

    const intervals = await db.rows<{ strategy_key: string; seconds: number }>(
      `select e.strategy_key, extract(epoch from (c.interval_close_at - c.interval_open_at))::int as seconds
       from cycles c join experiments e on e.id = c.experiment_id order by c.claimed_at, e.strategy_key`,
    );
    expect(intervals).toEqual([
      { strategy_key: "trend-1h", seconds: 3600 },
      { strategy_key: "trend-1h", seconds: 3600 },
      { strategy_key: "trend-4h", seconds: 14400 },
    ]);
  });

  it("serving 4-hour candles to the 1-hour strategy is rejected, not traded on", async () => {
    await startStrategy("trend-1h");
    await setTime("2026-01-10T09:02:00.000Z");
    const result = await runCycle(deps, "cron");
    if (result.outcome !== "finished") throw new Error(result.outcome);
    expect(result.cycle.status).toBe("failed");
    expect(result.cycle.outcome_code).toBe("MARKET_INVALID_DATA");
    expect(ai.calls).toBe(0);
  });

  it("ending an experiment is final, keeps its history and frees the strategy", async () => {
    const first = await startStrategy("trend-4h");
    await setTime(RUN);
    ai.next = (model) => decision("BUY", model);
    await runCycle(deps, "cron");

    expect(await db.repo.setStatus(STRANGER, first.id, "end")).toEqual({ ok: false, reason: "no_experiment" });
    expect(await db.repo.setStatus(OWNER, first.id, "end")).toMatchObject({ ok: true, experiment: { status: "ended" } });
    expect(await db.repo.setStatus(OWNER, first.id, "resume")).toEqual({ ok: false, reason: "no_experiment" });
    expect((await runCycle(deps, "manual")).outcome).toBe("no_experiment");
    expect(await db.repo.listRunning(OWNER)).toEqual([]);

    // The ended experiment ran, so its result stays visible (and frozen).
    const dashboard = await db.repo.getDashboard(OWNER);
    expect(dashboard.experiments).toHaveLength(1);
    expect(dashboard.experiments[0]?.experiment.status).toBe("ended");
    expect(dashboard.experiments[0]?.eligibility).toMatchObject({ eligible: false, reason: "ended" });
    expect(dashboard.ended_count).toBe(0);
    expect(await count("fills")).toBe(1);

    const second = await startStrategy("trend-4h");
    expect(second.id).not.toBe(first.id);
    expect(second.cash_usdt).toBe("1000.00000000");
  });

  it("an experiment ended while the model was thinking makes no trade", async () => {
    const exp = await startStrategy("trend-4h");
    await setTime(RUN);
    ai.next = (model) => decision("BUY", model);
    ai.during = async () => {
      await db.repo.setStatus(OWNER, exp.id, "end");
    };
    const result = await runCycle(deps, "cron");
    if (result.outcome !== "finished") throw new Error(result.outcome);
    expect(result.cycle.executed_action).toBe("NONE");
    expect(result.cycle.status).toBe("skipped");
    expect(await count("fills")).toBe(0);
  });
});

describe("strategy prompts", () => {
  it("each strategy sends its own prompt to the model", async () => {
    await startStrategy("dip-4h");
    await setTime(RUN);
    await runCycle(deps, "cron");
    expect(ai.lastInstructions).toBe(DIP_4H_PROMPT);
    expect(ai.lastInstructions).not.toBe(SYSTEM_PROMPT);
  });
});

describe("ETH on 15-minute candles, time-boxed", () => {
  const QUARTER = 15 * 60 * 1000;
  const ETH_START = "2026-01-10T08:05:00.000Z";

  beforeEach(async () => {
    await setTime(ETH_START);
    market.quote = { bid: "3000.00", ask: "3000.10" };
  });

  it("trades ETHUSDT on 15-minute candles and records ETH in the ledger", async () => {
    const exp = await startStrategy("eth-breakout-15m");
    expect(exp).toMatchObject({ symbol: "ETHUSDT", interval_seconds: 900, auto_end_at: "2026-01-10T10:05:00+00:00" });

    await setTime("2026-01-10T08:17:00.000Z");
    market.klines1h = makeKlines(Date.parse("2026-01-10T08:00:00.000Z"), 61, true, QUARTER);
    market.requestedSymbols = [];
    market.requestedIntervals = [];
    ai.next = (model) => decision("BUY", model);
    const result = await runCycle(deps, "cron");
    if (result.outcome !== "finished") throw new Error(result.outcome);

    expect(result.cycle).toMatchObject({ status: "completed", outcome_code: "FILLED", executed_action: "BUY" });
    // ask 3000.10 * 1.0005
    expect(result.cycle.fill?.exec_price).toBe("3001.60005000");
    expect(market.requestedIntervals).toEqual(["15m"]);
    expect(new Set(market.requestedSymbols)).toEqual(new Set(["ETHUSDT"]));
    expect(ai.lastInstructions).toContain("ETHUSDT spot market");
    expect(ai.lastInstructions).toContain("15-minute candle");
    expect(ai.lastInput?.market).toMatchObject({ symbol: "ETHUSDT", interval: "15m" });
    expect(Object.keys(ai.lastInput?.market.change_pct ?? {})).toEqual(["15m", "1h", "6h"]);
    expect(ai.lastInput?.portfolio.eth_qty).toBe("0.00000000");
    expect(ai.lastInput?.portfolio.btc_qty).toBeUndefined();

    const assets = await db.rows<{ portfolio: string; asset: string }>(
      "select distinct portfolio, asset from ledger_entries order by portfolio, asset",
    );
    expect(assets).toEqual([
      { portfolio: "benchmark", asset: "ETH" },
      { portfolio: "benchmark", asset: "USDT" },
      { portfolio: "strategy", asset: "ETH" },
      { portfolio: "strategy", asset: "USDT" },
    ]);
    await expectLedgerReconciles();
  });

  it("the three ETH strategies use three different prompts", async () => {
    const prompts = new Set<string>();
    for (const key of ["eth-trend-15m", "eth-dip-15m", "eth-breakout-15m"]) {
      const strategy = getStrategy(key);
      if (!strategy) throw new Error(key);
      expect(strategy.systemPrompt).not.toMatch(/BTC|4-hour|\b4h\b|\b24h\b|7d/);
      prompts.add(strategy.systemPrompt);
    }
    expect(prompts.size).toBe(3);
  });

  it("ends itself after two hours, keeps its result visible and never trades again", async () => {
    const exp = await startStrategy("eth-trend-15m");
    market.klines1h = makeKlines(Date.parse("2026-01-10T09:45:00.000Z"), 61, true, QUARTER);

    // 10:02 is still inside the two hours.
    await setTime("2026-01-10T10:02:00.000Z");
    const last = await runCycle(deps, "cron");
    expect(last).toMatchObject({ outcome: "finished", cycle: { status: "completed" } });

    // 10:17 is past 10:05: the scheduler touches it once, and it ends.
    await setTime("2026-01-10T10:17:00.000Z");
    expect(await runAllCycles(deps, "cron")).toMatchObject([{ strategyKey: "eth-trend-15m", result: { outcome: "no_experiment" } }]);
    const [row] = await db.rows<{ status: string; ended_at: Date }>("select status, ended_at from experiments where id = $1", [exp.id]);
    expect(row?.status).toBe("ended");
    expect(new Date(row?.ended_at as Date).toISOString()).toBe("2026-01-10T10:05:00.000Z");

    expect(await runAllCycles(deps, "cron")).toEqual([]);
    expect(await count("cycles")).toBe(1);

    const dashboard = await db.repo.getDashboard(OWNER);
    expect(dashboard.experiments).toHaveLength(1);
    expect(dashboard.experiments[0]?.experiment).toMatchObject({ status: "ended", strategy_key: "eth-trend-15m" });
    expect(dashboard.experiments[0]?.cycles).toHaveLength(1);
  });

  it("an ETH and a BTC experiment run in the same scheduler call with their own markets", async () => {
    await setTime(START);
    market.quote = { bid: "100000.00", ask: "100010.00" };
    await startStrategy("trend-4h");
    market.quote = { bid: "3000.00", ask: "3000.10" };
    await startStrategy("eth-dip-15m");

    await setTime(RUN);
    market.klines1h = makeKlines(Date.parse("2026-01-10T07:45:00.000Z"), 61, true, QUARTER);
    market.requestedIntervals = [];
    market.requestedSymbols = [];
    const results = await runAllCycles(deps, "cron");
    expect(results.map((item) => [item.strategyKey, item.result.outcome])).toEqual([
      ["trend-4h", "finished"],
      ["eth-dip-15m", "finished"],
    ]);
    expect(new Set(market.requestedIntervals)).toEqual(new Set(["4h", "15m"]));
    expect(new Set(market.requestedSymbols)).toEqual(new Set(["BTCUSDT", "ETHUSDT"]));
    const symbols = await db.rows<{ symbol: string }>("select distinct symbol from cycles order by symbol");
    expect(symbols).toEqual([{ symbol: "BTCUSDT" }, { symbol: "ETHUSDT" }]);
  });
});

describe("strategies without HOLD", () => {
  it("passes the BUY/SELL-only action list to the model and trades on every decision", async () => {
    const QUARTER = 15 * 60 * 1000;
    await setTime("2026-01-10T08:05:00.000Z");
    market.quote = { bid: "3000.00", ask: "3000.10" };
    const exp = await startStrategy("eth-trend-15m-nh");
    expect(exp.prompt_version).toBe("eth-15m-trend-nohold-v1");

    await setTime("2026-01-10T08:17:00.000Z");
    market.klines1h = makeKlines(Date.parse("2026-01-10T08:00:00.000Z"), 61, true, QUARTER);
    ai.next = (model) => decision("BUY", model);
    const first = await runCycle(deps, "cron");
    expect(first).toMatchObject({ outcome: "finished", cycle: { outcome_code: "FILLED", executed_action: "BUY" } });
    expect(ai.lastAllowed).toEqual(["BUY", "SELL"]);
    expect(ai.lastInstructions).toContain("There is no HOLD");

    await setTime("2026-01-10T08:32:00.000Z");
    market.klines1h = makeKlines(Date.parse("2026-01-10T08:15:00.000Z"), 61, true, QUARTER);
    ai.next = (model) => decision("SELL", model);
    const second = await runCycle(deps, "cron");
    expect(second).toMatchObject({ outcome: "finished", cycle: { outcome_code: "FILLED", executed_action: "SELL" } });
    expect(await count("fills")).toBe(2);
    await expectLedgerReconciles();
  });

  it("the HOLD-based strategies still send all three actions", async () => {
    await startStrategy("trend-4h");
    await setTime(RUN);
    await runCycle(deps, "cron");
    expect(ai.lastAllowed).toEqual(["BUY", "SELL", "HOLD"]);
  });
});
