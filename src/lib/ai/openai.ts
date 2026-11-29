import { z } from "zod";
import type { Action } from "@/lib/trading/math";
import { ALL_ACTIONS, decisionJsonSchema, type DecisionInput } from "./prompt";

export type AiErrorCode =
  | "AI_TIMEOUT"
  | "AI_NETWORK_ERROR"
  | "AI_HTTP_ERROR"
  | "AI_RATE_LIMITED"
  | "AI_AUTH_ERROR"
  | "AI_REFUSAL"
  | "AI_INCOMPLETE"
  | "AI_INVALID_RESPONSE";

export interface AiUsage {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
}

interface AiBase {
  model: string;
  startedAt: string;
  finishedAt: string;
  /** Reported token usage, or null when the API did not report any. */
  usage: AiUsage | null;
  /** Trimmed, secret-free copy of the response kept for the audit trail. */
  response: Record<string, unknown>;
}

export type AiResult =
  | (AiBase & { ok: true; action: Action; rationale: string })
  | (AiBase & { ok: false; code: AiErrorCode; retryable: boolean; message: string });

export interface DecisionClient {
  /**
   * `instructions` is the strategy's system prompt. `allowed` lists the actions the
   * strategy may choose (default: all three); anything else is an invalid response.
   */
  decide(model: string, instructions: string, input: DecisionInput, allowed?: readonly Action[]): Promise<AiResult>;
}

