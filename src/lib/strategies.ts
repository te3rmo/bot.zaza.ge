import {
  DIP_4H_PROMPT,
  ETH_BREAKOUT_15M_NOHOLD_PROMPT,
  ETH_BREAKOUT_15M_PROMPT,
  ETH_DIP_15M_NOHOLD_PROMPT,
  ETH_DIP_15M_PROMPT,
  ETH_TREND_15M_NOHOLD_PROMPT,
  ETH_TREND_15M_PROMPT,
  PROMPT_VERSION,
  SYSTEM_PROMPT,
  TREND_1H_PROMPT,
} from "@/lib/ai/prompt";

export type KlineInterval = "4h" | "1h" | "15m";
export type MarketSymbol = "BTCUSDT" | "ETHUSDT";

/** BTCUSDT -> BTC, ETHUSDT -> ETH. */
export function baseAsset(symbol: string): string {
  return symbol.endsWith("USDT") ? symbol.slice(0, -4) : symbol;
}

/**
 * A strategy preset = market + prompt + candle interval. Each preset can have one live
 * experiment; all of them run side by side on separate virtual portfolios.
 */
export interface StrategyPreset {
  key: string;
  /** Georgian name shown on the dashboard. */
  label: string;
  /** Georgian one-line description. */
  description: string;
  symbol: MarketSymbol;
  klineInterval: KlineInterval;
  intervalSeconds: 900 | 3600 | 14400;
  /** When set, the experiment ends itself this many seconds after it starts. */
  durationSeconds: number | null;
  /** Grace period after a candle close during which the interval may still be processed. */
  graceSeconds: number;
  promptVersion: string;
  systemPrompt: string;
  /** Actions the model may choose. Strategies without HOLD must trade on every call. */
  allowedActions: readonly ("BUY" | "SELL" | "HOLD")[];
  /** Retired presets keep working for experiments already running, but cannot be started. */
  retired?: boolean;
  /** Labels and look-back (in candles) of the three change_pct fields sent to the model. */
  changes: ReadonlyArray<readonly [label: string, candlesBack: number]>;
}

const CHANGES_4H = [["4h", 1], ["24h", 6], ["7d", 42]] as const;
const CHANGES_1H = [["1h", 1], ["6h", 6], ["24h", 24]] as const;
const CHANGES_15M = [["15m", 1], ["1h", 4], ["6h", 24]] as const;

const WITH_HOLD = ["BUY", "SELL", "HOLD"] as const;
const NO_HOLD = ["BUY", "SELL"] as const;

const BTC = { symbol: "BTCUSDT", durationSeconds: null, allowedActions: WITH_HOLD } as const;
/** Short ETH experiments on 15-minute candles: two hours, then they end themselves. */
const ETH_15M = {
  symbol: "ETHUSDT",
  klineInterval: "15m",
  intervalSeconds: 900,
  graceSeconds: 5 * 60,
  durationSeconds: 2 * 60 * 60,
  changes: CHANGES_15M,
} as const;

