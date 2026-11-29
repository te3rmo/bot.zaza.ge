import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { PROMPT_VERSION } from "@/lib/ai/prompt";
import { runCycle } from "@/lib/cycle/run-cycle";
import { createRepo } from "@/lib/db/repo";
import type { Rpc } from "@/lib/db/rpc";
import { INTERVAL_MS } from "@/lib/time";
import { computeBenchmarkEntry } from "@/lib/trading/math";
import { createFakeAi } from "./fixtures/ai";
import { createFakeMarket, makeKlines } from "./fixtures/market";

const OWNER = "11111111-1111-4111-8111-111111111111";

function migration(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../supabase/migrations/${name}`, import.meta.url)), "utf8");
}

function isJson(value: unknown): boolean {
  return typeof value === "object" && value !== null;
}

/**
 * The production database already holds a running experiment with cycles when the
 * parallel-experiments migration is applied. This reproduces that upgrade.
 */
describe("upgrading a live database", () => {
  it("keeps the running experiment, its history and its balances, and it keeps trading", async () => {
    const pg = new PGlite();
    try {
      await pg.exec("create role anon nologin; create role authenticated nologin; create role service_role nologin;");
      await pg.exec(migration("20261128000001_core.sql"));

      // State created by the OLD functions: one running experiment and one completed cycle.
      const entry = computeBenchmarkEntry("1000", { bid: "100000.00", ask: "100010.00" }, { feeBps: "10", slippageBps: "5" });
      await pg.exec("set bot.test_now = '2026-01-10T07:00:00.000Z'");
      const started = await pg.query<{ result: { ok: boolean; experiment: { id: string } } }>(
        "select public.start_experiment($1, $2::text::jsonb, $3::text::jsonb, $4::text::jsonb) as result",
        [
          OWNER,
          JSON.stringify({
            initial_cash_usdt: "1000",
            trade_notional_usdt: "100",
            min_trade_usdt: "5",
            fee_bps: "10",
            slippage_bps: "5",
            grace_seconds: 1200,
            max_quote_age_seconds: 15,
            model: "test-model",
            prompt_version: PROMPT_VERSION,
          }),
          JSON.stringify({ bid: "100000.00", ask: "100010.00", at: "2026-01-10T07:00:00.000Z" }),
          JSON.stringify({ exec_price: entry.execPrice, qty_btc: entry.qtyBtc, gross_usdt: entry.grossUsdt, fee_usdt: entry.feeUsdt }),
        ],
      );
      expect(started.rows[0]?.result.ok).toBe(true);
      const experimentId = started.rows[0]?.result.experiment.id as string;

      await pg.exec("set bot.test_now = '2026-01-10T08:02:00.000Z'");
      const claimed = await pg.query<{ result: { outcome: string; lease_token: string; cycle: { id: string } } }>(
        "select public.claim_cycle($1, 'cron', 90, 3) as result",
        [OWNER],
      );
      const claim = claimed.rows[0]?.result;
      expect(claim?.outcome).toBe("claimed");
      await pg.query("select public.finalize_cycle($1, $2, $3, $4::text::jsonb)", [
        OWNER,
        claim?.cycle.id,
        claim?.lease_token,
        JSON.stringify({ status: "completed", outcome_code: "HOLD" }),
      ]);

      // The upgrade.
      await pg.exec(migration("20261129000001_parallel_experiments.sql"));
      await pg.exec(migration("20261129000002_markets_and_durations.sql"));

      const rows = (
        await pg.query<{ id: string; status: string; strategy_key: string; interval_seconds: number; cash: string; cycles: number }>(
          `select e.id, e.status, e.strategy_key, e.interval_seconds, e.cash_usdt::text as cash,
                  (select count(*)::int from cycles c where c.experiment_id = e.id) as cycles
           from experiments e`,
        )
      ).rows;
      expect(rows).toEqual([
        { id: experimentId, status: "running", strategy_key: "trend-4h", interval_seconds: 14400, cash: "1000.00000000", cycles: 1 },
      ]);

      // The new code keeps running the same experiment at its next 4-hour close.
      const rpc: Rpc = {
        async call(fn, args) {
          const keys = Object.keys(args);
          const placeholders = keys.map((key, index) => `${key} => $${index + 1}${isJson(args[key]) ? "::text::jsonb" : ""}`);
          const params = keys.map((key) => (isJson(args[key]) ? JSON.stringify(args[key]) : args[key]));
          const result = await pg.query<{ result: unknown }>(`select public.${fn}(${placeholders.join(", ")}) as result`, params);
          return result.rows[0]?.result;
        },
      };
      const repo = createRepo(rpc);
      const now = new Date("2026-01-10T12:02:00.000Z");
      await pg.exec(`set bot.test_now = '${now.toISOString()}'`);
      const market = createFakeMarket(() => now, makeKlines(Date.parse("2026-01-10T08:00:00.000Z"), 61, true, INTERVAL_MS));

      const dashboard = await repo.getDashboard(OWNER);
      expect(dashboard.experiments).toHaveLength(1);
      expect(dashboard.experiments[0]?.cycles).toHaveLength(1);
      expect(dashboard.experiments[0]?.eligibility.eligible).toBe(true);

      const result = await runCycle({ repo, market, ai: createFakeAi("HOLD"), ownerId: OWNER, now: () => now }, experimentId, "cron");
      expect(result).toMatchObject({ outcome: "finished", cycle: { status: "completed", outcome_code: "HOLD" } });
      expect((await repo.getDashboard(OWNER)).experiments[0]?.cycles).toHaveLength(2);

      // The old function signatures are gone.
      await expect(pg.query("select public.claim_cycle($1, 'cron', 90, 3)", [OWNER])).rejects.toThrow();
    } finally {
      await pg.close();
    }
  });
});