export interface OpenAiClientOptions {
  apiKey: string;
  baseUrl?: string;
  timeoutMs: number;
  maxOutputTokens: number;
  reasoningEffort?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export const MAX_RATIONALE_LENGTH = 1000;

const decisionSchema = z.object({
  action: z.enum(["BUY", "SELL", "HOLD"]),
  rationale: z.string().trim().min(1).max(MAX_RATIONALE_LENGTH),
}).strict();

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

export function parseUsage(raw: unknown): AiUsage | null {
  const usage = asRecord(raw);
  if (!usage) return null;
  const input = nonNegativeInt(usage.input_tokens);
  const output = nonNegativeInt(usage.output_tokens);
  if (input === null || output === null) return null;
  return {
    input_tokens: input,
    cached_input_tokens: nonNegativeInt(asRecord(usage.input_tokens_details)?.cached_tokens) ?? 0,
    output_tokens: output,
    reasoning_tokens: nonNegativeInt(asRecord(usage.output_tokens_details)?.reasoning_tokens) ?? 0,
    total_tokens: nonNegativeInt(usage.total_tokens) ?? input + output,
  };
}

export type ParsedDecision =
  | { ok: true; action: Action; rationale: string }
  | { ok: false; code: AiErrorCode; message: string };

/** Server-side validation of a Responses API body. Nothing from the model is trusted. */
export function parseDecisionResponse(body: unknown, allowed: readonly Action[] = ALL_ACTIONS): ParsedDecision {
  const root = asRecord(body);
  if (!root) return { ok: false, code: "AI_INVALID_RESPONSE", message: "Response body is not an object." };

  if (root.status === "incomplete") {
    const reason = asRecord(root.incomplete_details)?.reason;
    return { ok: false, code: "AI_INCOMPLETE", message: `Model output was incomplete (${typeof reason === "string" ? reason : "unknown reason"}).` };
  }
  if (root.status !== "completed") {
    return { ok: false, code: "AI_INVALID_RESPONSE", message: `Unexpected response status "${String(root.status)}".` };
  }

  const texts: string[] = [];
  for (const item of Array.isArray(root.output) ? root.output : []) {
    const entry = asRecord(item);
    if (entry?.type !== "message" || !Array.isArray(entry.content)) continue;
    for (const part of entry.content) {
      const content = asRecord(part);
      if (content?.type === "refusal") {
        return { ok: false, code: "AI_REFUSAL", message: "The model refused to answer." };
      }
      if (content?.type === "output_text" && typeof content.text === "string") texts.push(content.text);
    }
  }
  if (texts.length !== 1) {
    return { ok: false, code: "AI_INVALID_RESPONSE", message: "Expected exactly one text output from the model." };
  }

  let json: unknown;
  try {
    json = JSON.parse(texts[0] as string);
  } catch {
    return { ok: false, code: "AI_INVALID_RESPONSE", message: "Model output is not valid JSON." };
  }
  const parsed = decisionSchema.safeParse(json);
  if (!parsed.success) {
    return { ok: false, code: "AI_INVALID_RESPONSE", message: "Model output does not match the decision schema." };
  }
  if (!allowed.includes(parsed.data.action)) {
    return { ok: false, code: "AI_INVALID_RESPONSE", message: `Model chose ${parsed.data.action}, which this strategy does not allow.` };
  }
  return { ok: true, action: parsed.data.action, rationale: parsed.data.rationale };
}

function trimResponse(body: unknown): Record<string, unknown> {
  const root = asRecord(body);
  if (!root) return { note: "non-object body" };
  const texts: string[] = [];
  for (const item of Array.isArray(root.output) ? root.output : []) {
    const entry = asRecord(item);
    if (entry?.type !== "message" || !Array.isArray(entry.content)) continue;
    for (const part of entry.content) {
      const content = asRecord(part);
      if (typeof content?.text === "string") texts.push(content.text.slice(0, 4000));
      if (typeof content?.refusal === "string") texts.push(`[refusal] ${content.refusal.slice(0, 1000)}`);
    }
  }
  return {
    id: typeof root.id === "string" ? root.id : null,
    status: typeof root.status === "string" ? root.status : null,
    model: typeof root.model === "string" ? root.model : null,
    incomplete_details: asRecord(root.incomplete_details),
    output_text: texts,
    usage: asRecord(root.usage),
  };
}

/** Decision client backed by the OpenAI Responses API with strict structured output. */
export function createOpenAiClient(options: OpenAiClientOptions): DecisionClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => new Date());
  const url = `${(options.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "")}/responses`;

  return {
    async decide(model, instructions, input, allowed = ALL_ACTIONS) {
      const startedAt = now().toISOString();
      const fail = (
        code: AiErrorCode,
        message: string,
        retryable: boolean,
        extra: { usage?: AiUsage | null; response?: Record<string, unknown> } = {},
      ): AiResult => ({
        ok: false,
        code,
        message,
        retryable,
        model,
        startedAt,
        finishedAt: now().toISOString(),
        usage: extra.usage ?? null,
        response: extra.response ?? {},
      });

      const requestBody: Record<string, unknown> = {
        model,
        instructions,
        input: JSON.stringify(input),
        text: {
          format: { type: "json_schema", name: "trading_decision", strict: true, schema: decisionJsonSchema(allowed) },
        },
        max_output_tokens: options.maxOutputTokens,
        store: false,
      };
      if (options.reasoningEffort) requestBody.reasoning = { effort: options.reasoningEffort };

      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "POST",
          cache: "no-store",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${options.apiKey}` },
          body: JSON.stringify(requestBody),
          signal: AbortSignal.timeout(options.timeoutMs),
        });
      } catch (error) {
        const name = error instanceof Error ? error.name : "";
        if (name === "TimeoutError" || name === "AbortError") {
          return fail("AI_TIMEOUT", `OpenAI did not answer within ${options.timeoutMs} ms.`, true);
        }
        return fail("AI_NETWORK_ERROR", "Network error while calling OpenAI.", true);
      }

      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }

      if (!response.ok) {
        // Only the machine-readable error code is kept; never headers or the key.
        const errorCode = asRecord(asRecord(body)?.error)?.code;
        const detail = typeof errorCode === "string" ? ` (${errorCode.slice(0, 80)})` : "";
        if (response.status === 401 || response.status === 403) {
          return fail("AI_AUTH_ERROR", `OpenAI rejected the credentials or model access (HTTP ${response.status})${detail}.`, false);
        }
        if (response.status === 429) {
          return fail("AI_RATE_LIMITED", `OpenAI rate limit or quota reached (HTTP 429)${detail}.`, true);
        }
        return fail("AI_HTTP_ERROR", `OpenAI answered HTTP ${response.status}${detail}.`, response.status >= 500);
      }

      const usage = parseUsage(asRecord(body)?.usage);
      const trimmed = trimResponse(body);
      const parsed = parseDecisionResponse(body, allowed);
      if (!parsed.ok) return fail(parsed.code, parsed.message, false, { usage, response: trimmed });

      return {
        ok: true,
        action: parsed.action,
        rationale: parsed.rationale,
        model,
        startedAt,
        finishedAt: now().toISOString(),
        usage,
        response: trimmed,
      };
    },
  };
}
