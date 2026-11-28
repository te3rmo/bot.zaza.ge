import Decimal from "decimal.js";

/**
 * Paper-trading arithmetic. Everything here is exact decimal math; amounts are
 * exchanged as strings with 8 decimal places (matching Postgres NUMERIC(28,8)).
 *
 * Simulation assumptions (they are assumptions, not exchange facts):
 *   - BUY executes at ask * (1 + slippage), SELL at bid * (1 - slippage).
 *   - The fee is charged in USDT on the gross traded value, on each side.
 *   - Rounding is always against the portfolio.
 */

// Default rounding is half-up, the same as Postgres round() on NUMERIC.
export const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
export type Dec = Decimal;

export const SCALE = 8;
const STEP = new D(1).div(new D(10).pow(SCALE));
const BPS = new D(10_000);
/** A quote whose spread exceeds this fraction is treated as malformed. */
export const MAX_SPREAD_FRACTION = new D("0.01");

export type Action = "BUY" | "SELL" | "HOLD";
export type Side = "BUY" | "SELL";

export interface Quote {
  bid: string;
  ask: string;
  /** ISO timestamp taken just before the quote request was sent. */
  at: string;
}

export interface SimParams {
  feeBps: string;
  slippageBps: string;
  tradeNotionalUsdt: string;
  minTradeUsdt: string;
}

export interface ProposedFill {
  side: Side;
  execPrice: string;
  qtyBtc: string;
  grossUsdt: string;
  feeUsdt: string;
}

export type NoTradeReason = "HOLD" | "INSUFFICIENT_CASH" | "NO_POSITION";

export type TradePlan =
  | { kind: "fill"; fill: ProposedFill; cashAfter: string; btcAfter: string }
  | { kind: "none"; reason: NoTradeReason };

export class QuoteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QuoteError";
  }
}

export function fmt(value: Dec): string {
  return value.toFixed(SCALE);
}

function down(value: Dec): Dec {
  return value.toDecimalPlaces(SCALE, Decimal.ROUND_DOWN);
}

function up(value: Dec): Dec {
  return value.toDecimalPlaces(SCALE, Decimal.ROUND_UP);
}

function parsePositive(label: string, raw: string): Dec {
  let value: Dec;
  try {
    value = new D(raw);
  } catch {
    throw new QuoteError(`${label} is not a number`);
  }
  if (!value.isFinite() || value.lte(0)) {
    throw new QuoteError(`${label} must be a positive number`);
  }
  return value;
}

export function validateQuote(quote: Pick<Quote, "bid" | "ask">): { bid: Dec; ask: Dec } {
  const bid = parsePositive("bid", quote.bid);
  const ask = parsePositive("ask", quote.ask);
  if (ask.lt(bid)) throw new QuoteError("ask is below bid");
  if (ask.minus(bid).div(bid).gt(MAX_SPREAD_FRACTION)) {
    throw new QuoteError("bid/ask spread is implausibly wide");
  }
  return { bid, ask };
}

export function buyExecPrice(ask: Dec, slippageBps: Dec): Dec {
  return up(ask.mul(BPS.plus(slippageBps)).div(BPS));
}

export function sellExecPrice(bid: Dec, slippageBps: Dec): Dec {
  return down(bid.mul(BPS.minus(slippageBps)).div(BPS));
}

/**
 * Largest BTC quantity whose gross value plus fee fits inside `budget` USDT.
 * Returns null when not even the smallest quantity step fits.
 */
function sizeBuy(budget: Dec, price: Dec, feeRate: Dec): { qty: Dec; gross: Dec; fee: Dec } | null {
  let qty = down(budget.div(price.mul(feeRate.plus(1))));
  for (let i = 0; i < 4 && qty.gt(0); i += 1) {
    const gross = up(qty.mul(price));
    const fee = up(gross.mul(feeRate));
    if (gross.plus(fee).lte(budget)) return { qty, gross, fee };
    qty = qty.minus(STEP);
  }
  return null;
}

/**
 * Translates the model's action into an exact simulated fill, or into the reason
 * why nothing is traded. The model never chooses sizes; this function does.
 */
