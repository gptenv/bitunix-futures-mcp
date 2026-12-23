import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BitunixApiError, BitunixClient } from "../src/bitunix/client.js";
import { TradeRejectedError } from "../src/trading/engine.js";
import { assertMaxTradeVolume, PrecisionError } from "../src/trading/precision.js";
import { createMockFetch, createTestEngine, SAMPLE_PAIR } from "./helpers.js";

describe("official Bitunix OpenAPI spec compliance", () => {
  it("normalizes single-object funding_rate response and exposes getPositionMode", async () => {
    const { fetchImpl, calls } = createMockFetch((req) => {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/funding_rate")) {
        return {
          symbol: "SOLUSDT",
          markPrice: "59.18",
          lastPrice: "59.17",
          indexPrice: "59.21",
          fundingRate: "0.007595",
          fundingInterval: 8,
          nextFundingTime: "1798041600000",
        };
      }
      if (url.pathname.endsWith("/account/position_mode")) {
        return { positionMode: "HEDGE" };
      }
      return {};
    });

    const client = new BitunixClient({
      baseUrl: "https://fapi.bitunix.com",
      apiKey: "k",
      apiSecret: "s",
      fetchImpl,
      now: () => 1_700_000_000_000,
      nonceFactory: () => "0123456789abcdef0123456789abcdef",
      paceMs: 0,
    });

    const funding = await client.getFundingRate("SOLUSDT");
    assert.equal(funding?.symbol, "SOLUSDT");
    assert.equal(funding?.fundingRate, "0.007595");

    const mode = await client.getPositionMode();
    assert.equal(mode.positionMode, "HEDGE");
    assert.equal(calls.length, 2);
  });

  it("attaches official Bitunix error hints on BitunixApiError", async () => {
    const { fetchImpl } = createMockFetch(() =>
      new Response(JSON.stringify({ code: 10011, msg: "Timestamp expired" }), { status: 200 }),
    );
    const client = new BitunixClient({ baseUrl: "https://fapi.bitunix.com", fetchImpl, paceMs: 0 });
    await assert.rejects(
      () => client.getTickers(),
      (err: unknown) => {
        assert.ok(err instanceof BitunixApiError);
        assert.equal(err.code, 10011);
        assert.match(err.hint ?? "", /60,000 ms/);
        assert.match(err.message, /60,000 ms/);
        return true;
      },
    );
  });

  it("sorts URL query parameters in ascending ASCII order to match signature", async () => {
    const { fetchImpl, calls } = createMockFetch(() => ({ orderList: [], total: 0 }));
    const client = new BitunixClient({
      baseUrl: "https://fapi.bitunix.com",
      apiKey: "k",
      apiSecret: "s",
      fetchImpl,
      now: () => 1_700_000_000_000,
      nonceFactory: () => "0123456789abcdef0123456789abcdef",
      paceMs: 0,
    });

    await client.getHistoryOrders({ symbol: "SOLUSDT", startTime: 1000, endTime: 2000, limit: 10 });
    const rawQuery = new URL(calls[0].url).search;
    assert.equal(rawQuery, "?endTime=2000&limit=10&startTime=1000&symbol=SOLUSDT");
  });

  it("enforces maxLimitOrderVolume, maxMarketOrderVolume, and isApiSupported", async () => {
    assert.throws(
      () => assertMaxTradeVolume("15000", "MARKET", { maxMarketOrderVolume: "10000" }),
      PrecisionError,
    );
    assert.doesNotThrow(() =>
      assertMaxTradeVolume("5000", "MARKET", { maxMarketOrderVolume: "10000" }),
    );

    const { engine } = await createTestEngine({
      handler: (req) => {
        const url = new URL(req.url);
        if (url.pathname.endsWith("/trading_pairs")) {
          return [{ ...SAMPLE_PAIR, isApiSupported: false }];
        }
        return undefined;
      },
    });

    await assert.rejects(
      () =>
        engine.placeOrder({
          symbol: "SOLUSDT",
          qty: 1,
          side: "BUY",
          tradeSide: "OPEN",
          orderType: "MARKET",
          slPrice: 130,
        }),
      /isApiSupported=false/,
    );
  });

  it("sets required effect=GTC on partial LIMIT close and omits reduceOnly in HEDGE mode", async () => {
    const { engine } = await createTestEngine({ policy: { dryRun: true } });
    const res = await engine.closePosition({
      positionId: "pos-1",
      qty: 0.5,
      orderType: "LIMIT",
      price: 145,
    });
    const payload = res.payload as Record<string, unknown>;
    assert.equal(payload.effect, "GTC");
    assert.equal(payload.side, "BUY");
    assert.equal(payload.tradeSide, "CLOSE");
    assert.equal("reduceOnly" in payload, false);
  });

  it("deducts negative crossUnrealizedPNL from effective available margin for reserve floor", async () => {
    const { engine } = await createTestEngine({
      policy: { dryRun: true, minUnallocatedReserveUsdt: 100 },
      handler: (req) => {
        const url = new URL(req.url);
        if (url.pathname.endsWith("/account") && !url.pathname.includes("change_")) {
          return [
            {
              marginCoin: "USDT",
              available: "160",
              frozen: "0",
              margin: "40",
              transfer: "100",
              positionMode: "HEDGE",
              crossUnrealizedPNL: "-50",
              isolationUnrealizedPNL: "0",
              bonus: "0",
            },
          ];
        }
        return undefined;
      },
    });

    // Effective available = 160 - 50 = 110; opening 1 SOL @ 140 with 4x needs 35 USDT -> leaves 75 < 100 reserve
    await assert.rejects(
      () =>
        engine.placeOrder({
          symbol: "SOLUSDT",
          qty: 1,
          side: "BUY",
          tradeSide: "OPEN",
          orderType: "MARKET",
          leverage: 4,
          slPrice: 132,
        }),
      TradeRejectedError,
    );
  });

  it("omits stopType for omitted TP/SL leg and validates TP side against avgOpenPrice", async () => {
    const { engine } = await createTestEngine({ policy: { dryRun: true } });
    const tpOnly = await engine.setPositionTpsl({
      symbol: "SOLUSDT",
      positionId: "pos-1",
      tpPrice: 155,
    });
    const payload = tpOnly.payload as Record<string, unknown>;
    assert.equal(payload.tpStopType, "MARK_PRICE");
    assert.equal("slStopType" in payload, false);

    // Inverted TP for LONG (avgOpenPrice is 138)
    await assert.rejects(
      () => engine.setPositionTpsl({ symbol: "SOLUSDT", positionId: "pos-1", tpPrice: 120 }),
      TradeRejectedError,
    );
  });
});
