import { mkdirSync, writeFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CandleChart } from "@/components/CandleChart";
import { buildCandleRows } from "@/lib/chart";
import type { Cycle } from "@/lib/db/repo";
import { parseCandles } from "@/lib/market/candles";
import { MarketDataError } from "@/lib/market/errors";
import { makeKlines } from "./fixtures/market";

const QUARTER = 15 * 60 * 1000;
const LAST_OPEN = Date.parse("2026-01-10T09:45:00.000Z");

function cycle(openIso: string, overrides: Partial<Cycle>): Cycle {
  const open = Date.parse(openIso);
  return {
    id: "44444444-4444-4444-8444-444444444444",
    interval_open_at: new Date(open).toISOString(),
    interval_close_at: new Date(open + QUARTER).toISOString(),
    status: "completed",
    trigger: "cron",
    attempt: 1,
    lease_expires_at: null,
    claimed_at: new Date(open + QUARTER + 120_000).toISOString(),
    finished_at: new Date(open + QUARTER + 125_000).toISOString(),
    model: "test-model",
    prompt_version: "eth-15m-trend-v1",
    ai_action: "HOLD",
    ai_rationale: "სატესტო.",
    ai_calls: 1,
    input_tokens: 1300,
    cached_input_tokens: 0,
    output_tokens: 60,
    reasoning_tokens: 0,
    total_tokens: 1360,
    usage_reported: true,
    executed_action: "NONE",
    outcome_code: "HOLD",
    error_message: null,
    retryable: false,
    quote_bid: null,
    quote_ask: null,
    quote_at: null,
    fill: null,
    ...overrides,
  };
}

const fill = (side: "BUY" | "SELL") => ({
  side,
  exec_price: "100000.00000000",
  qty_btc: "0.00100000",
  gross_usdt: "100.00000000",
  fee_usdt: "0.10000000",
  cash_after: "900.00000000",
  btc_after: "0.00100000",
});

describe("buildCandleRows", () => {
  const candles = parseCandles(makeKlines(LAST_OPEN, 20, true, QUARTER), QUARTER);
  const cycles = [
    cycle("2026-01-10T09:00:00.000Z", { ai_action: "BUY", executed_action: "BUY", outcome_code: "FILLED", fill: fill("BUY") }),
    cycle("2026-01-10T09:15:00.000Z", {}),
    cycle("2026-01-10T09:30:00.000Z", { ai_action: "SELL", executed_action: "SELL", outcome_code: "FILLED", fill: fill("SELL") }),
    cycle("2026-01-10T09:45:00.000Z", { status: "failed", ai_action: null, outcome_code: "AI_TIMEOUT" }),
  ];
  const snapshots = [
    // start of the experiment, during the 08:45-09:00 candle
    { taken_at: "2026-01-10T08:50:00.000Z", strategy_equity_usdt: "1000.00000000" },
    { taken_at: "2026-01-10T09:17:05.000Z", strategy_equity_usdt: "999.85000000" },
    { taken_at: "2026-01-10T09:32:05.000Z", strategy_equity_usdt: "1000.40000000" },
    { taken_at: "2026-01-10T09:47:05.000Z", strategy_equity_usdt: "1000.10000000" },
  ];
  const rows = buildCandleRows(candles, cycles, snapshots, QUARTER);
  const at = (iso: string) => rows.find((row) => row.candle.openTime === Date.parse(iso));

  it("puts each decision on the candle whose close it processed", () => {
    expect(rows).toHaveLength(21);
    expect(at("2026-01-10T09:00:00.000Z")?.cycle?.fill?.side).toBe("BUY");
    expect(at("2026-01-10T09:15:00.000Z")?.cycle?.outcome_code).toBe("HOLD");
    expect(at("2026-01-10T09:30:00.000Z")?.cycle?.fill?.side).toBe("SELL");
    expect(at("2026-01-10T09:45:00.000Z")?.cycle?.status).toBe("failed");
    expect(at("2026-01-10T08:30:00.000Z")?.cycle).toBeNull();
  });

  it("reports the equity change per candle as the difference between consecutive valuations", () => {
    // Valuation at 09:17 follows the 09:00-09:15 candle; the previous one is the start.
    expect(at("2026-01-10T09:00:00.000Z")).toMatchObject({ equityAfter: "999.85000000", equityDelta: "-0.15000000" });
    expect(at("2026-01-10T09:15:00.000Z")).toMatchObject({ equityAfter: "1000.40000000", equityDelta: "0.55000000" });
    expect(at("2026-01-10T09:30:00.000Z")).toMatchObject({ equityAfter: "1000.10000000", equityDelta: "-0.30000000" });
    // The start valuation has nothing before it; a candle without a valuation has no number.
    expect(at("2026-01-10T08:30:00.000Z")).toMatchObject({ equityAfter: "1000.00000000", equityDelta: null });
    expect(at("2026-01-10T09:45:00.000Z")).toMatchObject({ equityAfter: null, equityDelta: null });
    // The per-candle changes add up to the total change.
    const total = rows.reduce((sum, row) => sum + Number(row.equityDelta ?? 0), 0);
    expect(total).toBeCloseTo(0.1, 8);
  });

  it("renders the chart with one mark per decision and the per-candle table", () => {
    const html = renderToStaticMarkup(<CandleChart rows={rows} base="ETH" startedAt="2026-01-10T08:50:00.000Z" />);
    expect(html.match(/▲/g)?.length).toBe(2); // legend + one buy
    expect(html.match(/▼/g)?.length).toBe(2); // legend + one sell
    expect(html.match(/✕/g)?.length).toBe(2); // legend + one failure
    expect(html).toContain("დაწყება");
    expect(html).toContain("-0.15");
    expect(html).toContain("+0.55");
    expect(html).not.toMatch(/NaN|Infinity|undefined/);

    // Written for a visual check; not part of the app.
    if (process.env.CHART_PREVIEW_DIR) {
      mkdirSync(process.env.CHART_PREVIEW_DIR, { recursive: true });
      const css = "body{background:#0e1116;color:#e6e9ee;font-family:system-ui;margin:24px;max-width:1000px}:root{--border:#2a313c;--muted:#9aa4b2;--accent:#4f8cff;--up:#3fb984;--down:#f0616d;--warn:#e3b341}.chart{width:100%;height:auto}.legend{display:flex;gap:16px;font-size:13px;margin-bottom:8px}.legend i{display:inline-block;width:14px;height:3px;margin-right:6px;vertical-align:middle}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:8px 10px;border-bottom:1px solid #2a313c}.right{text-align:right}.muted{color:#9aa4b2}.small{font-size:13px}.up{color:#3fb984}.down{color:#f0616d}";
      writeFileSync(`${process.env.CHART_PREVIEW_DIR}/chart.html`, `<!doctype html><meta charset="utf-8"><style>${css}</style>${html}`);
    }
  });
});

describe("parseCandles", () => {
  it("keeps the still-open candle and rejects gaps", () => {
    const raw = makeKlines(LAST_OPEN, 5, true, QUARTER);
    expect(parseCandles(raw, QUARTER)).toHaveLength(6);
    raw.splice(2, 1);
    expect(() => parseCandles(raw, QUARTER)).toThrow(MarketDataError);
    expect(() => parseCandles([], QUARTER)).toThrow(MarketDataError);
  });
});