export function planTrade(
  action: Action,
  balances: { cashUsdt: string; btcQty: string },
  quote: Pick<Quote, "bid" | "ask">,
  params: SimParams,
): TradePlan {
  if (action === "HOLD") return { kind: "none", reason: "HOLD" };

  const { bid, ask } = validateQuote(quote);
  const cash = new D(balances.cashUsdt);
  const btc = new D(balances.btcQty);
  const notional = new D(params.tradeNotionalUsdt);
  const minTrade = new D(params.minTradeUsdt);
  const feeRate = new D(params.feeBps).div(BPS);
  const slippage = new D(params.slippageBps);

  if (action === "BUY") {
    // Spend up to the notional INCLUDING the fee, capped by available cash.
    const budget = D.min(notional, cash);
    if (budget.lt(minTrade) || budget.lte(0)) return { kind: "none", reason: "INSUFFICIENT_CASH" };
    const price = buyExecPrice(ask, slippage);
    const sized = sizeBuy(budget, price, feeRate);
    if (!sized) return { kind: "none", reason: "INSUFFICIENT_CASH" };
    return {
      kind: "fill",
      fill: {
        side: "BUY",
        execPrice: fmt(price),
        qtyBtc: fmt(sized.qty),
        grossUsdt: fmt(sized.gross),
        feeUsdt: fmt(sized.fee),
      },
      cashAfter: fmt(cash.minus(sized.gross).minus(sized.fee)),
      btcAfter: fmt(btc.plus(sized.qty)),
    };
  }

  // SELL: dispose of at most `notional` USDT worth of held BTC at the execution price.
  if (btc.lte(0)) return { kind: "none", reason: "NO_POSITION" };
  const price = sellExecPrice(bid, slippage);
  if (price.lte(0)) throw new QuoteError("sell price is not positive");
  const qty = D.min(btc, down(notional.div(price)));
  const gross = down(qty.mul(price));
  const fee = up(gross.mul(feeRate));
  const sellsEverything = qty.eq(btc);
  // A remainder smaller than the minimum may still be sold in full, so dust never gets stuck.
  if (qty.lte(0) || gross.lte(0) || fee.gt(gross) || (gross.lt(minTrade) && !sellsEverything)) {
    return { kind: "none", reason: "NO_POSITION" };
  }
  return {
    kind: "fill",
    fill: {
      side: "SELL",
      execPrice: fmt(price),
      qtyBtc: fmt(qty),
      grossUsdt: fmt(gross),
      feeUsdt: fmt(fee),
    },
    cashAfter: fmt(cash.plus(gross).minus(fee)),
    btcAfter: fmt(btc.minus(qty)),
  };
}

export interface BenchmarkEntry {
  execPrice: string;
  qtyBtc: string;
  grossUsdt: string;
  feeUsdt: string;
  cashAfter: string;
}

/**
 * Buy-and-hold benchmark: invests the whole initial cash in BTC once, with the same
 * ask + slippage + fee assumptions as a strategy BUY. Only rounding dust stays in cash.
 */
export function computeBenchmarkEntry(
  initialCashUsdt: string,
  quote: Pick<Quote, "bid" | "ask">,
  params: Pick<SimParams, "feeBps" | "slippageBps">,
): BenchmarkEntry {
  const { ask } = validateQuote(quote);
  const initial = new D(initialCashUsdt);
  const price = buyExecPrice(ask, new D(params.slippageBps));
  const sized = sizeBuy(initial, price, new D(params.feeBps).div(BPS));
  if (!sized) throw new QuoteError("initial cash is too small for a benchmark entry");
  return {
    execPrice: fmt(price),
    qtyBtc: fmt(sized.qty),
    grossUsdt: fmt(sized.gross),
    feeUsdt: fmt(sized.fee),
    cashAfter: fmt(initial.minus(sized.gross).minus(sized.fee)),
  };
}

/** Mark-to-market equity: cash + BTC valued at the bid, without liquidation costs. */
export function equityAtBid(cashUsdt: string, btcQty: string, bid: string): Dec {
  return new D(cashUsdt).plus(new D(btcQty).mul(new D(bid))).toDecimalPlaces(SCALE);
}

/** Maximum peak-to-trough decline of a sampled equity series, as a fraction (0.1 = 10%). */
export function maxDrawdown(equities: readonly string[]): Dec {
  let peak: Dec | null = null;
  let worst = new D(0);
  for (const raw of equities) {
    const value = new D(raw);
    if (peak === null || value.gt(peak)) peak = value;
    if (peak.gt(0)) {
      const drawdown = peak.minus(value).div(peak);
      if (drawdown.gt(worst)) worst = drawdown;
    }
  }
  return worst;
}

export function fractionReturn(equity: Dec, initial: Dec): Dec {
  return equity.minus(initial).div(initial);
}
