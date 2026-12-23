import { AutotradeEngine } from "../src/autotrade/engine.js";
import { MemoryAutotradeStore } from "../src/autotrade/store.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp/server.js";
import { createTestEngine } from "./helpers.js";

function makeKlines(count: number, startPrice: number, step: number) {
  return Array.from({ length: count }, (_, idx) => {
    const open = startPrice + idx * step;
    const close = open + step * 0.8;
    const high = Math.max(open, close) + Math.abs(step) * 0.5 + 0.2;
    const low = Math.min(open, close) - Math.abs(step) * 0.5 - 0.2;
    return {
      open: open.toFixed(2),
      high: high.toFixed(2),
      low: low.toFixed(2),
      close: close.toFixed(2),
      quoteVol: "500000",
      baseVol: "3500",
      time: String(1_700_000_000_000 + idx * 900_000),
    };
  });
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  return first && "text" in first && typeof first.text === "string" ? first.text : "";
}

describe("MCP end-to-end integration across all 14 tools", () => {
  it("invokes all 14 tools cleanly and redacts secrets on error", async () => {
    const runtime = await createTestEngine({
      handler: (req) => {
        const url = new URL(req.url);
        if (url.pathname.endsWith("/funding_rate/batch")) {
          return [{ symbol: "SOLUSDT", fundingRate: "0.0001", markPrice: "140.00", lastPrice: "140.00" }];
        }
        if (url.pathname.endsWith("/depth")) {
          return {
            bids: [["139.95", "200"], ["139.90", "300"]],
            asks: [["140.05", "180"], ["140.10", "250"]],
          };
        }
        if (url.pathname.endsWith("/kline")) {
          return makeKlines(60, 130, 0.15);
        }
        if (url.pathname.endsWith("/get_pending_orders")) {
          return { orderList: [{ orderId: "ord-1", symbol: "SOLUSDT", qty: "1", side: "BUY", status: "NEW" }], total: 1 };
        }
        if (url.pathname.endsWith("/tpsl/position/place_order")) {
          return { orderId: "tpsl-1" };
        }
        return undefined;
      },
    });

    const server = createMcpServer({
      client: runtime.client,
      policies: runtime.store,
      engine: runtime.engine,
      autotrade: new AutotradeEngine({
        client: runtime.client,
        policies: runtime.store,
        engine: runtime.engine,
        store: new MemoryAutotradeStore(),
      }),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "integration-client", version: "1.0.0" });
    await client.connect(clientTransport);

    // 1. bitunix_list_markets
    const markets = await client.callTool({ name: "bitunix_list_markets", arguments: { altcoinsOnly: true, limit: 10 } });
    assert.equal(markets.isError, false);
    assert.match(textOf(markets), /SOLUSDT/);

    // 2. bitunix_scan_futures
    const scan = await client.callTool({
      name: "bitunix_scan_futures",
      arguments: { altcoinsOnly: true, maxCandidates: 5, topN: 3, budgetUsdt: 380 },
    });
    assert.equal(scan.isError, false);
    assert.match(textOf(scan), /SOLUSDT/);

    // 3. bitunix_get_account
    const account = await client.callTool({ name: "bitunix_get_account", arguments: {} });
    assert.equal(account.isError, false);
    assert.match(textOf(account), /"available": 500/);

    // 4. bitunix_get_positions
    const positions = await client.callTool({ name: "bitunix_get_positions", arguments: { symbol: "SOLUSDT" } });
    assert.equal(positions.isError, false);
    assert.match(textOf(positions), /pos-1/);

    // 5. bitunix_get_open_orders
    const openOrders = await client.callTool({ name: "bitunix_get_open_orders", arguments: { symbol: "SOLUSDT" } });
    assert.equal(openOrders.isError, false);
    assert.match(textOf(openOrders), /ord-1/);

    // 6. bitunix_get_order_history
    const history = await client.callTool({ name: "bitunix_get_order_history", arguments: { symbol: "SOLUSDT", limit: 10 } });
    assert.equal(history.isError, false);
    assert.match(textOf(history), /h1/);

    // 7. bitunix_get_risk_policy
    const policy = await client.callTool({ name: "bitunix_get_risk_policy", arguments: {} });
    assert.equal(policy.isError, false);
    assert.match(textOf(policy), /"dryRun": true/);

    // 8. bitunix_set_risk_policy
    const updatedPolicy = await client.callTool({
      name: "bitunix_set_risk_policy",
      arguments: { maxLeverage: 4, minUnallocatedReserveUsdt: 120 },
    });
    assert.equal(updatedPolicy.isError, false);
    assert.match(textOf(updatedPolicy), /"maxLeverage": 4/);

    // 9. bitunix_set_leverage_and_margin_mode
    const lev = await client.callTool({
      name: "bitunix_set_leverage_and_margin_mode",
      arguments: { symbol: "SOLUSDT", leverage: 4, marginMode: "ISOLATED", source: "interactive" },
    });
    assert.equal(lev.isError, false, textOf(lev));
    assert.match(textOf(lev), /"dryRun": true/);

    // 10. bitunix_place_order (dry-run)
    const order = await client.callTool({
      name: "bitunix_place_order",
      arguments: {
        symbol: "SOLUSDT",
        side: "BUY",
        tradeSide: "OPEN",
        orderType: "MARKET",
        qty: 1,
        leverage: 4,
        slPrice: 132,
        tpPrice: 155,
        source: "interactive",
      },
    });
    assert.equal(order.isError, false, textOf(order));
    assert.match(textOf(order), /"dryRun": true/);

    // 11. bitunix_place_hedge_pair (dry-run)
    const hedge = await client.callTool({
      name: "bitunix_place_hedge_pair",
      arguments: {
        symbol: "SOLUSDT",
        leverage: 4,
        long: { orderType: "MARKET", qty: 1, slPrice: 132, tpPrice: 152 },
        short: { orderType: "MARKET", qty: 0.5, slPrice: 148, tpPrice: 128 },
        source: "interactive",
      },
    });
    assert.equal(hedge.isError, false, textOf(hedge));
    assert.match(textOf(hedge), /"dryRun": true/);

    // 12. bitunix_set_position_tpsl (dry-run)
    const tpsl = await client.callTool({
      name: "bitunix_set_position_tpsl",
      arguments: { symbol: "SOLUSDT", positionId: "pos-1", tpPrice: 155, slPrice: 132, source: "interactive" },
    });
    assert.equal(tpsl.isError, false, textOf(tpsl));
    assert.match(textOf(tpsl), /"dryRun": true/);

    // 13. bitunix_cancel_order (dry-run)
    const cancel = await client.callTool({
      name: "bitunix_cancel_order",
      arguments: { symbol: "SOLUSDT", orderId: "ord-1", source: "interactive" },
    });
    assert.equal(cancel.isError, false, textOf(cancel));
    assert.match(textOf(cancel), /"dryRun": true/);

    // 14. bitunix_close_position (dry-run)
    const close = await client.callTool({
      name: "bitunix_close_position",
      arguments: { symbol: "SOLUSDT", positionId: "pos-1", source: "interactive" },
    });
    assert.equal(close.isError, false, textOf(close));
    assert.match(textOf(close), /"dryRun": true/);

    // Error path: invalid leverage should return isError=true and never leak secret
    const rejected = await client.callTool({
      name: "bitunix_place_order",
      arguments: {
        symbol: "SOLUSDT",
        side: "BUY",
        tradeSide: "OPEN",
        orderType: "MARKET",
        qty: 1,
        leverage: 9,
        slPrice: 132,
        source: "interactive",
      },
    });
    assert.equal(rejected.isError, true);
    assert.doesNotMatch(textOf(rejected), /test-secret/);

    await client.close();
    await server.close();
  });
});