export const STRATEGIES: readonly StrategyPreset[] = [
  {
    key: "trend-4h",
    ...BTC,
    label: "ტრენდის მიმყოლი · 4სთ",
    description: "ყიდულობს, როცა ფასი საშუალოებზე მაღლაა და იზრდება; ყიდის, როცა ტრენდი ტყდება.",
    klineInterval: "4h",
    intervalSeconds: 14400,
    graceSeconds: 20 * 60,
    promptVersion: PROMPT_VERSION,
    systemPrompt: SYSTEM_PROMPT,
    changes: CHANGES_4H,
  },
  {
    key: "dip-4h",
    ...BTC,
    label: "ვარდნაზე მყიდველი · 4სთ",
    description: "ყიდულობს, როცა ფასი მკვეთრად დაეცა და გადაყიდულია; ყიდის ამოსვლაზე.",
    klineInterval: "4h",
    intervalSeconds: 14400,
    graceSeconds: 20 * 60,
    promptVersion: "btc-4h-dip-v1",
    systemPrompt: DIP_4H_PROMPT,
    changes: CHANGES_4H,
  },
  {
    key: "trend-1h",
    ...BTC,
    label: "ტრენდის მიმყოლი · 1სთ",
    description: "იგივე წესები, რაც 4-საათიანს, მაგრამ გადაწყვეტილებას ყოველ საათში იღებს.",
    klineInterval: "1h",
    intervalSeconds: 3600,
    graceSeconds: 15 * 60,
    promptVersion: "btc-1h-trend-v1",
    systemPrompt: TREND_1H_PROMPT,
    changes: CHANGES_1H,
  },
  {
    key: "eth-trend-15m",
    retired: true,
    allowedActions: WITH_HOLD,
    label: "ETH · ტრენდის მიმყოლი · 15წთ",
    description: "ETH-ზე, 15-წუთიან სანთლებზე: ყიდულობს ზრდის ტრენდზე, ყიდის, როცა ტრენდი ტყდება. მუშაობს 2 საათი.",
    ...ETH_15M,
    promptVersion: "eth-15m-trend-v1",
    systemPrompt: ETH_TREND_15M_PROMPT,
  },
  {
    key: "eth-dip-15m",
    retired: true,
    allowedActions: WITH_HOLD,
    label: "ETH · ვარდნაზე მყიდველი · 15წთ",
    description: "ETH-ზე, 15-წუთიან სანთლებზე: ყიდულობს მკვეთრ ვარდნაზე, ყიდის ამოსვლაზე. მუშაობს 2 საათი.",
    ...ETH_15M,
    promptVersion: "eth-15m-dip-v1",
    systemPrompt: ETH_DIP_15M_PROMPT,
  },
  {
    key: "eth-breakout-15m",
    retired: true,
    allowedActions: WITH_HOLD,
    label: "ETH · გარღვევაზე მყიდველი · 15წთ",
    description: "ETH-ზე, 15-წუთიან სანთლებზე: ყიდულობს, როცა ფასი ბოლო დიაპაზონის ზედა ზღვარს არღვევს; ყიდის, როცა იმპულსი ქრება. მუშაობს 2 საათი.",
    ...ETH_15M,
    promptVersion: "eth-15m-breakout-v1",
    systemPrompt: ETH_BREAKOUT_15M_PROMPT,
  },
  {
    key: "eth-trend-15m-nh",
    label: "ETH · ტრენდი · 15წთ · მოცდის გარეშე",
    description: "ETH-ზე, 15-წუთიან სანთლებზე. ყოველ ჯერზე ითვლის ზრდის შანსს ტრენდის მიხედვით და ან ყიდულობს, ან ყიდის. მუშაობს 2 საათი.",
    ...ETH_15M,
    allowedActions: NO_HOLD,
    promptVersion: "eth-15m-trend-nohold-v1",
    systemPrompt: ETH_TREND_15M_NOHOLD_PROMPT,
  },
  {
    key: "eth-dip-15m-nh",
    label: "ETH · ვარდნაზე ყიდვა · 15წთ · მოცდის გარეშე",
    description: "ETH-ზე, 15-წუთიან სანთლებზე. ზრდის შანსს ითვლის იმის მიხედვით, რამდენად გადაჭიმულია ფასი ქვემოთ ან ზემოთ, და ან ყიდულობს, ან ყიდის. მუშაობს 2 საათი.",
    ...ETH_15M,
    allowedActions: NO_HOLD,
    promptVersion: "eth-15m-dip-nohold-v1",
    systemPrompt: ETH_DIP_15M_NOHOLD_PROMPT,
  },
  {
    key: "eth-breakout-15m-nh",
    label: "ETH · გარღვევა · 15წთ · მოცდის გარეშე",
    description: "ETH-ზე, 15-წუთიან სანთლებზე. ზრდის შანსს ითვლის დიაპაზონის გარღვევისა და იმპულსის მიხედვით, და ან ყიდულობს, ან ყიდის. მუშაობს 2 საათი.",
    ...ETH_15M,
    allowedActions: NO_HOLD,
    promptVersion: "eth-15m-breakout-nohold-v1",
    systemPrompt: ETH_BREAKOUT_15M_NOHOLD_PROMPT,
  },
];

export function getStrategy(key: string): StrategyPreset | undefined {
  return STRATEGIES.find((strategy) => strategy.key === key);
}

export function strategyLabel(key: string): string {
  return getStrategy(key)?.label ?? key;
}
