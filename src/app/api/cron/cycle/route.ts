import { verifyBearer } from "@/lib/auth/policy";
import { getCronSecret, isScheduledRunAllowed } from "@/lib/config";
import { runCycle } from "@/lib/cycle/run-cycle";
import { buildCycleDeps } from "@/lib/server/container";
import { cycleResultBody, errorResponse, json } from "@/lib/server/respond";

// Bounded function duration; upstream timeouts (Binance 8 s, OpenAI 30 s) are shorter.
export const maxDuration = 60;

/**
 * Scheduler entry point, called by Supabase Cron (pg_cron + pg_net) with a bearer
 * secret stored in Supabase Vault. Not reachable with a browser session.
 */
export async function POST(request: Request) {
  try {
    if (!verifyBearer(request.headers.get("authorization"), getCronSecret())) {
      return json({ ok: false, code: "UNAUTHORIZED" }, 401);
    }
    if (!isScheduledRunAllowed()) {
      return json({ ok: false, code: "NOT_PRODUCTION" }, 403);
    }
    const result = await runCycle(buildCycleDeps(), "cron");
    return json(cycleResultBody(result));
  } catch (error) {
    return errorResponse("cron/cycle", error, { exposeConfig: false });
  }
}
