import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BitunixApiError, BitunixClient } from "../src/bitunix/client.js";
import { defaultPolicyPath, loadConfig } from "../src/config.js";
import { logError, logInfo, redactSecrets } from "../src/logger.js";
import { errorResult, jsonResult } from "../src/mcp/result.js";
import { TradeRejectedError } from "../src/trading/engine.js";
import { bps, clamp, formatFixed, roundTo, startOfUtcDayMs, toNumber, toOptionalNumber } from "../src/util/numbers.js";
import { handleWorkerRequest } from "../src/worker.js";
import { createMockFetch, createTestEngine } from "./helpers.js";

describe("config, logger, result, and number utilities", () => {
  it("loads config from environment with defaults and trims trailing slashes", () => {
    const prevKey = process.env.BITUNIX_API_KEY;
    const prevBase = process.env.BITUNIX_BASE_URL;
    const prevPolicy = process.env.BITUNIX_POLICY_PATH;
    try {
      process.env.BITUNIX_API_KEY = "  key-123  ";
      process.env.BITUNIX_BASE_URL = "https://example.bitunix.test///";
      process.env.BITUNIX_POLICY_PATH = "   ";
      const cfg = loadConfig();
      assert.equal(cfg.apiKey, "key-123");
      assert.equal(cfg.baseUrl, "https://example.bitunix.test");
      assert.equal(cfg.policyPath, defaultPolicyPath());
    } finally {
      if (prevKey === undefined) delete process.env.BITUNIX_API_KEY;
      else process.env.BITUNIX_API_KEY = prevKey;
      if (prevBase === undefined) delete process.env.BITUNIX_BASE_URL;
      else process.env.BITUNIX_BASE_URL = prevBase;
      if (prevPolicy === undefined) delete process.env.BITUNIX_POLICY_PATH;
      else process.env.BITUNIX_POLICY_PATH = prevPolicy;
    }
  });

  it("redacts secrets in logger and MCP result helpers", () => {
    assert.equal(redactSecrets("token=abc123 key=abc123", ["abc123", ""]), "token=[REDACTED] key=[REDACTED]");
    logInfo("info msg secret-val", ["secret-val"]);
    logError("err msg", new Error("boom secret-val"), ["secret-val"]);
    logError("err str", "plain-err secret-val", ["secret-val"]);
    logError("err empty");

    const ok = jsonResult({ secret: "s3cr3t" }, false, ["s3cr3t"]);
    assert.equal(ok.isError, false);
    assert.doesNotMatch(ok.content[0].text, /s3cr3t/);

    const errFromObj = errorResult(new Error("failed s3cr3t"), ["s3cr3t"]);
    assert.equal(errFromObj.isError, true);
    assert.doesNotMatch(errFromObj.content[0].text, /s3cr3t/);

    const errFromStr = errorResult("raw s3cr3t", ["s3cr3t"]);
    assert.equal(errFromStr.isError, true);
    assert.match(errFromStr.content[0].text, /\[REDACTED\]/);
  });

  it("handles number parsing, clamping, rounding, bps, and UTC day start", () => {
    assert.equal(toNumber(42), 42);
    assert.equal(toNumber("12.5"), 12.5);
    assert.equal(toNumber("not-a-num", 7), 7);
    assert.equal(toOptionalNumber(""), undefined);
    assert.equal(toOptionalNumber(null), undefined);
    assert.equal(toOptionalNumber("3.14"), 3.14);
    assert.equal(toOptionalNumber("bad"), undefined);
    assert.equal(clamp(15, 0, 10), 10);
    assert.equal(roundTo(1.235, 2), 1.24);
    assert.equal(formatFixed(1.2, 3), "1.200");
    assert.equal(bps(1, 100), 100);
    assert.equal(bps(1, 0), 0);
    assert.equal(bps(Number.NaN, 100), 0);
    assert.equal(startOfUtcDayMs(Date.UTC(2026, 11, 23, 15, 30, 0)), Date.UTC(2026, 11, 23, 0, 0, 0));
  });
});

