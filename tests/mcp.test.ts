import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp/server.js";
import { MemoryAutotradeStore } from "../src/autotrade/store.js";
import { AutotradeEngine, resetAutotradeEngineForTests } from "../src/autotrade/engine.js";
import { createTestEngine } from "./helpers.js";

describe("MCP tool surface", () => {
  it("exposes the required tools with read-only annotations on market tools", async () => {
    resetAutotradeEngineForTests();
    const runtime = await createTestEngine();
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
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      "bitunix_cancel_order",
      "bitunix_close_position",
      "bitunix_get_account",
      "bitunix_get_open_orders",
      "bitunix_get_order_history",
      "bitunix_get_positions",
      "bitunix_get_risk_policy",
      "bitunix_list_markets",
      "bitunix_place_hedge_pair",
      "bitunix_place_order",
      "bitunix_scan_futures",
      "bitunix_set_leverage_and_margin_mode",
      "bitunix_set_position_tpsl",
      "bitunix_set_risk_policy",
      "bitunix_autotrade_configure",
      "bitunix_autotrade_start",
      "bitunix_autotrade_status",
      "bitunix_autotrade_stop",
      "bitunix_autotrade_tick",
      "bitunix_autotrade_triggers",
    ].sort());

    const listMarkets = listed.tools.find((tool) => tool.name === "bitunix_list_markets");
    const placeOrder = listed.tools.find((tool) => tool.name === "bitunix_place_order");
    assert.equal(listMarkets?.annotations?.readOnlyHint, true);
    assert.equal(placeOrder?.annotations?.destructiveHint, true);

    const policy = await client.callTool({ name: "bitunix_get_risk_policy", arguments: {} });
    const text = policy.content[0] && "text" in policy.content[0] ? policy.content[0].text : "";
    assert.match(text, /"dryRun": true/);
    assert.doesNotMatch(text, /test-secret/);

    await client.callTool({
      name: "bitunix_set_risk_policy",
      arguments: { dryRun: false, preauthorizedTrading: true, minUnallocatedReserveUsdt: 0 },
    });
    await client.callTool({
      name: "bitunix_set_risk_policy",
      arguments: { maxLeverage: 4 },
    });
    const merged = await client.callTool({ name: "bitunix_get_risk_policy", arguments: {} });
    const mergedText = merged.content[0] && "text" in merged.content[0] ? merged.content[0].text : "";
    assert.match(mergedText, /"dryRun": false/);
    assert.match(mergedText, /"preauthorizedTrading": true/);
    assert.match(mergedText, /"minUnallocatedReserveUsdt": 0/);
    assert.match(mergedText, /"maxLeverage": 4/);

    await client.close();
    await server.close();
  });
});
