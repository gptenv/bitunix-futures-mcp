import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildAuthHeaders,
  compactJson,
  serializeQueryParams,
  sha256Hex,
  signRequest,
} from "../src/bitunix/sign.js";
import { BitunixClient } from "../src/bitunix/client.js";
import { createMockFetch } from "./helpers.js";

describe("Bitunix double-SHA256 signing", () => {
  it("matches the official digest construction", async () => {
    const nonce = "123456";
    const timestamp = "20241120123045";
    const apiKey = "yourApiKey";
    const secretKey = "yourSecretKey";
    const queryParams = "id1uid200";
    const body = '{"uid":"2899","arr":[{"id":1,"name":"maple"},{"id":2,"name":"lily"}]}';
    const digest = await sha256Hex(nonce + timestamp + apiKey + queryParams + body);
    const sign = await sha256Hex(digest + secretKey);
    const result = await signRequest({ nonce, timestamp, apiKey, secretKey, queryParams, body });
    assert.equal(result.digest, digest);
    assert.equal(result.sign, sign);
  });

  it("sorts GET query params by ASCII key and concatenates key+value", () => {
    assert.equal(serializeQueryParams({ uid: 200, id: 1 }), "id1uid200");
    assert.equal(serializeQueryParams({ symbol: "BTCUSDT", marginCoin: "USDT" }), "marginCoinUSDTsymbolBTCUSDT");
  });

  it("signs a GET request with query params and never includes the secret in headers", async () => {
    const { fetchImpl, calls } = createMockFetch(() => [
      {
        marginCoin: "USDT",
        available: "1000",
        frozen: "0",
        margin: "0",
        transfer: "1000",
        positionMode: "HEDGE",
        crossUnrealizedPNL: "0",
        isolationUnrealizedPNL: "0",
        bonus: "0",
      },
    ]);
    const client = new BitunixClient({
      baseUrl: "https://fapi.bitunix.com",
      apiKey: "test-key",
      apiSecret: "super-secret-value",
      fetchImpl,
      paceMs: 0,
      now: () => 1_700_000_000_000,
      nonceFactory: () => "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });

    await client.getAccount("USDT");
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call);
    const expected = await signRequest({
      nonce: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      timestamp: "1700000000000",
      apiKey: "test-key",
      secretKey: "super-secret-value",
      queryParams: "marginCoinUSDT",
      body: "",
    });
    assert.equal(call.headers.sign, expected.sign);
    assert.equal(call.headers["api-key"], "test-key");
    assert.equal(call.headers.nonce, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    assert.equal(call.headers.timestamp, "1700000000000");
    assert.equal(call.headers.language ?? call.headers.Language, "en-US");
    assert.doesNotMatch(JSON.stringify(call.headers), /super-secret-value/);
    assert.match(call.url, /marginCoin=USDT/);
  });

  it("signs a POST request with a compact JSON body", async () => {
    const { fetchImpl, calls } = createMockFetch(() => ({ orderId: "1", clientId: "2" }));
    const client = new BitunixClient({
      baseUrl: "https://fapi.bitunix.com",
      apiKey: "test-key",
      apiSecret: "super-secret-value",
      fetchImpl,
      paceMs: 0,
      now: () => 1_700_000_000_000,
      nonceFactory: () => "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    });

    const body = {
      symbol: "BTCUSDT",
      side: "BUY",
      orderType: "LIMIT",
      qty: "0.5",
      price: "60000",
      tradeSide: "OPEN",
    };
    await client.placeOrder(body);
    const call = calls[0];
    assert.ok(call);
    const compact = compactJson(body);
    assert.equal(call.body, compact);
    assert.equal(compact.includes(" "), false);
    const expected = await signRequest({
      nonce: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      timestamp: "1700000000000",
      apiKey: "test-key",
      secretKey: "super-secret-value",
      queryParams: "",
      body: compact,
    });
    assert.equal(call.headers.sign, expected.sign);
  });

  it("builds auth headers with a 32-char hex nonce", async () => {
    const headers = await buildAuthHeaders({
      apiKey: "k",
      secretKey: "s",
      nonce: "0123456789abcdef0123456789abcdef",
      timestamp: "1",
    });
    assert.equal(headers.nonce?.length, 32);
    assert.equal(headers["Content-Type"], "application/json");
  });
});
