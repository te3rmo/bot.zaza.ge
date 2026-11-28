import { describe, expect, it } from "vitest";
import { createOpenAiClient, parseDecisionResponse, parseUsage } from "@/lib/ai/openai";
import { PROMPT_VERSION, SYSTEM_PROMPT, type DecisionInput } from "@/lib/ai/prompt";

function completed(text: string, extra: Record<string, unknown> = {}) {
  return {
    id: "resp_1",
    status: "completed",
    model: "test-model",
    output: [
      { type: "reasoning", summary: [] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
    ],
    usage: { input_tokens: 900, input_tokens_details: { cached_tokens: 100 }, output_tokens: 60, output_tokens_details: { reasoning_tokens: 20 }, total_tokens: 960 },
    ...extra,
  };
}

const input = { decision_time_utc: "2026-01-10T08:02:00.000Z" } as unknown as DecisionInput;

describe("parseDecisionResponse", () => {
  it("accepts exactly the action and a Georgian rationale", () => {
    expect(parseDecisionResponse(completed('{"action":"HOLD","rationale":"ტრენდი გაურკვეველია."}'))).toEqual({
      ok: true, action: "HOLD", rationale: "ტრენდი გაურკვეველია.",
    });
  });

  it("treats refusals, incomplete output and schema violations as failures", () => {
    const refusal = { status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }] };
    expect(parseDecisionResponse(refusal)).toMatchObject({ ok: false, code: "AI_REFUSAL" });
    expect(parseDecisionResponse({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] })).toMatchObject({ ok: false, code: "AI_INCOMPLETE" });
    expect(parseDecisionResponse(completed("not json"))).toMatchObject({ ok: false, code: "AI_INVALID_RESPONSE" });
    expect(parseDecisionResponse(completed('{"action":"SHORT","rationale":"x"}'))).toMatchObject({ ok: false, code: "AI_INVALID_RESPONSE" });
    expect(parseDecisionResponse(completed('{"action":"BUY","rationale":""}'))).toMatchObject({ ok: false, code: "AI_INVALID_RESPONSE" });
    expect(parseDecisionResponse(completed('{"action":"BUY","rationale":"x","size_usdt":5000}'))).toMatchObject({ ok: false, code: "AI_INVALID_RESPONSE" });
    expect(parseDecisionResponse({ status: "completed", output: [] })).toMatchObject({ ok: false, code: "AI_INVALID_RESPONSE" });
    expect(parseDecisionResponse(null)).toMatchObject({ ok: false, code: "AI_INVALID_RESPONSE" });
  });
});

describe("parseUsage", () => {
  it("reads reported usage and returns null when it is missing", () => {
    expect(parseUsage({ input_tokens: 10, output_tokens: 5 })).toEqual({ input_tokens: 10, cached_input_tokens: 0, output_tokens: 5, reasoning_tokens: 0, total_tokens: 15 });
    expect(parseUsage(undefined)).toBeNull();
    expect(parseUsage({ input_tokens: "10" })).toBeNull();
  });
});

describe("createOpenAiClient", () => {
  it("sends a strict structured-output request to the Responses API and never stores the key", async () => {
    let captured: { url: string; init: RequestInit } | null = null;
    const client = createOpenAiClient({
      apiKey: "sk-test-secret-value",
      timeoutMs: 1000,
      maxOutputTokens: 500,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        captured = { url: String(url), init: init ?? {} };
        return new Response(JSON.stringify(completed('{"action":"BUY","rationale":"აღმავალი ტრენდი."}')), { status: 200 });
      }) as typeof fetch,
    });

    const result = await client.decide("test-model", input);
    expect(result).toMatchObject({ ok: true, action: "BUY", model: "test-model" });
    expect(result.usage).toMatchObject({ input_tokens: 900, cached_input_tokens: 100, output_tokens: 60, reasoning_tokens: 20 });
    expect(JSON.stringify(result)).not.toContain("sk-test-secret-value");

    expect(captured!.url).toBe("https://api.openai.com/v1/responses");
    const body = JSON.parse(String(captured!.init.body)) as Record<string, unknown>;
    expect(body.model).toBe("test-model");
    expect(body.instructions).toBe(SYSTEM_PROMPT);
    expect(body.store).toBe(false);
    expect(body.text).toMatchObject({ format: { type: "json_schema", strict: true, schema: { additionalProperties: false, required: ["action", "rationale"] } } });
    expect(PROMPT_VERSION).toMatch(/v\d+$/);
    expect(SYSTEM_PROMPT).toContain("HOLD is the default");
  });

  it("maps timeouts and HTTP errors to failed results without leaking the key", async () => {
    const timeout = createOpenAiClient({
      apiKey: "sk-test-secret-value", timeoutMs: 20, maxOutputTokens: 500,
      fetchImpl: ((_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        })) as typeof fetch,
    });
    expect(await timeout.decide("test-model", input)).toMatchObject({ ok: false, code: "AI_TIMEOUT", retryable: true });

    const respond = (status: number, body: unknown) =>
      createOpenAiClient({
        apiKey: "sk-test-secret-value", timeoutMs: 1000, maxOutputTokens: 500,
        fetchImpl: (async () => new Response(JSON.stringify(body), { status })) as typeof fetch,
      }).decide("test-model", input);

    const auth = await respond(401, { error: { code: "invalid_api_key", message: "Incorrect API key provided: sk-test-secret-value" } });
    expect(auth).toMatchObject({ ok: false, code: "AI_AUTH_ERROR", retryable: false });
    expect(JSON.stringify(auth)).not.toContain("sk-test-secret-value");
    expect(await respond(429, { error: { code: "insufficient_quota" } })).toMatchObject({ ok: false, code: "AI_RATE_LIMITED", retryable: true });
    expect(await respond(503, {})).toMatchObject({ ok: false, code: "AI_HTTP_ERROR", retryable: true });
    expect(await respond(200, completed("{}"))).toMatchObject({ ok: false, code: "AI_INVALID_RESPONSE", usage: { input_tokens: 900 } });
  });
});
