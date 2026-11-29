import { z } from "zod";
import type { AiResult } from "@/lib/ai/openai";
import type { DecisionInput } from "@/lib/ai/prompt";
import type { ProposedFill, Quote } from "@/lib/trading/math";
import { DatabaseError, type Rpc } from "./rpc";

const numeric = z.string().regex(/^-?\d+(\.\d+)?$/);
const timestamp = z.string().min(10);

export const experimentSchema = z.object({
  id: z.string().uuid(),
  owner_id: z.string().uuid(),
  symbol: z.enum(["BTCUSDT", "ETHUSDT"]),
  status: z.enum(["running", "paused", "ended"]),
  strategy_key: z.string().min(1),
  started_at: timestamp,
  paused_at: timestamp.nullable(),
  ended_at: timestamp.nullable(),
  auto_end_at: timestamp.nullable(),
  interval_seconds: z.number().int(),
  initial_cash_usdt: numeric,
  trade_notional_usdt: numeric,
  min_trade_usdt: numeric,
  fee_bps: numeric,
  slippage_bps: numeric,
  grace_seconds: z.number().int(),
  max_quote_age_seconds: z.number().int(),
  model: z.string(),
  prompt_version: z.string(),
  cash_usdt: numeric,
  btc_qty: numeric,
  benchmark_cash_usdt: numeric,
  benchmark_btc_qty: numeric,
  benchmark_entry_price: numeric,
  benchmark_entry_gross_usdt: numeric,
  benchmark_entry_fee_usdt: numeric,
  start_bid: numeric,
  start_ask: numeric,
  start_quote_at: timestamp,
});
export type Experiment = z.infer<typeof experimentSchema>;

const actionSchema = z.enum(["BUY", "SELL", "HOLD"]);

export const cycleSchema = z.object({
  id: z.string().uuid(),
  interval_open_at: timestamp,
  interval_close_at: timestamp,
  status: z.enum(["claimed", "completed", "failed", "skipped"]),
  trigger: z.enum(["cron", "manual"]),
  attempt: z.number().int(),
  lease_expires_at: timestamp.nullable(),
  claimed_at: timestamp,
  finished_at: timestamp.nullable(),
  model: z.string().nullable(),
  prompt_version: z.string().nullable(),
  ai_action: actionSchema.nullable(),
  ai_rationale: z.string().nullable(),
  ai_calls: z.number().int(),
  input_tokens: z.number().int(),
  cached_input_tokens: z.number().int(),
  output_tokens: z.number().int(),
  reasoning_tokens: z.number().int(),
  total_tokens: z.number().int(),
  usage_reported: z.boolean(),
  executed_action: z.enum(["BUY", "SELL", "NONE"]).nullable(),
  outcome_code: z.string().nullable(),
  error_message: z.string().nullable(),
  retryable: z.boolean(),
  quote_bid: numeric.nullable(),
  quote_ask: numeric.nullable(),
  quote_at: timestamp.nullable(),
  fill: z
    .object({
      side: z.enum(["BUY", "SELL"]),
      exec_price: numeric,
      qty_btc: numeric,
      gross_usdt: numeric,
      fee_usdt: numeric,
      cash_after: numeric,
      btc_after: numeric,
    })
    .nullable(),
});
export type Cycle = z.infer<typeof cycleSchema>;

const timingShape = {
  now: timestamp,
  interval_open_at: timestamp,
  interval_close_at: timestamp,
  deadline_at: timestamp,
};

const recentDecisionSchema = z.object({
  interval_close_at: timestamp,
  status: z.string(),
  ai_action: actionSchema.nullable(),
  executed_action: z.string().nullable(),
  outcome_code: z.string().nullable(),
  exec_price: numeric.nullable(),
});
export type RecentDecision = z.infer<typeof recentDecisionSchema>;