describe("BitunixClient error handling and endpoint methods", () => {
  it("throws when private endpoints are called without credentials", async () => {
    const { fetchImpl } = createMockFetch(() => ({}));
    const client = new BitunixClient({ baseUrl: "https://fapi.bitunix.com", fetchImpl });
    await assert.rejects(() => client.getAccount(), Error);
  });

  it("throws BitunixApiError on non-zero API code, HTTP error, and invalid JSON", async () => {
    const apiErrMock = createMockFetch(() =>
      new Response(JSON.stringify({ code: 10002, msg: "Invalid sign" }), { status: 200 }),
    );
    const client1 = new BitunixClient({ baseUrl: "https://fapi.bitunix.com", fetchImpl: apiErrMock.fetchImpl });
    await assert.rejects(() => client1.getTickers(), BitunixApiError);

    const httpErrMock = createMockFetch(() => new Response("rate limited", { status: 429 }));
    const client2 = new BitunixClient({ baseUrl: "https://fapi.bitunix.com", fetchImpl: httpErrMock.fetchImpl });
    await assert.rejects(() => client2.getTickers(), BitunixApiError);

    const badJsonMock = createMockFetch(() => new Response("<html>oops</html>", { status: 200 }));
    const client3 = new BitunixClient({ baseUrl: "https://fapi.bitunix.com", fetchImpl: badJsonMock.fetchImpl });
    await assert.rejects(() => client3.getTickers(), BitunixApiError);
  });

  it("calls public and private client endpoints cleanly", async () => {
    const { fetchImpl, calls } = createMockFetch((req) => {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/depth")) return { bids: [["10", "1"]], asks: [["11", "1"]] };
      if (url.pathname.endsWith("/funding_rate/batch")) return [{ symbol: "SOLUSDT", fundingRate: "0.0001" }];
      if (url.pathname.endsWith("/kline")) return [];
      if (url.pathname.endsWith("/get_pending_orders")) return { orderList: [], total: 0 };
      if (url.pathname.endsWith("/change_position_mode")) return { ok: true };
      if (url.pathname.endsWith("/tpsl/position/place_order")) return { orderId: "tpsl-1" };
      return {};
    });

    const client = new BitunixClient({
      baseUrl: "https://fapi.bitunix.com",
      apiKey: "k",
      apiSecret: "s",
      fetchImpl,
      now: () => 1_700_000_000_000,
      nonceFactory: () => "0123456789abcdef0123456789abcdef",
    });

    await client.getDepth("SOLUSDT", 5);
    await client.getFundingRatesBatch();
    await client.getKlines("SOLUSDT", "15m", 10);
    await client.getPendingOrders("SOLUSDT");
    await client.changePositionMode("HEDGE");
    await client.placePositionTpsl({ symbol: "SOLUSDT", positionId: "pos-1", tpPrice: "150" });

    assert.equal(calls.length, 6);
  });
});

