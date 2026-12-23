import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TradeRejectedError } from "../src/trading/engine.js";
import { createTestEngine } from "./helpers.js";

describe("guarded trading engine", () => {
  it("dry-runs an opening order and does not hit live trade endpoints", async () => {
    const { engine, calls } = await createTestEngine({ policy: { dryRun: true } });
    const result = await engine.placeOrder({
      symbol: "SOLUSDT",
      qty: "1.239",
      side: "BUY",
      tradeSide: "OPEN",
      orderType: "MARKET",
      slPrice: "130.126",
      leverage: 5,
    });
    assert.equal(result.dryRun, true);
    assert.equal(result.executed, false);
    const payload = result.payload as { qty: string; slPrice: string };
    assert.equal(payload.qty, "1.23");
    assert.equal(payload.slPrice, "130.13");
    assert.equal(
      calls.some((call) => call.url.includes("/trade/place_order")),
      false,
    );
  });

  it("places a live order only after dryRun is disabled", async () => {
    const { engine, calls } = await createTestEngine({ policy: { dryRun: false } });
    const result = await engine.placeOrder({
      symbol: "SOLUSDT",
      qty: 1.2,
      side: "BUY",
      tradeSide: "OPEN",
      orderType: "MARKET",
      slPrice: 130,
      leverage: 4,
    });
    assert.equal(result.executed, true);
    assert.equal(
      calls.some((call) => call.url.includes("/trade/place_order") && call.method === "POST"),
      true,
    );
    const place = calls.find((call) => call.url.includes("/trade/place_order"));
    assert.ok(place?.body);
    assert.match(place.body, /"slPrice":"130"/);
    assert.doesNotMatch(JSON.stringify(place.headers), /test-secret/);
  });

  it("rejects automated orders unless preauthorizedTrading is enabled", async () => {
    const { engine } = await createTestEngine({
      policy: { dryRun: true, preauthorizedTrading: false },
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
          source: "automated",
        }),
      (error: unknown) => error instanceof TradeRejectedError && /preauthorizedTrading/.test(error.message),
    );
  });

  it("rejects opening orders that would breach the reserve floor", async () => {
    const { engine } = await createTestEngine({
      policy: { dryRun: true, minUnallocatedReserveUsdt: 480, maxMarginPerTradeUsdt: 100 },
    });
    await assert.rejects(
      () =>
        engine.placeOrder({
          symbol: "SOLUSDT",
          qty: 2,
          side: "BUY",
          tradeSide: "OPEN",
          orderType: "MARKET",
          slPrice: 130,
          leverage: 5,
        }),
      (error: unknown) => error instanceof TradeRejectedError && /reserve floor/.test(error.message),
    );
  });

  it("rejects missing or inverted stop-loss on opens", async () => {
    const { engine } = await createTestEngine({ policy: { dryRun: true } });
    await assert.rejects(
      () =>
        engine.placeOrder({
          symbol: "SOLUSDT",
          qty: 1,
          side: "BUY",
          tradeSide: "OPEN",
          orderType: "MARKET",
        }),
      TradeRejectedError,
    );
    await assert.rejects(
      () =>
        engine.placeOrder({
          symbol: "SOLUSDT",
          qty: 1,
          side: "BUY",
          tradeSide: "OPEN",
          orderType: "MARKET",
          slPrice: 150,
        }),
      TradeRejectedError,
    );
  });

  it("rejects leverage above the policy maximum", async () => {
    const { engine } = await createTestEngine({ policy: { dryRun: true, maxLeverage: 5 } });
    await assert.rejects(
      () =>
        engine.setLeverageAndMarginMode({
          symbol: "SOLUSDT",
          leverage: 8,
        }),
      (error: unknown) => error instanceof TradeRejectedError && /leverage/.test(error.message),
    );
  });

  it("validates hedge-pair combined margin and dry-runs the batch payload", async () => {
    const { engine, calls } = await createTestEngine({
      policy: { dryRun: true, maxTotalOpenMarginUsdt: 280, minUnallocatedReserveUsdt: 100 },
    });
    const result = await engine.placeHedgePair({
      symbol: "SOLUSDT",
      leverage: 5,
      long: { qty: 1, orderType: "MARKET", slPrice: 130, tpPrice: 150 },
      short: { qty: 1, orderType: "MARKET", slPrice: 150, tpPrice: 130 },
    });
    assert.equal(result.dryRun, true);
    const payload = result.payload as { orderList: Array<{ side: string; tradeSide: string }> };
    assert.equal(payload.orderList.length, 2);
    assert.equal(payload.orderList[0]?.side, "BUY");
    assert.equal(payload.orderList[1]?.side, "SELL");
    assert.equal(
      calls.some((call) => call.url.includes("/trade/batch_order")),
      false,
    );
  });

  it("blocks new opens when the daily loss circuit breaker is tripped", async () => {
    const { engine } = await createTestEngine({
      policy: { dryRun: true, maxDailyLossUsdt: 4 },
      handler: (req) => {
        const url = new URL(req.url);
        if (url.pathname.endsWith("/get_history_orders")) {
          return {
            orderList: [{ orderId: "h1", symbol: "SOLUSDT", qty: "1", side: "SELL", realizedPNL: "-10" }],
            total: 1,
          };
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
          leverage: 5,
        }),
      (error: unknown) => error instanceof TradeRejectedError && /circuit breaker/.test(error.message),
    );
  });

  it("allows emergency close while dry-run still simulates the write", async () => {
    const { engine, calls } = await createTestEngine({
      policy: { dryRun: true, maxDailyLossUsdt: 1 },
    });
    const result = await engine.closePosition({ positionId: "pos-1" });
    assert.equal(result.dryRun, true);
    assert.equal((result.payload as { positionId: string }).positionId, "pos-1");
    assert.equal(
      calls.some((call) => call.url.includes("/flash_close_position")),
      false,
    );
  });
});
