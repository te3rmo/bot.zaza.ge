import "server-only";
import type { ExperimentConfig } from "@/lib/db/repo";
import type { StrategyPreset } from "@/lib/strategies";

/**
 * Server-only configuration. Values are read lazily (never at import time) so that
 * `next build` works without secrets, and error messages name the missing variable
 * but never print a value.
 */
export class ConfigError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ConfigError";
    this.code = code;
  }
}

function read(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function required(name: string): string {
  const value = read(name);
  if (!value) throw new ConfigError("MISSING_ENV", `Environment variable ${name} is not set.`);
  return value;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DECIMAL = /^\d+(\.\d+)?$/;

function decimal(name: string, fallback?: string): string | undefined {
  const value = read(name) ?? fallback;
  if (value === undefined) return undefined;
  if (!DECIMAL.test(value)) throw new ConfigError("INVALID_ENV", `Environment variable ${name} must be a non-negative decimal number.`);
  return value;
}

export function getOwnerId(): string {
  const value = required("OWNER_USER_ID");
  if (!UUID.test(value)) throw new ConfigError("INVALID_ENV", "OWNER_USER_ID must be the owner's Supabase Auth user UUID.");
  return value.toLowerCase();
}

export function getSupabaseAuthConfig(): { url: string; publishableKey: string } {
  return { url: required("SUPABASE_URL"), publishableKey: required("SUPABASE_PUBLISHABLE_KEY") };
}

export function isAuthConfigured(): boolean {
  return Boolean(read("SUPABASE_URL") && read("SUPABASE_PUBLISHABLE_KEY") && read("OWNER_USER_ID"));
}

/**
 * Preview deployments must never touch production data. On Vercel previews the
 * database is refused unless the deployment explicitly declares that its Supabase
 * variables point at a separate, non-production project.
 */
export function assertDataAccessAllowed(): void {
  if (process.env.VERCEL_ENV === "preview" && read("PREVIEW_ISOLATED_SUPABASE") !== "true") {
    throw new ConfigError(
      "PREVIEW_NOT_ISOLATED",
      "Preview deployments have no database access unless PREVIEW_ISOLATED_SUPABASE=true and the Supabase variables point at a separate project.",
    );
  }
}

export function getSupabaseAdminConfig(): { url: string; secretKey: string } {
  assertDataAccessAllowed();
  return { url: required("SUPABASE_URL"), secretKey: required("SUPABASE_SECRET_KEY") };
}

export function getCronSecret(): string {
  const value = required("CRON_SECRET");
  if (value.length < 32) throw new ConfigError("INVALID_ENV", "CRON_SECRET must be at least 32 characters.");
  return value;
}

/** Scheduled cycles run only in production (or outside Vercel, i.e. local development). */
export function isScheduledRunAllowed(): boolean {
  const env = process.env.VERCEL_ENV;
  return env === undefined || env === "" || env === "production";
}

export interface OpenAiConfig {
  apiKey: string;
  model: string;
  timeoutMs: number;
  maxOutputTokens: number;
  reasoningEffort: string | undefined;
}

export function getOpenAiConfig(): OpenAiConfig {
  const effort = read("OPENAI_REASONING_EFFORT");
  if (effort && !/^[a-z]{2,12}$/.test(effort)) {
    throw new ConfigError("INVALID_ENV", "OPENAI_REASONING_EFFORT must be a single lowercase word.");
  }
  return {
    apiKey: required("OPENAI_API_KEY"),
    model: required("OPENAI_MODEL"),
    // Shorter than the 60 s function limit, leaving room for market data and the database.
    timeoutMs: 30_000,
    maxOutputTokens: 4000,
    reasoningEffort: effort,
  };
}

export const BINANCE_TIMEOUT_MS = 8_000;
export const DEFAULT_BINANCE_BASE_URL = "https://data-api.binance.vision";

export function getBinanceBaseUrl(): string {
  const value = read("BINANCE_API_BASE_URL") ?? DEFAULT_BINANCE_BASE_URL;
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(value)) {
    throw new ConfigError("INVALID_ENV", "BINANCE_API_BASE_URL must be an https origin without a path.");
  }
  return value;
}

/** Configuration frozen into an experiment when it is started. */
export function getNewExperimentConfig(strategy: StrategyPreset): ExperimentConfig {
  return {
    strategy_key: strategy.key,
    symbol: strategy.symbol,
    interval_seconds: strategy.intervalSeconds,
    duration_seconds: strategy.durationSeconds,
    initial_cash_usdt: "1000",
    trade_notional_usdt: "100",
    min_trade_usdt: "5",
    fee_bps: decimal("SIM_FEE_BPS", "10") as string,
    slippage_bps: decimal("SIM_SLIPPAGE_BPS", "5") as string,
    grace_seconds: strategy.graceSeconds,
    max_quote_age_seconds: 15,
    model: getOpenAiConfig().model,
    prompt_version: strategy.promptVersion,
  };
}

export interface AiPricing {
  /** USD per 1,000,000 tokens; undefined = unknown. */
  inputUsdPer1M: string | undefined;
  cachedInputUsdPer1M: string | undefined;
  outputUsdPer1M: string | undefined;
  /** How many USDT one USD is assumed to be worth. */
  usdToUsdt: string;
}

export function getAiPricing(): AiPricing {
  return {
    inputUsdPer1M: decimal("OPENAI_PRICE_INPUT_USD_PER_1M"),
    cachedInputUsdPer1M: decimal("OPENAI_PRICE_CACHED_INPUT_USD_PER_1M"),
    outputUsdPer1M: decimal("OPENAI_PRICE_OUTPUT_USD_PER_1M"),
    usdToUsdt: decimal("USD_TO_USDT_RATE", "1") as string,
  };
}
