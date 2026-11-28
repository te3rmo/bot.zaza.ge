import "server-only";
import { NextResponse } from "next/server";
import { ConfigError } from "@/lib/config";
import type { CycleRunResult } from "@/lib/cycle/run-cycle";
import { DatabaseError } from "@/lib/db/rpc";
import { sanitizeMessage } from "@/lib/sanitize";

const NO_STORE = { "Cache-Control": "no-store" };

export function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

/**
 * Converts an unexpected error into a response. Logs and responses carry an error
 * class and a sanitized message only: never stacks with arguments, headers or keys.
 */
export function errorResponse(scope: string, error: unknown, options: { exposeConfig: boolean }): NextResponse {
  const name = error instanceof Error ? error.name : "UnknownError";
  console.error(`[${scope}] ${name}: ${sanitizeMessage(error)}`);

  if (error instanceof ConfigError) {
    // Configuration messages name the missing variable, never its value. They are
    // shown to the signed-in owner, and hidden from the unauthenticated cron caller.
    return json(
      { ok: false, code: error.code, message: options.exposeConfig ? error.message : "Server configuration error." },
      500,
    );
  }
  if (error instanceof DatabaseError) {
    return json({ ok: false, code: "DATABASE_ERROR", message: "მონაცემთა ბაზასთან კავშირი ვერ მოხერხდა." }, 502);
  }
  return json({ ok: false, code: "INTERNAL_ERROR", message: "მოულოდნელი შეცდომა." }, 500);
}

export function cycleResultBody(result: CycleRunResult) {
  const cycle = "cycle" in result ? result.cycle : null;
  return {
    ok: true,
    outcome: result.outcome,
    cycle: cycle
      ? {
          id: cycle.id,
          interval_close_at: cycle.interval_close_at,
          status: cycle.status,
          ai_action: cycle.ai_action,
          executed_action: cycle.executed_action,
          outcome_code: cycle.outcome_code,
        }
      : null,
  };
}
