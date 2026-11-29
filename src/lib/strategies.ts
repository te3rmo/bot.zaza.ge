import { DIP_4H_PROMPT, PROMPT_VERSION, SYSTEM_PROMPT, TREND_1H_PROMPT } from "@/lib/ai/prompt";

export type KlineInterval = "4h" | "1h";

/**
 * A strategy preset = prompt + candle interval. Each preset can have one live
 * experiment; all of them run side by side on separate virtual portfolios.
 */
export interface StrategyPreset {
  key: string;
  /** Georgian name shown on the dashboard. */
  label: string;
  /** Georgian one-line description. */
  description: string;
  klineInterval: KlineInterval;
  intervalSeconds: 3600 | 14400;
  /** Grace period after a candle close during which the interval may still be processed. */
  graceSeconds: number;
  promptVersion: string;
  systemPrompt: string;
  /** Labels and look-back (in candles) of the three change_pct fields sent to the model. */
  changes: ReadonlyArray<readonly [label: string, candlesBack: number]>;
}

const CHANGES_4H = [["4h", 1], ["24h", 6], ["7d", 42]] as const;
const CHANGES_1H = [["1h", 1], ["6h", 6], ["24h", 24]] as const;

export const STRATEGIES: readonly StrategyPreset[] = [
  {
    key: "trend-4h",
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
    label: "ტრენდის მიმყოლი · 1სთ",
    description: "იგივე წესები, რაც 4-საათიანს, მაგრამ გადაწყვეტილებას ყოველ საათში იღებს.",
    klineInterval: "1h",
    intervalSeconds: 3600,
    graceSeconds: 15 * 60,
    promptVersion: "btc-1h-trend-v1",
    systemPrompt: TREND_1H_PROMPT,
    changes: CHANGES_1H,
  },
];

export function getStrategy(key: string): StrategyPreset | undefined {
  return STRATEGIES.find((strategy) => strategy.key === key);
}

export function strategyLabel(key: string): string {
  return getStrategy(key)?.label ?? key;
}
