import type { Cycle, EligibilityReason } from "@/lib/db/repo";
import { formatAmount, formatBtc } from "@/lib/format";

export const ACTION_LABEL: Record<string, string> = {
  BUY: "ყიდვა",
  SELL: "გაყიდვა",
  HOLD: "მოცდა",
};

/** Why nothing was traded, per outcome code. Upstream failures are worded as failures, not as HOLD. */
const OUTCOME_TEXT: Record<string, string> = {
  HOLD: "AI-მ მოცდა ამჯობინა. გარიგება არ ყოფილა.",
  INSUFFICIENT_CASH: "AI-მ ყიდვა ურჩია, მაგრამ თავისუფალი USDT საკმარისი არ იყო. გარიგება არ შესრულდა.",
  NO_POSITION: "AI-მ გაყიდვა ურჩია, მაგრამ გასაყიდი BTC არ იყო. გარიგება არ შესრულდა.",
  PAUSED: "ექსპერიმენტი შეჩერდა, სანამ AI პასუხობდა. გარიგება გამოტოვდა.",
  AI_TIMEOUT: "OpenAI-მ დროულად არ უპასუხა. გადაწყვეტილება არ მიღებულა.",
  AI_NETWORK_ERROR: "OpenAI-სთან კავშირი ვერ დამყარდა. გადაწყვეტილება არ მიღებულა.",
  AI_HTTP_ERROR: "OpenAI-მ შეცდომა დააბრუნა. გადაწყვეტილება არ მიღებულა.",
  AI_RATE_LIMITED: "OpenAI-ის ლიმიტი ან ბალანსი ამოიწურა. გადაწყვეტილება არ მიღებულა.",
  AI_AUTH_ERROR: "OpenAI-მ გასაღები ან მოდელზე წვდომა უარყო. გადაწყვეტილება არ მიღებულა.",
  AI_REFUSAL: "მოდელმა პასუხზე უარი თქვა. გარიგება არ ყოფილა.",
  AI_INCOMPLETE: "მოდელის პასუხი არასრული იყო. გარიგება არ ყოფილა.",
  AI_INVALID_RESPONSE: "მოდელის პასუხი არ შეესაბამებოდა მოთხოვნილ ფორმატს. გარიგება არ ყოფილა.",
  MARKET_TIMEOUT: "Binance-მა დროულად არ უპასუხა. გარიგება არ ყოფილა.",
  MARKET_NETWORK_ERROR: "Binance-თან კავშირი ვერ დამყარდა. გარიგება არ ყოფილა.",
  MARKET_RATE_LIMITED: "Binance-ის მოთხოვნების ლიმიტი ამოიწურა. გარიგება არ ყოფილა.",
  MARKET_REGION_RESTRICTED: "Binance-მა სერვერის რეგიონიდან მოთხოვნა დაბლოკა. გარიგება არ ყოფილა.",
  MARKET_HTTP_ERROR: "Binance-მა შეცდომა დააბრუნა. გარიგება არ ყოფილა.",
  MARKET_INVALID_DATA: "Binance-ის მონაცემებმა შემოწმება ვერ გაიარა. გარიგება არ ყოფილა.",
  MARKET_STALE_DATA: "ბოლო დახურული სანთელი ამ ინტერვალს არ ემთხვეოდა. გარიგება არ ყოფილა.",
  STALE_QUOTE: "ფასი შესრულებამდე მოძველდა. გარიგება უარყოფილია.",
  INVALID_QUOTE: "ფასის მონაცემი არასწორი იყო. გარიგება უარყოფილია.",
  INVALID_FILL: "ბაზამ გარიგების გამოთვლა უარყო. გარიგება არ შესრულდა.",
  BALANCE_MISMATCH: "ბალანსი გამოთვლის შემდეგ შეიცვალა. გარიგება უარყოფილია.",
  LEASE_EXPIRED: "ციკლი დროულად ვერ დასრულდა. გარიგება არ ყოფილა.",
  PROMPT_VERSION_MISMATCH: "კოდში სტრატეგიის პრომპტის ვერსია შეიცვალა. ამ ექსპერიმენტში გადაწყვეტილებები აღარ მიიღება.",
  INTERNAL_ERROR: "შიდა შეცდომა. გარიგება არ ყოფილა.",
};

export type JournalTone = "trade" | "hold" | "skip" | "fail" | "pending";

export interface JournalText {
  tone: JournalTone;
  badge: string;
  happened: string;
}

/** What actually happened in a cycle, in plain Georgian. */
export function describeCycle(cycle: Cycle, nowIso: string, base = "BTC"): JournalText {
  if (cycle.status === "claimed") {
    const expired = cycle.lease_expires_at !== null && new Date(cycle.lease_expires_at) < new Date(nowIso);
    return expired
      ? { tone: "fail", badge: "შეწყდა", happened: "ციკლი შუა გზაზე შეწყდა და ჯერ არ აღდგენილა. გარიგება არ ყოფილა." }
      : { tone: "pending", badge: "მიმდინარეობს", happened: "ციკლი ახლა მუშავდება." };
  }

  if (cycle.fill) {
    const verb = cycle.fill.side === "BUY" ? "იყიდა" : "გაიყიდა";
    return {
      tone: "trade",
      badge: cycle.fill.side === "BUY" ? "იყიდა" : "გაიყიდა",
      happened: `${verb} ${formatBtc(cycle.fill.qty_btc)} ${base}, ფასი ${formatAmount(cycle.fill.exec_price)} USDT. მოცულობა ${formatAmount(cycle.fill.gross_usdt)} USDT, საკომისიო ${formatAmount(cycle.fill.fee_usdt, 4)} USDT.`,
    };
  }

  const code = cycle.outcome_code ?? "INTERNAL_ERROR";
  const happened = (OUTCOME_TEXT[code] ?? `გარიგება არ ყოფილა (${code}).`).replaceAll("BTC", base);
  if (cycle.status === "failed") return { tone: "fail", badge: "ჩავარდა", happened };
  if (cycle.status === "skipped") return { tone: "skip", badge: "გამოტოვდა", happened };
  if (code === "HOLD") return { tone: "hold", badge: "მოცდა", happened };
  return { tone: "skip", badge: "არ შესრულდა", happened };
}

export const ELIGIBILITY_TEXT: Record<EligibilityReason, string> = {
  eligible: "ხელით გაშვება ახლა შესაძლებელია.",
  paused: "ექსპერიმენტი შეჩერებულია. ჯერ გააგრძელე.",
  ended: "ექსპერიმენტი დასრულებულია.",
  before_start: "ბოლო სანთელი ექსპერიმენტის დაწყებამდე დაიხურა. დაელოდე შემდეგ დახურვას.",
  window_closed: "ბოლო ინტერვალის დამუშავების ფანჯარა დაიხურა. გამოტოვებული ციკლი უკანა თარიღით არ სრულდება.",
  in_progress: "ამ ინტერვალის ციკლი ახლა მუშავდება.",
  already_done: "ამ ინტერვალის ციკლი უკვე დასრულებულია.",
};
