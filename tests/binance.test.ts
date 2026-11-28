import { describe, expect, it } from "vitest";
import { createBinanceClient } from "@/lib/market/binance";
import { MarketDataError } from "@/lib/market/errors";

function client(handler: (url: string, init?: RequestInit) => Promise<Response> | Response) {
  return createBinanceClient({
    baseUrl: "https://data-api.binance.vision/",
    timeoutMs: 30,
    now: () => new Date("2026-01-10T08:02:10.000Z"),
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => handler(String(url), init)) as typeof fetch,
  });
}

async function failure(run: Promise<unknown>): Promise<MarketDataError> {
  try {
    await run;
  } catch (error) {
    if (error instanceof MarketDataError) return error;
    throw error;
  }
  throw new Error("expected a MarketDataError");
}

describe("Binance public market-data client", () => {
  it("requests an uncached BTCUSDT book ticker and timestamps it before the request", async () => {
    let seen: { url: string; init?: RequestInit } | null = null;
    const quote = await client((url, init) => {
      seen = { url, init };
      return Response.json({ symbol: "BTCUSDT", bidPrice: "100000.00000000", bidQty: "1", askPrice: "100010.00000000", askQty: "1" });
    }).fetchQuote();

    expect(quote).toEqual({ bid: "100000.00000000", ask: "100010.00000000", at: "2026-01-10T08:02:10.000Z" });
    expect(seen!.url).toBe("https://data-api.binance.vision/api/v3/ticker/bookTicker?symbol=BTCUSDT");
    expect(seen!.init?.cache).toBe("no-store");
    expect(new Headers(seen!.init?.headers).has("X-MBX-APIKEY")).toBe(false);
  });

  it("asks for 62 four-hour candles so the open one can be excluded", async () => {
    let url = "";
    await client((requested) => {
      url = requested;
      return Response.json([]);
    }).fetchKlines();
    expect(url).toBe("https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=4h&limit=62");
  });

  it("classifies region blocks, rate limits, server errors and timeouts", async () => {
    expect(await failure(client(() => new Response("", { status: 451 })).fetchQuote())).toMatchObject({ code: "MARKET_REGION_RESTRICTED", retryable: false });
    expect(await failure(client(() => new Response("", { status: 403 })).fetchQuote())).toMatchObject({ code: "MARKET_REGION_RESTRICTED" });
    expect(await failure(client(() => new Response("", { status: 429, headers: { "Retry-After": "7" } })).fetchKlines())).toMatchObject({ code: "MARKET_RATE_LIMITED", retryable: true });
    expect(await failure(client(() => new Response("", { status: 418 })).fetchKlines())).toMatchObject({ code: "MARKET_RATE_LIMITED", retryable: false });
    expect(await failure(client(() => new Response("", { status: 502 })).fetchKlines())).toMatchObject({ code: "MARKET_HTTP_ERROR", retryable: true });
    const hang = client((_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    }));
    expect(await failure(hang.fetchQuote())).toMatchObject({ code: "MARKET_TIMEOUT", retryable: true });
  });

  it("rejects malformed or crossed quotes", async () => {
    expect(await failure(client(() => Response.json({ symbol: "ETHUSDT", bidPrice: "1", askPrice: "2" })).fetchQuote())).toMatchObject({ code: "MARKET_INVALID_DATA" });
    expect(await failure(client(() => Response.json({ symbol: "BTCUSDT", bidPrice: "100", askPrice: "99" })).fetchQuote())).toMatchObject({ code: "MARKET_INVALID_DATA" });
    expect(await failure(client(() => Response.json({ symbol: "BTCUSDT", bidPrice: 100, askPrice: 101 })).fetchQuote())).toMatchObject({ code: "MARKET_INVALID_DATA" });
    expect(await failure(client(() => new Response("<html>", { status: 200 })).fetchQuote())).toMatchObject({ code: "MARKET_INVALID_DATA" });
  });
});
