import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BitunixApiError, BitunixClient } from "../src/bitunix/client.js";
import { createMockFetch } from "./helpers.js";

describe("Bitunix GET rate-limit retries", () => {
  it("retries HTTP 200 code 10006 with 500/1500/3000 ms backoff", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const { fetchImpl } = createMockFetch(() => {
      calls += 1;
      if (calls < 3) {
        return new Response(JSON.stringify({ code: 10006, msg: "request too frequently", data: null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return [{ symbol: "SOLUSDT", markPrice: "140", lastPrice: "140", open: "138", last: "140", quoteVol: "1", baseVol: "1", high: "1", low: "1" }];
    });
    const client = new BitunixClient({
      baseUrl: "https://fapi.bitunix.com",
      fetchImpl,
      paceMs: 0,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const tickers = await client.getTickers(["SOLUSDT"]);
    assert.equal(tickers[0]?.symbol, "SOLUSDT");
    assert.equal(calls, 3);
    assert.deepEqual(sleeps, [500, 1500]);
  });

  it("retries HTTP 429 and stops after three retries", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const { fetchImpl } = createMockFetch(() => {
      calls += 1;
      return new Response(JSON.stringify({ code: 10006, msg: "request too frequently", data: null }), {
        status: 429,
        headers: { "Content-Type": "application/json" },
      });
    });
    const client = new BitunixClient({
      baseUrl: "https://fapi.bitunix.com",
      fetchImpl,
      paceMs: 0,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await assert.rejects(() => client.getKlines("SOLUSDT", "15m", 10), (error: unknown) => {
      assert.ok(error instanceof BitunixApiError);
      assert.equal(error.httpStatus, 429);
      return true;
    });
    assert.equal(calls, 4);
    assert.deepEqual(sleeps, [500, 1500, 3000]);
  });

  it("does not retry rate limits on POST requests", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const { fetchImpl } = createMockFetch(() => {
      calls += 1;
      return new Response(JSON.stringify({ code: 10006, msg: "request too frequently", data: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const client = new BitunixClient({
      baseUrl: "https://fapi.bitunix.com",
      apiKey: "k",
      apiSecret: "s",
      fetchImpl,
      paceMs: 0,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await assert.rejects(() => client.changeLeverage("SOLUSDT", 3), BitunixApiError);
    assert.equal(calls, 1);
    assert.deepEqual(sleeps, []);
  });
});
