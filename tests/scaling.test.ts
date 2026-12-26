import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DEFAULT_AUTOTRADE_CONFIG } from "../src/autotrade/config.js";
import { AutotradeEngine, resetAutotradeEngineForTests } from "../src/autotrade/engine.js";
import { MemoryAutotradeStore } from "../src/autotrade/store.js";
import {
  classifyTier,
  computeReserveFloor,
  computeScaling,
  marketFitsCapital,
} from "../src/autotrade/scaling.js";
import { planStrategy } from "../src/autotrade/strategy.js";
import type { AnalyzedMarket } from "../src/autotrade/analyzer.js";
import { createMcpServer } from "../src/mcp/server.js";
import { DEFAULT_RISK_POLICY } from "../src/policy/schema.js";
import { evaluateAutotradeEntry, maxStopDistanceBps } from "../src/risk/guardrails.js";
import { createTestEngine, SAMPLE_PAIR } from "./helpers.js";

function floorFor(user: number, equity: number, available = equity, positions: Array<{
  qty: number;
  price: number;
  margin: number;
  leverage: number;
}> = []) {
  return computeReserveFloor({
    userReserveFloorUsdt: user,
    equityUsdt: equity,
    availableUsdt: available,
    openMarginUsdt: positions.reduce((sum, row) => sum + row.margin, 0),
    leverage: 3,
    slBps: maxStopDistanceBps(3),
    slippageBps: 3,
    positions,
  });
}

function scalingFor(deployableHintEquity: number, userFloor = 0) {
  return computeScaling({
    policy: { ...DEFAULT_RISK_POLICY, minUnallocatedReserveUsdt: userFloor },
    config: DEFAULT_AUTOTRADE_CONFIG,
    equityUsdt: deployableHintEquity,
    availableUsdt: deployableHintEquity,
    openMarginUsdt: 0,
    positions: [],
  });
}

function market(overrides: Partial<AnalyzedMarket> = {}): AnalyzedMarket {
  return {
    symbol: "SOLUSDT",
    markPrice: 140,
    bestBid: 139.98,
    bestAsk: 140.02,
    spreadBps: 2.8,
    imbalance: 0.22,
    atrBps: 28,
    fundingRate8h: -0.0001,
    emaBias: "LONG",
    vwapBias: "LONG",
    quoteVolume24h: 25_000_000,
    minTradeVolume: "0.1",
    basePrecision: 2,
    quotePrecision: 2,
    longScore: 24,
    shortScore: 3,
    hedgeScore: 0,
    ...overrides,
  };
}

describe("dynamic reserve floor", () => {
  it("uses the hard minimum when the user floor is 0 and never returns 0 for positive equity", () => {
    for (const user of [0, 10, 100, 250]) {
      const flat = floorFor(user, 40);
      assert.ok(flat.hardMinReserveFloorUsdt > 0);
      assert.equal(flat.effectiveReserveFloorUsdt, Math.max(user, flat.hardMinReserveFloorUsdt));
      assert.equal(flat.deployableUsdt, Math.max(0, 40 - flat.effectiveReserveFloorUsdt));
    }
    const zero = floorFor(0, 40);
    assert.equal(zero.effectiveReserveFloorUsdt, zero.hardMinReserveFloorUsdt);
    const raised = floorFor(250, 400);
    assert.equal(raised.effectiveReserveFloorUsdt, 250);
  });

  it("raises the hard minimum when open positions need an anti-liquidation buffer", () => {
    const flat = floorFor(0, 80);
    const open = floorFor(0, 80, 50, [{ qty: 1, price: 140, margin: 40, leverage: 3 }]);
    assert.ok(open.hardMinReserveFloorUsdt > flat.hardMinReserveFloorUsdt);
    assert.ok(open.hardMinReserveFloorUsdt > 0);
  });

  it("keeps a 15-50 USDT flat account able to deploy capital above the hard minimum", () => {
    for (const equity of [15, 30, 50]) {
      const floor = floorFor(0, equity);
      assert.ok(floor.hardMinReserveFloorUsdt > 0);
      assert.ok(floor.deployableUsdt > 0);
      assert.ok(floor.hardMinReserveFloorUsdt < equity);
    }
  });
});