export const claimSchema = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("no_experiment") }),
  z.object({ outcome: z.literal("paused"), ...timingShape }),
  z.object({ outcome: z.literal("before_start"), ...timingShape }),
  z.object({ outcome: z.literal("window_closed"), ...timingShape }),
  z.object({ outcome: z.literal("in_progress"), ...timingShape, cycle: cycleSchema }),
  z.object({ outcome: z.literal("already_done"), ...timingShape, cycle: cycleSchema }),
  z.object({
    outcome: z.literal("claimed"),
    ...timingShape,
    reclaimed: z.boolean(),
    lease_token: z.string().uuid(),
    cycle: cycleSchema,
    experiment: experimentSchema,
    recent_decisions: z.array(recentDecisionSchema),
  }),
]);
export type ClaimResult = z.infer<typeof claimSchema>;

const eligibilityReason = z.enum([
  "eligible",
  "paused",
  "ended",
  "before_start",
  "window_closed",
  "in_progress",
  "already_done",
]);
export type EligibilityReason = z.infer<typeof eligibilityReason>;

export const experimentViewSchema = z.object({
  experiment: experimentSchema,
  eligibility: z.object({
    eligible: z.boolean(),
    reason: eligibilityReason,
    interval_open_at: timestamp,
    interval_close_at: timestamp,
    deadline_at: timestamp,
  }),
  totals: z.object({
    cycles: z.number().int(),
    ai_calls: z.number().int(),
    input_tokens: z.number().int(),
    cached_input_tokens: z.number().int(),
    output_tokens: z.number().int(),
    calls_without_usage: z.number().int(),
    last_cycle_at: timestamp.nullable(),
    trade_count: z.number().int(),
    fees_usdt: numeric,
  }),
  cycles: z.array(cycleSchema),
  snapshots: z.array(
    z.object({
      taken_at: timestamp,
      bid: numeric,
      strategy_equity_usdt: numeric,
      benchmark_equity_usdt: numeric,
    }),
  ),
});
/** One live experiment with everything the dashboard shows about it. */
export type ExperimentView = z.infer<typeof experimentViewSchema>;

export const dashboardSchema = z.object({
  now: timestamp,
  ended_count: z.number().int(),
  /** Live experiments plus ended ones that completed at least one cycle, oldest first. */
  experiments: z.array(experimentViewSchema),
});
export type Dashboard = z.infer<typeof dashboardSchema>;

const runningListSchema = z.array(
  z.object({ id: z.string().uuid(), strategy_key: z.string(), interval_seconds: z.number().int() }),
);
export type RunningExperiment = z.infer<typeof runningListSchema>[number];

const mutationSchema = z.union([
  z.object({ ok: z.literal(true), experiment: experimentSchema }),
  z.object({ ok: z.literal(false), reason: z.string() }),
]);
export type ExperimentMutation = z.infer<typeof mutationSchema>;

const leaseWriteSchema = z.union([
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), reason: z.string() }),
]);

const finalizeSchema = z.union([
  z.object({ ok: z.literal(true), cycle: cycleSchema }),
  z.object({ ok: z.literal(false), reason: z.string() }),
]);
export type FinalizeResult = z.infer<typeof finalizeSchema>;

function parse<T>(schema: z.ZodType<T>, value: unknown, fn: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new DatabaseError(`Unexpected result shape from ${fn}`);
  return result.data;
}

export interface ExperimentConfig {
  strategy_key: string;
  symbol: string;
  interval_seconds: number;
  /** null = runs until it is ended by hand. */
  duration_seconds: number | null;
  initial_cash_usdt: string;
  trade_notional_usdt: string;
  min_trade_usdt: string;
  fee_bps: string;
  slippage_bps: string;
  grace_seconds: number;
  max_quote_age_seconds: number;
  model: string;
  prompt_version: string;
}

export interface FinalizePayload {
  status: "completed" | "failed" | "skipped";
  outcome_code: string;
  error_message?: string | null;
  retryable?: boolean;
  quote?: Quote | null;
  fill?: ProposedFill | null;
  expected_cash_usdt?: string;
  expected_btc_qty?: string;
}

