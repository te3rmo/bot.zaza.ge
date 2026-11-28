import { describe, expect, it } from "vitest";
import {
  D,
  QuoteError,
  computeBenchmarkEntry,
  equityAtBid,
  maxDrawdown,
  planTrade,
  validateQuote,
  type SimParams,
} from "@/lib/trading/math";

const params: SimParams = { feeBps: "10", slippageBps: "5", tradeNotionalUsdt: "100", minTradeUsdt: "5" };
const quote = { bid: "100000.00", ask: "100010.00" };

describe("planTrade BUY", () => {
  it("spends at most 100 USDT including the fee, at ask plus slippage", () => {
    const plan = planTrade("BUY", { cashUsdt: "1000.00000000", btcQty: "0.00000000" }, quote, params);
    if (plan.kind !== "fill") throw new Error("expected a fill");
    const { fill } = plan;

    // ask 100010 * 1.0005 = 100060.005
    expect(fill.execPrice).toBe("100060.00500000");
    const spent = new D(fill.grossUsdt).plus(fill.feeUsdt);
    expect(spent.lte(100)).toBe(true);
    expect(spent.gt("99.99")).toBe(true);
    // fee is 10 bps of the gross, rounded up to 8 decimals
    expect(new D(fill.feeUsdt).minus(new D(fill.grossUsdt).mul("0.001")).abs().lte("0.00000001")).toBe(true);
    // gross matches qty * price within one rounding step
    expect(new D(fill.grossUsdt).minus(new D(fill.qtyBtc).mul(fill.execPrice)).abs().lte("0.00000001")).toBe(true);
    expect(plan.cashAfter).toBe(new D(1000).minus(spent).toFixed(8));
    expect(plan.btcAfter).toBe(fill.qtyBtc);
  });

  it("is capped by available cash and never overspends it", () => {
    const plan = planTrade("BUY", { cashUsdt: "37.12345678", btcQty: "0.5" }, quote, params);
    if (plan.kind !== "fill") throw new Error("expected a fill");
    const spent = new D(plan.fill.grossUsdt).plus(plan.fill.feeUsdt);
    expect(spent.lte("37.12345678")).toBe(true);
    expect(new D(plan.cashAfter).gte(0)).toBe(true);
  });

  it("does not trade when cash is below the minimum", () => {
    expect(planTrade("BUY", { cashUsdt: "4.99", btcQty: "0" }, quote, params)).toEqual({ kind: "none", reason: "INSUFFICIENT_CASH" });
    expect(planTrade("BUY", { cashUsdt: "0", btcQty: "0" }, quote, params)).toEqual({ kind: "none", reason: "INSUFFICIENT_CASH" });
  });
});

describe("planTrade SELL", () => {
  it("sells at most 100 USDT of BTC at bid minus slippage and deducts the fee", () => {
    const plan = planTrade("SELL", { cashUsdt: "0", btcQty: "0.01000000" }, quote, params);
    if (plan.kind !== "fill") throw new Error("expected a fill");
    const { fill } = plan;

    // bid 100000 * 0.9995 = 99950
    expect(fill.execPrice).toBe("99950.00000000");
    expect(new D(fill.grossUsdt).lte(100)).toBe(true);
    expect(new D(fill.grossUsdt).gt("99.9")).toBe(true);
    expect(new D(fill.qtyBtc).lt("0.01")).toBe(true);
    expect(plan.cashAfter).toBe(new D(fill.grossUsdt).minus(fill.feeUsdt).toFixed(8));
    expect(plan.btcAfter).toBe(new D("0.01").minus(fill.qtyBtc).toFixed(8));
  });

  it("never sells more BTC than is held", () => {
    const plan = planTrade("SELL", { cashUsdt: "10", btcQty: "0.00030000" }, quote, params);
    if (plan.kind !== "fill") throw new Error("expected a fill");
    expect(plan.fill.qtyBtc).toBe("0.00030000");
    expect(plan.btcAfter).toBe("0.00000000");
  });

  it("sells a dust remainder in full instead of leaving it stuck", () => {
    const plan = planTrade("SELL", { cashUsdt: "0", btcQty: "0.00001000" }, quote, params);
    expect(plan.kind).toBe("fill");
  });

  it("does not trade without a position", () => {
    expect(planTrade("SELL", { cashUsdt: "1000", btcQty: "0" }, quote, params)).toEqual({ kind: "none", reason: "NO_POSITION" });
  });
});

