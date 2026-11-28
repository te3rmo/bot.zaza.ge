import "server-only";
import { createOpenAiClient } from "@/lib/ai/openai";
import { BINANCE_TIMEOUT_MS, getBinanceBaseUrl, getOpenAiConfig, getOwnerId } from "@/lib/config";
import type { CycleDeps } from "@/lib/cycle/run-cycle";
import { createRepo, type Repo } from "@/lib/db/repo";
import { createSupabaseRpc } from "@/lib/db/supabase-rpc";
import { createBinanceClient, type MarketClient } from "@/lib/market/binance";

export function getRepo(): Repo {
  return createRepo(createSupabaseRpc());
}

export function getMarket(timeoutMs = BINANCE_TIMEOUT_MS): MarketClient {
  return createBinanceClient({ baseUrl: getBinanceBaseUrl(), timeoutMs });
}

export function buildCycleDeps(): CycleDeps {
  const openai = getOpenAiConfig();
  return {
    repo: getRepo(),
    market: getMarket(),
    ai: createOpenAiClient({
      apiKey: openai.apiKey,
      timeoutMs: openai.timeoutMs,
      maxOutputTokens: openai.maxOutputTokens,
      reasoningEffort: openai.reasoningEffort,
    }),
    ownerId: getOwnerId(),
    now: () => new Date(),
  };
}
