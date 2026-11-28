import { NextResponse } from "next/server";
import { requireOwnerMutation } from "@/lib/auth/session";
import { runCycle } from "@/lib/cycle/run-cycle";
import { buildCycleDeps } from "@/lib/server/container";
import { cycleResultBody, errorResponse, json } from "@/lib/server/respond";

// Bounded function duration; upstream timeouts (Binance 8 s, OpenAI 30 s) are shorter.
export const maxDuration = 60;

/** "Run now": exactly the same cycle, claim and freshness rules as the scheduler. */
export async function POST(request: Request) {
  try {
    const session = await requireOwnerMutation(request);
    if (session instanceof NextResponse) return session;
    const result = await runCycle(buildCycleDeps(), "manual");
    return json(cycleResultBody(result));
  } catch (error) {
    return errorResponse("cycle/run", error, { exposeConfig: true });
  }
}
