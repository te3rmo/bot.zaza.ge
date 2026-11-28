import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROMPT_VERSION } from "@/lib/ai/prompt";
import { runCycle, LEASE_SECONDS, MAX_ATTEMPTS, type CycleDeps } from "@/lib/cycle/run-cycle";
import type { ExperimentConfig } from "@/lib/db/repo";
import { MarketDataError } from "@/lib/market/errors";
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

async function setTime(iso: string) {
  clock = new Date(iso);
  await db.setNow(iso);
}

async function advance(seconds: number) {
  await setTime(new Date(clock.getTime() + seconds * 1000).toISOString());
}

async function startExperiment(owner = OWNER) {
  const quote = await market.fetchQuote();
  const benchmark = computeBenchmarkEntry(config.initial_cash_usdt, quote, { feeBps: config.fee_bps, slippageBps: config.slippage_bps });
  return db.repo.startExperiment(owner, config, quote, benchmark);
}

async function balances() {
  const [row] = await db.rows<{ cash_usdt: string; btc_qty: string; status: string }>(
    "select cash_usdt::text, btc_qty::text, status from experiments",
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
           (e.btc_qty - coalesce(sum(l.amount) filter (where l.asset = 'BTC'), 0))::text as btc_diff
    from experiments e
    left join ledger_entries l on l.experiment_id = e.id and l.portfolio = 'strategy'
    group by e.id`);
  expect(new D(row?.cash_diff ?? "1").isZero()).toBe(true);
  expect(new D(row?.btc_diff ?? "1").isZero()).toBe(true);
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
    expect(dashboard.experiment).toBeNull();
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
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.strategy).toBe("1000.00000000");
    // same bid, same timestamp; the benchmark already carries its entry costs
    expect(new D(snapshots[0]?.benchmark ?? "0").lt(1000)).toBe(true);
    await expectLedgerReconciles();
  });

  it("allows only one live experiment and rejects a stale start quote", async () => {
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
    const stale = await db.repo.claimCycle(OWNER, "cron", LEASE_SECONDS, MAX_ATTEMPTS);
    if (stale.outcome !== "claimed") throw new Error(stale.outcome);

    // Still leased: nobody else may take it.
    await advance(LEASE_SECONDS - 1);
    expect((await db.repo.claimCycle(OWNER, "manual", LEASE_SECONDS, MAX_ATTEMPTS)).outcome).toBe("in_progress");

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
      const claim = await db.repo.claimCycle(OWNER, "cron", 30, MAX_ATTEMPTS);
      expect(claim.outcome).toBe("claimed");
      await advance(31);
    }
    const exhausted = await db.repo.claimCycle(OWNER, "cron", 30, MAX_ATTEMPTS);
    if (exhausted.outcome !== "already_done") throw new Error(exhausted.outcome);
    expect(exhausted.cycle.status).toBe("failed");
    expect(exhausted.cycle.outcome_code).toBe("LEASE_EXPIRED");
    expect(await count("fills")).toBe(0);
  });

  it("pause during inference blocks the pending fill but keeps the decision", async () => {
    ai.next = (model) => decision("BUY", model);
    ai.during = async () => {
      expect((await db.repo.setStatus(OWNER, "pause")).ok).toBe(true);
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
    await db.repo.setStatus(OWNER, "resume");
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
    if (dashboard.experiment === null) throw new Error("no experiment");
    expect(dashboard.eligibility).toMatchObject({ eligible: true, reason: "eligible" });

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
    if (dashboard.experiment === null) throw new Error("no experiment");
    expect(dashboard.eligibility).toMatchObject({ eligible: false, reason: "window_closed" });
  });
});

describe("database guards", () => {
  async function claimWithDecision(action: "BUY" | "SELL") {
    await startExperiment();
    await setTime(RUN);
    const claim = await db.repo.claimCycle(OWNER, "cron", LEASE_SECONDS, MAX_ATTEMPTS);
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
    expect((await db.repo.getDashboard(STRANGER)).experiment).toBeNull();
    expect(await db.repo.setStatus(STRANGER, "pause")).toEqual({ ok: false, reason: "no_experiment" });
    expect((await db.repo.claimCycle(STRANGER, "manual", LEASE_SECONDS, MAX_ATTEMPTS)).outcome).toBe("no_experiment");
    expect((await runCycle({ ...deps, ownerId: STRANGER }, "manual")).outcome).toBe("no_experiment");

    const claim = await db.repo.claimCycle(OWNER, "cron", LEASE_SECONDS, MAX_ATTEMPTS);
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
      expect(functions.length).toBeGreaterThanOrEqual(10);
      expect(functions.filter((fn) => fn.allowed).map((fn) => fn.name)).toEqual([]);
    }
    const rls = await db.rows<{ relname: string; relrowsecurity: boolean }>(
      `select relname, relrowsecurity from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r'`,
    );
    expect(rls).toHaveLength(tables.length);
    expect(rls.every((row) => row.relrowsecurity)).toBe(true);
  });
});