describe("dynamic strategy scaling", () => {
  it("classifies and scales every capital tier", () => {
    const cases: Array<{ equity: number; tier: string }> = [
      { equity: 0, tier: "INSUFFICIENT" },
      { equity: 10, tier: "MICRO" },
      { equity: 30, tier: "SMALL" },
      { equity: 150, tier: "MEDIUM" },
      { equity: 500, tier: "LARGE" },
    ];
    for (const row of cases) {
      const scaling = scalingFor(row.equity, 0);
      assert.equal(scaling.tier, row.tier);
      assert.equal(classifyTier(scaling.deployableUsdt), row.tier === "INSUFFICIENT" ? "INSUFFICIENT" : scaling.tier);
    }

    const micro = scalingFor(10, 0);
    assert.equal(micro.leverage, 2);
    assert.ok(micro.maxOpenLegs === 1 || micro.maxOpenLegs === 2);
    assert.equal(micro.maxOrdersPerMinute, 2);
    assert.equal(micro.symbolCooldownSec, 120);
    assert.ok(micro.minSignalScore >= 20);

    const small = scalingFor(30, 0);
    assert.ok(small.leverage >= 2 && small.leverage <= 3);
    assert.ok(small.maxOpenLegs >= 2 && small.maxOpenLegs <= 4);
    assert.ok(small.maxOrdersPerMinute >= 3 && small.maxOrdersPerMinute <= 4);
    assert.equal(small.symbolCooldownSec, 75);
    assert.ok(small.marginPerLegUsdt > 0);

    const medium = scalingFor(150, 0);
    assert.ok(medium.leverage >= 3 && medium.leverage <= 4);
    assert.ok(medium.maxOpenLegs >= 4 && medium.maxOpenLegs <= 6);
    assert.equal(medium.maxOrdersPerMinute, 5);
    assert.equal(medium.symbolCooldownSec, 60);
    assert.equal(medium.hedgeAllowed, true);

    const large = scalingFor(500, 0);
    assert.ok(large.maxOpenLegs >= 6 && large.maxOpenLegs <= 8);
    assert.equal(large.maxOrdersPerMinute, 6);
    assert.ok(large.marginPerLegUsdt <= DEFAULT_RISK_POLICY.maxMarginPerTradeUsdt);
  });

  it("skips symbols whose minTradeVolume cannot fit deployable capital", () => {
    const scaling = scalingFor(10, 0);
    const expensive = market({ symbol: "BTCUSDT", markPrice: 90_000, minTradeVolume: "0.01" });
    assert.equal(
      marketFitsCapital({
        market: expensive,
        leverage: scaling.leverage,
        deployableUsdt: scaling.deployableUsdt,
        maxMarginPerTradeUsdt: 100,
      }),
      false,
    );
    const plan = planStrategy(
      [expensive, market({ longScore: 24 })],
      { ...DEFAULT_AUTOTRADE_CONFIG, marginPerLegUsdt: scaling.marginPerLegUsdt, leverage: scaling.leverage },
      scaling.leverage,
      scaling,
    );
    assert.equal(plan.symbol, "SOLUSDT");
    assert.equal(plan.kind, "LONG");
  });

  it("keeps stop-loss distance inside liquidation and refuses reserve breaches", () => {
    const scaling = scalingFor(40, 0);
    const maxSl = maxStopDistanceBps(scaling.leverage);
    assert.ok(maxSl <= (10_000 / scaling.leverage) * 0.4 + 1e-9);
    const blocked = evaluateAutotradeEntry({
      policy: { ...DEFAULT_RISK_POLICY, minUnallocatedReserveUsdt: 0 },
      config: DEFAULT_AUTOTRADE_CONFIG,
      leverage: scaling.leverage,
      marginRequiredUsdt: scaling.deployableUsdt + 1,
      availableUsdt: 40,
      openLegs: 0,
      dailyPnlUsdt: 0,
      entryPrice: 140,
      slPrice: 138,
      side: "LONG",
      ordersInLastMinute: 0,
      symbolCoolingDown: false,
      equityUsdt: 40,
      effectiveReserveFloorUsdt: scaling.effectiveReserveFloorUsdt,
    });
    assert.equal(blocked.ok, false);
    assert.match(blocked.reasons.join(" "), /reserve floor/);
  });
});