describe("TradingEngine full lifecycle and edge cases", () => {
  it("supports account/positions snapshots, live leverage, live hedge-pair, TP/SL, cancel, and close", async () => {
    const { engine, calls } = await createTestEngine({
      policy: { dryRun: false, preauthorizedTrading: true },
      handler: (req) => {
        const url = new URL(req.url);
        if (url.pathname.endsWith("/change_position_mode")) return { ok: true };
        if (url.pathname.endsWith("/tpsl/position/place_order")) return { orderId: "tpsl-99" };
        return undefined;
      },
    });

    const acct = await engine.getAccountSnapshot();
    assert.equal(acct.available, 500);

    const pos = await engine.getPositionsSnapshot("SOLUSDT");
    assert.equal(Array.isArray(pos.positions), true);

    const lev = await engine.setLeverageAndMarginMode({
      symbol: "SOLUSDT",
      leverage: 4,
      marginMode: "ISOLATED",
      positionMode: "HEDGE",
      source: "interactive",
    });
    assert.equal(lev.dryRun, false);

    const hedge = await engine.placeHedgePair({
      symbol: "SOLUSDT",
      orderType: "MARKET",
      leverage: 4,
      long: { qty: 1, slPrice: 132, tpPrice: 152 },
      short: { qty: 0.5, slPrice: 148, tpPrice: 128 },
      source: "interactive",
    });
    assert.equal(hedge.dryRun, false);

    const tpsl = await engine.setPositionTpsl({
      symbol: "SOLUSDT",
      positionId: "pos-1",
      tpPrice: 155,
      slPrice: 132,
      source: "interactive",
    });
    assert.equal(tpsl.dryRun, false);

    const cancel = await engine.cancelOrder({
      symbol: "SOLUSDT",
      orderId: "ord-1",
      source: "interactive",
    });
    assert.equal(cancel.dryRun, false);

    const close = await engine.closePosition({
      symbol: "SOLUSDT",
      positionId: "pos-1",
      source: "interactive",
    });
    assert.equal(close.dryRun, false);

    assert.ok(calls.some((c) => c.url.includes("/batch_order")));
    assert.ok(calls.some((c) => c.url.includes("/tpsl/")));
    assert.ok(calls.some((c) => c.url.includes("/cancel_orders")));
    assert.ok(calls.some((c) => c.url.includes("/flash_close_position")));
  });

  it("rejects invalid TP/SL, cancel, partial close, and non-HEDGE account mode", async () => {
    const { engine } = await createTestEngine({
      policy: { dryRun: true },
      handler: (req) => {
        const url = new URL(req.url);
        if (url.pathname.endsWith("/account") && !url.pathname.includes("change_")) {
          return [{ marginCoin: "USDT", available: "500", margin: "40", positionMode: "ONE_WAY" }];
        }
        return undefined;
      },
    });

    await assert.rejects(
      () =>
        engine.placeHedgePair({
          symbol: "SOLUSDT",
          orderType: "MARKET",
          leverage: 4,
          long: { qty: 1, slPrice: 132 },
          short: { qty: 0.5, slPrice: 148 },
          source: "interactive",
        }),
      TradeRejectedError,
    );

    await assert.rejects(
      () => engine.setPositionTpsl({ symbol: "SOLUSDT", positionId: "pos-1", source: "interactive" }),
      TradeRejectedError,
    );

    await assert.rejects(
      () => engine.setPositionTpsl({ symbol: "SOLUSDT", positionId: "pos-1", slPrice: 150, source: "interactive" }),
      TradeRejectedError,
    );

    await assert.rejects(
      () => engine.cancelOrder({ symbol: "SOLUSDT", source: "interactive" }),
      TradeRejectedError,
    );

    await assert.rejects(
      () => engine.closePosition({ symbol: "SOLUSDT", positionId: "missing-pos", source: "interactive" }),
      TradeRejectedError,
    );

    await assert.rejects(
      () => engine.closePosition({ symbol: "SOLUSDT", positionId: "pos-1", qty: 0, source: "interactive" }),
      TradeRejectedError,
    );

    const partial = await engine.closePosition({
      symbol: "SOLUSDT",
      positionId: "pos-1",
      qty: 0.5,
      source: "interactive",
    });
    assert.equal(partial.dryRun, true);
  });
});

describe("worker HTTP routing and KV persistence integration", () => {
  it("returns 404 for unknown routes and persists risk policy through POLICY_KV over /mcp", async () => {
    const kvData = new Map<string, string>();
    const env = {
      BITUNIX_API_KEY: "test-key",
      BITUNIX_API_SECRET: "test-secret",
      MCP_AUTH_TOKEN: "worker-integration-token",
      BITUNIX_BASE_URL: "https://fapi.bitunix.com",
      POLICY_KV: {
        async get(key: string) {
          return kvData.get(key) ?? null;
        },
        async put(key: string, value: string) {
          kvData.set(key, value);
        },
      },
    };

    const notFound = await handleWorkerRequest(new Request("https://example.test/unknown"), env);
    assert.equal(notFound.status, 404);

    const mcpPost = (body: unknown) =>
      handleWorkerRequest(
        new Request("https://example.test/mcp", {
          method: "POST",
          headers: {
            Authorization: "Bearer worker-integration-token",
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify(body),
        }),
        env,
      );

    const listResp = await mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    assert.equal(listResp.status, 200);
    const listText = await listResp.text();
    assert.match(listText, /bitunix_place_hedge_pair/);

    const setResp = await mcpPost({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "bitunix_set_risk_policy", arguments: { maxLeverage: 3 } },
    });
    assert.equal(setResp.status, 200);
    assert.match(await setResp.text(), /maxLeverage\\": 3/);
    assert.equal(kvData.size, 1);

    const getResp = await mcpPost({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "bitunix_get_risk_policy", arguments: {} },
    });
    assert.equal(getResp.status, 200);
    assert.match(await getResp.text(), /maxLeverage\\": 3/);
  });
});