describe("planTrade HOLD", () => {
  it("never produces a fill, even with an unusable quote", () => {
    expect(planTrade("HOLD", { cashUsdt: "1000", btcQty: "1" }, { bid: "x", ask: "y" }, params)).toEqual({ kind: "none", reason: "HOLD" });
  });
});

describe("fees and slippage", () => {
  it("zero fee and zero slippage trade exactly at the quote", () => {
    const free: SimParams = { ...params, feeBps: "0", slippageBps: "0" };
    const buy = planTrade("BUY", { cashUsdt: "1000", btcQty: "0" }, quote, free);
    if (buy.kind !== "fill") throw new Error("expected a fill");
    expect(buy.fill.execPrice).toBe("100010.00000000");
    expect(buy.fill.feeUsdt).toBe("0.00000000");
  });

  it("a round trip at an unchanged quote loses the spread, slippage and both fees", () => {
    const buy = planTrade("BUY", { cashUsdt: "100", btcQty: "0" }, quote, params);
    if (buy.kind !== "fill") throw new Error("expected a fill");
    const sell = planTrade("SELL", { cashUsdt: buy.cashAfter, btcQty: buy.btcAfter }, quote, params);
    if (sell.kind !== "fill") throw new Error("expected a fill");
    const lost = new D(100).minus(sell.cashAfter);
    // spread 1 bp + 2 x 5 bps slippage + 2 x 10 bps fee = about 0.31 USDT on 100
    expect(lost.gt("0.30")).toBe(true);
    expect(lost.lt("0.32")).toBe(true);
  });
});

describe("validateQuote", () => {
  it("rejects malformed, crossed and implausibly wide quotes", () => {
    expect(() => validateQuote({ bid: "abc", ask: "1" })).toThrow(QuoteError);
    expect(() => validateQuote({ bid: "0", ask: "1" })).toThrow(QuoteError);
    expect(() => validateQuote({ bid: "100", ask: "99" })).toThrow(QuoteError);
    expect(() => validateQuote({ bid: "100", ask: "102" })).toThrow(QuoteError);
    expect(() => validateQuote({ bid: "NaN", ask: "100" })).toThrow(QuoteError);
  });
});

describe("benchmark initialization", () => {
  it("invests the whole 1000 USDT once with the same entry cost assumptions", () => {
    const entry = computeBenchmarkEntry("1000", quote, params);
    expect(entry.execPrice).toBe("100060.00500000");
    const spent = new D(entry.grossUsdt).plus(entry.feeUsdt);
    expect(spent.lte(1000)).toBe(true);
    // only rounding dust is left in cash
    expect(new D(entry.cashAfter).lt("0.01")).toBe(true);
    expect(new D(entry.cashAfter).gte(0)).toBe(true);
    // marked at the bid right after entry, the benchmark is already below 1000 (costs are real)
    const equity = equityAtBid(entry.cashAfter, entry.qtyBtc, quote.bid);
    expect(equity.lt(1000)).toBe(true);
    expect(equity.gt(998)).toBe(true);
  });
});

describe("maxDrawdown", () => {
  it("measures the largest peak-to-trough decline", () => {
    expect(maxDrawdown(["1000", "1100", "990", "1050", "880", "1200"]).toFixed(4)).toBe("0.2000");
    expect(maxDrawdown(["1000", "1010", "1020"]).toFixed(4)).toBe("0.0000");
    expect(maxDrawdown([]).toFixed(4)).toBe("0.0000");
  });
});
