import { NextResponse } from "next/server";
import { z } from "zod";
import { jsonError, requireOwnerMutation } from "@/lib/auth/session";
import { runCycle } from "@/lib/cycle/run-cycle";
import { buildCycleDeps } from "@/lib/server/container";
import { cycleResultBody, errorResponse, json } from "@/lib/server/respond";

// Bounded function duration; upstream timeouts (Binance 8 s, OpenAI 30 s) are shorter.
export const maxDuration = 60;

const bodySchema = z.object({ experiment_id: z.string().uuid() });

/** "Run now" for one experiment: exactly the same cycle, claim and freshness rules as the scheduler. */
export async function POST(request: Request) {
  try {
    const session = await requireOwnerMutation(request);
    if (session instanceof NextResponse) return session;
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return jsonError(400, "INVALID_INPUT", "ექსპერიმენტი მითითებული არ არის.");
    const result = await runCycle(buildCycleDeps(), parsed.data.experiment_id, "manual");
    return json(cycleResultBody(result));
  } catch (error) {
    return errorResponse("cycle/run", error, { exposeConfig: true });
  }
}