describe("reserve floor tool sync", () => {
  it("syncs minUnallocatedReserveUsdt between autotrade configure and risk policy", async () => {
    resetAutotradeEngineForTests();
    const runtime = await createTestEngine({
      handler: (req) => {
        const url = new URL(req.url);
        if (url.pathname.endsWith("/trading_pairs")) return [SAMPLE_PAIR];
        if (url.pathname.endsWith("/tickers")) {
          return [{
            symbol: "SOLUSDT",
            markPrice: "140.00",
            lastPrice: "140.00",
            open: "138.00",
            last: "140.00",
            quoteVol: "25000000",
            baseVol: "180000",
            high: "145",
            low: "135",
          }];
        }
        if (url.pathname.endsWith("/funding_rate/batch")) {
          return [{
            symbol: "SOLUSDT",
            fundingRate: "-0.0001",
            fundingInterval: 8,
            markPrice: "140",
            lastPrice: "140",
            indexPrice: "140",
            nextFundingTime: 1,
          }];
        }
        if (url.pathname.endsWith("/depth")) {
          return { asks: [["140.02", "8"]], bids: [["139.98", "30"]] };
        }
        if (url.pathname.endsWith("/kline")) {
          return Array.from({ length: 40 }, (_, index) => ({
            open: String(120 + index * 0.4),
            high: String(120.4 + index * 0.4),
            low: String(119.6 + index * 0.4),
            close: String(120.2 + index * 0.4),
            quoteVol: "10000",
            baseVol: "80",
            time: 1_700_000_000_000 + index * 15 * 60 * 1000,
          }));
        }
        if (url.pathname.endsWith("/get_pending_positions")) return [];
        if (url.pathname.endsWith("/get_history_orders")) return { orderList: [], total: 0 };
        return undefined;
      },
    });
    const autotrade = new AutotradeEngine({
      client: runtime.client,
      policies: runtime.store,
      engine: runtime.engine,
      store: new MemoryAutotradeStore(),
    });
    const server = createMcpServer({
      client: runtime.client,
      policies: runtime.store,
      engine: runtime.engine,
      autotrade,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "scaling-test", version: "1.0.0" });
    await client.connect(clientTransport);

    const configured = await client.callTool({
      name: "bitunix_autotrade_configure",
      arguments: { minUnallocatedReserveUsdt: 10, dynamicScaling: true },
    });
    const configuredText = configured.content[0] && "text" in configured.content[0] ? configured.content[0].text : "";
    assert.match(configuredText, /"minUnallocatedReserveUsdt": 10/);

    const policy = await client.callTool({ name: "bitunix_get_risk_policy", arguments: {} });
    const policyText = policy.content[0] && "text" in policy.content[0] ? policy.content[0].text : "";
    assert.match(policyText, /"minUnallocatedReserveUsdt": 10/);

    await client.callTool({
      name: "bitunix_set_risk_policy",
      arguments: { minUnallocatedReserveUsdt: 0 },
    });
    const status = await client.callTool({ name: "bitunix_autotrade_status", arguments: {} });
    const statusText = status.content[0] && "text" in status.content[0] ? status.content[0].text : "";
    assert.match(statusText, /"userReserveFloorUsdt": 0/);
    assert.match(statusText, /"hardMinReserveFloorUsdt":/);
    assert.match(statusText, /"tier":/);

    const tick = await client.callTool({ name: "bitunix_autotrade_tick", arguments: {} });
    const tickText = tick.content[0] && "text" in tick.content[0] ? tick.content[0].text : "";
    assert.match(tickText, /"scaling"/);
    assert.match(tickText, /"effectiveReserveFloorUsdt"/);

    await autotrade.stop();
    await client.close();
    await server.close();
    resetAutotradeEngineForTests();
  });
});
