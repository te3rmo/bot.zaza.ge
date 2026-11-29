import type { AiResult, DecisionClient } from "@/lib/ai/openai";
import type { DecisionInput } from "@/lib/ai/prompt";
import type { Action } from "@/lib/trading/math";

export interface FakeAi extends DecisionClient {
  calls: number;
  lastInput: DecisionInput | null;
  lastInstructions: string | null;
  lastAllowed: readonly string[] | null;
  next: (model: string) => AiResult;
  /** Runs while the "model is thinking" (after the request, before the result). */
  during: (() => Promise<void>) | null;
}

const AT = "2026-01-10T08:02:05.000Z";

export function decision(action: Action, model = "test-model"): AiResult {
  return {
    ok: true,
    action,
    rationale: "სატესტო ახსნა.",
    model,
    startedAt: AT,
    finishedAt: AT,
    usage: { input_tokens: 1200, cached_input_tokens: 200, output_tokens: 80, reasoning_tokens: 0, total_tokens: 1280 },
    response: { id: "resp_test", status: "completed" },
  };
}

export function aiFailure(code: Extract<AiResult, { ok: false }>["code"], retryable: boolean, model = "test-model"): AiResult {
  return {
    ok: false,
    code,
    retryable,
    message: `simulated ${code}`,
    model,
    startedAt: AT,
    finishedAt: AT,
    usage: null,
    response: {},
  };
}

export function createFakeAi(action: Action = "HOLD"): FakeAi {
  const ai: FakeAi = {
    calls: 0,
    lastInput: null,
    lastInstructions: null,
    lastAllowed: null,
    next: (model) => decision(action, model),
    during: null,
    async decide(model, instructions, input, allowed) {
      ai.calls += 1;
      ai.lastInput = input;
      ai.lastInstructions = instructions;
      ai.lastAllowed = allowed ?? null;
      if (ai.during) await ai.during();
      return ai.next(model);
    },
  };
  return ai;
}
