import { describe, expect, it } from "vitest";
import { createOpenAiClient, parseDecisionResponse, parseUsage } from "@/lib/ai/openai";
import { createHash } from "node:crypto";
import { DIP_4H_PROMPT, PROMPT_VERSION, SYSTEM_PROMPT, TREND_1H_PROMPT, type DecisionInput } from "@/lib/ai/prompt";
import { STRATEGIES } from "@/lib/strategies";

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

    const result = await client.decide("test-model", SYSTEM_PROMPT, input);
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
    expect(await timeout.decide("test-model", SYSTEM_PROMPT, input)).toMatchObject({ ok: false, code: "AI_TIMEOUT", retryable: true });

    const respond = (status: number, body: unknown) =>
      createOpenAiClient({
        apiKey: "sk-test-secret-value", timeoutMs: 1000, maxOutputTokens: 500,
        fetchImpl: (async () => new Response(JSON.stringify(body), { status })) as typeof fetch,
      }).decide("test-model", SYSTEM_PROMPT, input);

    const auth = await respond(401, { error: { code: "invalid_api_key", message: "Incorrect API key provided: sk-test-secret-value" } });
    expect(auth).toMatchObject({ ok: false, code: "AI_AUTH_ERROR", retryable: false });
    expect(JSON.stringify(auth)).not.toContain("sk-test-secret-value");
    expect(await respond(429, { error: { code: "insufficient_quota" } })).toMatchObject({ ok: false, code: "AI_RATE_LIMITED", retryable: true });
    expect(await respond(503, {})).toMatchObject({ ok: false, code: "AI_HTTP_ERROR", retryable: true });
    expect(await respond(200, completed("{}"))).toMatchObject({ ok: false, code: "AI_INVALID_RESPONSE", usage: { input_tokens: 900 } });
  });
});

describe("strategy prompts", () => {
  it("the live 4-hour trend prompt is frozen under its version", () => {
    // A live experiment runs on this exact text. Changing it requires a NEW version
    // string (and a new experiment), never an edit in place.
    expect(PROMPT_VERSION).toBe("btc-4h-trend-v1");
    expect(createHash("sha256").update(SYSTEM_PROMPT).digest("hex")).toBe(
      "e732a2458bc29f7f6b286d3e808f805062b2d187735850bd68b2010811659535",
    );
  });

  it("the 1-hour prompt is the same policy with 1-hour field names only", () => {
    expect(TREND_1H_PROMPT).not.toMatch(/4-hour|\b4h\b|7d/);
    expect(TREND_1H_PROMPT).toContain("each completed 1-hour candle");
    expect(TREND_1H_PROMPT).toContain("change_pct.1h is below 2 x atr14_pct");
    expect(TREND_1H_PROMPT).toContain("change_pct.6h is positive");
    expect(TREND_1H_PROMPT).toContain("change_pct.6h and change_pct.24h are both negative");
    expect(TREND_1H_PROMPT.split("\n").length).toBe(SYSTEM_PROMPT.split("\n").length);
  });

  it("every preset has a unique key and version, an explicit HOLD default and a Georgian rationale", () => {
    expect(new Set(STRATEGIES.map((strategy) => strategy.key)).size).toBe(STRATEGIES.length);
    expect(new Set(STRATEGIES.map((strategy) => strategy.promptVersion)).size).toBe(STRATEGIES.length);
    for (const strategy of STRATEGIES) {
      if (strategy.allowedActions.includes("HOLD")) expect(strategy.systemPrompt).toContain("HOLD is the default");
      else expect(strategy.systemPrompt).toContain("There is no HOLD");
      expect(strategy.systemPrompt).toMatch(/[Ii]n Georgian/);
      expect(strategy.graceSeconds).toBeLessThan(strategy.intervalSeconds);
      // Every change_pct field the prompt mentions is actually sent.
      const mentioned = [...strategy.systemPrompt.matchAll(/change_pct\.(\w+)/g)].map((match) => match[1]);
      const sent = strategy.changes.map(([label]) => label);
      for (const name of mentioned) expect(sent).toContain(name);
    }
    expect(DIP_4H_PROMPT).toContain("mean reversion");
  });
});

describe("strategies without HOLD", () => {
  const noHold = STRATEGIES.filter((strategy) => !strategy.allowedActions.includes("HOLD"));

  it("there are three of them, all startable, on ETH 15-minute candles, with distinct prompts", () => {
    expect(noHold.map((strategy) => strategy.key)).toEqual(["eth-trend-15m-nh", "eth-dip-15m-nh", "eth-breakout-15m-nh"]);
    expect(new Set(noHold.map((strategy) => strategy.systemPrompt)).size).toBe(3);
    for (const strategy of noHold) {
      expect(strategy.retired).toBeUndefined();
      expect(strategy).toMatchObject({ symbol: "ETHUSDT", intervalSeconds: 900, durationSeconds: 7200 });
      expect(strategy.allowedActions).toEqual(["BUY", "SELL"]);
      expect(strategy.systemPrompt).toContain("Estimate P_up");
      expect(strategy.systemPrompt).toContain("ზრდის შანსი: NN%.");
      expect(strategy.systemPrompt).not.toMatch(/BTC|4-hour|\b4h\b|7d/);
    }
    // The HOLD-based ETH presets stay defined for running experiments but cannot be started.
    expect(STRATEGIES.filter((strategy) => strategy.retired).map((strategy) => strategy.key)).toEqual([
      "eth-trend-15m", "eth-dip-15m", "eth-breakout-15m",
    ]);
  });

  it("the request schema offers only BUY and SELL, and a HOLD answer is rejected", async () => {
    let body: Record<string, unknown> = {};
    const answer = (action: string) =>
      createOpenAiClient({
        apiKey: "sk-test", timeoutMs: 1000, maxOutputTokens: 500,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return new Response(JSON.stringify(completed(JSON.stringify({ action, rationale: "ზრდის შანსი: 55%. სატესტო." }))), { status: 200 });
        }) as typeof fetch,
      }).decide("test-model", noHold[0]!.systemPrompt, input, noHold[0]!.allowedActions);

    expect(await answer("BUY")).toMatchObject({ ok: true, action: "BUY" });
    expect(body.text).toMatchObject({ format: { strict: true, schema: { properties: { action: { enum: ["BUY", "SELL"] } } } } });
    expect(await answer("SELL")).toMatchObject({ ok: true, action: "SELL" });
    expect(await answer("HOLD")).toMatchObject({ ok: false, code: "AI_INVALID_RESPONSE", retryable: false });

    expect(parseDecisionResponse(completed('{"action":"HOLD","rationale":"x"}'))).toMatchObject({ ok: true, action: "HOLD" });
    expect(parseDecisionResponse(completed('{"action":"HOLD","rationale":"x"}'), ["BUY", "SELL"])).toMatchObject({ ok: false });
  });
});
