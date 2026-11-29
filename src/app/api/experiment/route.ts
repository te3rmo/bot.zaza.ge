import { NextResponse } from "next/server";
import { z } from "zod";
import { jsonError, requireOwnerMutation } from "@/lib/auth/session";
import { getNewExperimentConfig } from "@/lib/config";
import { MarketDataError } from "@/lib/market/errors";
import { getMarket, getRepo } from "@/lib/server/container";
import { errorResponse, json } from "@/lib/server/respond";
import { getStrategy } from "@/lib/strategies";
import { computeBenchmarkEntry } from "@/lib/trading/math";

export const maxDuration = 30;

const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start"), strategy: z.string().min(1).max(50) }),
  z.object({ action: z.enum(["pause", "resume", "end"]), experiment_id: z.string().uuid() }),
]);

const REASONS: Record<string, string> = {
  already_active: "ამ სტრატეგიის ექსპერიმენტი უკვე გაშვებულია.",
  no_experiment: "ასეთი აქტიური ექსპერიმენტი არ არსებობს.",
  not_running: "ექსპერიმენტი ამჟამად არ მუშაობს.",
  not_paused: "ექსპერიმენტი შეჩერებული არ არის.",
  stale_quote: "ფასის მონაცემი მოძველდა. სცადე თავიდან.",
  invalid_quote: "ფასის მონაცემი არასწორია. სცადე თავიდან.",
  invalid_benchmark: "საბაზისო პორტფელის გამოთვლა უარყოფილია.",
  invalid_config: "ექსპერიმენტის კონფიგურაცია არასწორია.",
};

export async function POST(request: Request) {
  try {
    const session = await requireOwnerMutation(request);
    if (session instanceof NextResponse) return session;

    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return jsonError(400, "INVALID_INPUT", "უცნობი მოქმედება.");

    const repo = getRepo();
    let result;
    if (parsed.data.action === "start") {
      const strategy = getStrategy(parsed.data.strategy);
      if (!strategy || strategy.retired) return jsonError(400, "UNKNOWN_STRATEGY", "ასეთი სტრატეგია არ არსებობს ან აღარ იშვება.");
      // The experiment starts at its first valid quote: the same quote funds the
      // strategy portfolio and buys the benchmark's BTC, with identical cost assumptions.
      const config = getNewExperimentConfig(strategy);
      const quote = await getMarket().fetchQuote(strategy.symbol);
      const benchmark = computeBenchmarkEntry(config.initial_cash_usdt, quote, {
        feeBps: config.fee_bps,
        slippageBps: config.slippage_bps,
      });
      result = await repo.startExperiment(session.ownerId, config, quote, benchmark);
    } else {
      result = await repo.setStatus(session.ownerId, parsed.data.experiment_id, parsed.data.action);
    }

    if (!result.ok) {
      return jsonError(409, result.reason.toUpperCase(), REASONS[result.reason] ?? "მოქმედება ვერ შესრულდა.");
    }
    return json({ ok: true, status: result.experiment.status });
  } catch (error) {
    if (error instanceof MarketDataError) {
      return jsonError(502, error.code, `Binance-ის მონაცემები მიუწვდომელია (${error.code}). ექსპერიმენტი არ დაწყებულა.`);
    }
    return errorResponse("experiment", error, { exposeConfig: true });
  }
}