export function createRepo(rpc: Rpc) {
  return {
    async getDashboard(ownerId: string): Promise<Dashboard> {
      return parse(dashboardSchema, await rpc.call("get_dashboard", { p_owner_id: ownerId, p_cycle_limit: 60 }), "get_dashboard");
    },

    async listRunning(ownerId: string): Promise<RunningExperiment[]> {
      return parse(runningListSchema, await rpc.call("list_running_experiments", { p_owner_id: ownerId }), "list_running_experiments");
    },

    async startExperiment(
      ownerId: string,
      config: ExperimentConfig,
      quote: Quote,
      benchmark: { execPrice: string; qtyBtc: string; grossUsdt: string; feeUsdt: string },
    ): Promise<ExperimentMutation> {
      const result = await rpc.call("start_experiment", {
        p_owner_id: ownerId,
        p_config: config,
        p_quote: quote,
        p_benchmark: {
          exec_price: benchmark.execPrice,
          qty_btc: benchmark.qtyBtc,
          gross_usdt: benchmark.grossUsdt,
          fee_usdt: benchmark.feeUsdt,
        },
      });
      return parse(mutationSchema, result, "start_experiment");
    },

    async setStatus(ownerId: string, experimentId: string, action: "pause" | "resume" | "end"): Promise<ExperimentMutation> {
      const result = await rpc.call("set_experiment_status", {
        p_owner_id: ownerId,
        p_experiment_id: experimentId,
        p_action: action,
      });
      return parse(mutationSchema, result, "set_experiment_status");
    },

    async claimCycle(
      ownerId: string,
      experimentId: string,
      trigger: "cron" | "manual",
      leaseSeconds: number,
      maxAttempts: number,
    ): Promise<ClaimResult> {
      const result = await rpc.call("claim_cycle", {
        p_owner_id: ownerId,
        p_experiment_id: experimentId,
        p_trigger: trigger,
        p_lease_seconds: leaseSeconds,
        p_max_attempts: maxAttempts,
      });
      return parse(claimSchema, result, "claim_cycle");
    },

    async recordAiResult(
      cycleId: string,
      leaseToken: string,
      promptVersion: string,
      input: DecisionInput,
      ai: AiResult,
    ): Promise<{ ok: boolean }> {
      const result = await rpc.call("record_ai_result", {
        p_cycle_id: cycleId,
        p_lease_token: leaseToken,
        p_payload: {
          model: ai.model,
          prompt_version: promptVersion,
          input_snapshot: input,
          response: ai.ok ? ai.response : { ...ai.response, error_code: ai.code },
          started_at: ai.startedAt,
          finished_at: ai.finishedAt,
          action: ai.ok ? ai.action : null,
          rationale: ai.ok ? ai.rationale : null,
          usage: ai.usage,
        },
      });
      return parse(leaseWriteSchema, result, "record_ai_result");
    },

    async finalizeCycle(ownerId: string, cycleId: string, leaseToken: string, payload: FinalizePayload): Promise<FinalizeResult> {
      const fill = payload.fill
        ? {
            side: payload.fill.side,
            exec_price: payload.fill.execPrice,
            qty_btc: payload.fill.qtyBtc,
            gross_usdt: payload.fill.grossUsdt,
            fee_usdt: payload.fill.feeUsdt,
          }
        : null;
      const result = await rpc.call("finalize_cycle", {
        p_owner_id: ownerId,
        p_cycle_id: cycleId,
        p_lease_token: leaseToken,
        p_payload: {
          status: payload.status,
          outcome_code: payload.outcome_code,
          error_message: payload.error_message ?? null,
          retryable: payload.retryable ?? false,
          quote: payload.quote ?? null,
          fill,
          expected_cash_usdt: payload.expected_cash_usdt ?? null,
          expected_btc_qty: payload.expected_btc_qty ?? null,
        },
      });
      return parse(finalizeSchema, result, "finalize_cycle");
    },
  };
}

export type Repo = ReturnType<typeof createRepo>;
