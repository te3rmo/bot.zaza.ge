import { getOwnerSession } from "@/lib/auth/session";
import { getBinanceBaseUrl, getOpenAiConfig, getOwnerId } from "@/lib/config";
import { selectClosedCandles } from "@/lib/market/candles";
import { MarketDataError } from "@/lib/market/errors";
import { getMarket, getRepo } from "@/lib/server/container";
import { errorResponse, json } from "@/lib/server/respond";
import { sanitizeMessage } from "@/lib/sanitize";
import { INTERVAL_MS } from "@/lib/time";

export const maxDuration = 30;

interface Check {
  name: string;
  ok: boolean;
  detail: string;
  ms: number;
}

async function check(name: string, run: () => Promise<string>): Promise<Check> {
  const started = Date.now();
  try {
    return { name, ok: true, detail: await run(), ms: Date.now() - started };
  } catch (error) {
    const detail = error instanceof MarketDataError ? `${error.code}: ${error.message}` : sanitizeMessage(error);
    return { name, ok: false, detail, ms: Date.now() - started };
  }
}

/**
 * Production connectivity check (owner only). Calls the real upstreams from the
 * deployed function's region; nothing is cached and nothing is written.
 */
export async function GET() {
  try {
    const session = await getOwnerSession();
    if (!session) return json({ ok: false, code: "UNAUTHORIZED" }, 401);

    const market = getMarket(5_000);
    const checks = await Promise.all([
      check("binance_time", async () => {
        const serverTime = await market.fetchServerTime();
        return `clock skew ${Math.abs(Date.now() - serverTime)} ms`;
      }),
      check("binance_klines", async () => {
        const now = Date.now();
        const expectedOpen = Math.floor(now / INTERVAL_MS) * INTERVAL_MS - INTERVAL_MS;
        const candles = selectClosedCandles(await market.fetchKlines(), now, expectedOpen);
        return `${candles.length} completed 4h candles, latest matches the last closed interval`;
      }),
      check("binance_book_ticker", async () => {
        const quote = await market.fetchQuote();
        return `bid ${quote.bid} / ask ${quote.ask}`;
      }),
      check("supabase_database", async () => {
        await getRepo().getDashboard(getOwnerId());
        return "get_dashboard succeeded";
      }),
      check("openai_model", async () => {
        const { apiKey, model } = getOpenAiConfig();
        const response = await fetch(`https://api.openai.com/v1/models/${encodeURIComponent(model)}`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          cache: "no-store",
          signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) throw new Error(`OpenAI answered HTTP ${response.status} for model "${model}"`);
        return `model "${model}" is available to this API key`;
      }),
    ]);

    return json({
      ok: checks.every((item) => item.ok),
      checked_at: new Date().toISOString(),
      vercel_env: process.env.VERCEL_ENV ?? "local",
      function_region: process.env.VERCEL_REGION ?? "local",
      binance_base_url: getBinanceBaseUrl(),
      checks,
    });
  } catch (error) {
    return errorResponse("health/connectivity", error, { exposeConfig: true });
  }
}
