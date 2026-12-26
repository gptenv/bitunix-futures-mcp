import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AutotradeEngine, resetAutotradeEngineForTests } from "../src/autotrade/engine.js";
import { DEFAULT_AUTOTRADE_CONFIG } from "../src/autotrade/config.js";
import { feePlan, netProfitBps } from "../src/autotrade/fees.js";
import { MemoryAutotradeStore } from "../src/autotrade/store.js";
import { buildLeg, planStrategy, sizeLegQty } from "../src/autotrade/strategy.js";
import { armTriggersFromAnalysis, triggerFired } from "../src/autotrade/triggers.js";
import type { AnalyzedMarket } from "../src/autotrade/analyzer.js";
import { createMcpServer } from "../src/mcp/server.js";
import { DEFAULT_RISK_POLICY } from "../src/policy/schema.js";
import { evaluateAutotradeEntry, maxStopDistanceBps } from "../src/risk/guardrails.js";
import { startOfZonedDayMs } from "../src/util/numbers.js";
import { createTestEngine, SAMPLE_PAIR } from "./helpers.js";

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

async function makeEngine(options?: {
  available?: string;
  dryRun?: boolean;
  crossUnrealizedPNL?: string;
  pendingOrders?: boolean;
}) {
  resetAutotradeEngineForTests();
  const runtime = await createTestEngine({
    policy: { dryRun: options?.dryRun ?? true, preauthorizedTrading: true },
    handler: (req) => {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/account") && !url.pathname.includes("change_")) {
        return [
          {
            marginCoin: "USDT",
            available: options?.available ?? "500",
            frozen: "0",
            margin: "0",
            transfer: options?.available ?? "500",
            positionMode: "HEDGE",
            crossUnrealizedPNL: options?.crossUnrealizedPNL ?? "0",
            isolationUnrealizedPNL: "0",
            bonus: "0",
          },
        ];
      }
      if (options?.pendingOrders && url.pathname.endsWith("/get_pending_orders")) {
        return {
          orderList: [{ orderId: "ord-open", symbol: "SOLUSDT", qty: "0.1", side: "BUY" }],
          total: 1,
        };
      }
      if (url.pathname.endsWith("/trading_pairs")) return [SAMPLE_PAIR];
      if (url.pathname.endsWith("/tickers")) {
        return [
          {
            symbol: "SOLUSDT",
            markPrice: "140.00",
            lastPrice: "140.00",
            open: "138.00",
            last: "140.00",
            quoteVol: "25000000",
            baseVol: "180000",
            high: "145",
            low: "135",
          },
        ];
      }
      if (url.pathname.endsWith("/funding_rate/batch")) {
        return [
          {
            symbol: "SOLUSDT",
            fundingRate: "-0.0001",
            fundingInterval: 8,
            markPrice: "140",
            lastPrice: "140",
            indexPrice: "140",
            nextFundingTime: 1,
          },
        ];
      }
      if (url.pathname.endsWith("/depth")) {
        return {
          asks: [["140.02", "8"], ["140.10", "10"]],
          bids: [["139.98", "30"], ["139.90", "12"]],
        };
      }
      if (url.pathname.endsWith("/kline")) {
        return Array.from({ length: 60 }, (_, index) => {
          const close = 120 + index * 0.4;
          return {
            open: String(close - 0.2),
            high: String(close + 0.4),
            low: String(close - 0.5),
            close: String(close),
            quoteVol: "10000",
            baseVol: "80",
            time: 1_700_000_000_000 + index * 15 * 60 * 1000,
          };
        }).reverse();
      }
      if (url.pathname.endsWith("/get_pending_positions")) return [];
      return undefined;
    },
  });
  const store = new MemoryAutotradeStore();
  const autotrade = new AutotradeEngine({
    client: runtime.client,
    policies: runtime.store,
    engine: runtime.engine,
    store,
    now: () => 1_700_000_100_000,
  });
  return { ...runtime, policies: runtime.store, store, autotrade };
}

describe("fee-aware autotrade math and guardrails", () => {
  it("requires take-profit above round-trip fees, slippage, and min net profit", () => {
    const plan = feePlan({ preferMaker: true, slippageBps: 3, minNetProfitBps: 8 });
    assert.equal(plan.roundTripFeeBps, 8);
    assert.equal(plan.minTakeProfitBps, 19);
    assert.equal(netProfitBps(plan.minTakeProfitBps, plan), 8);
    assert.ok(plan.minTakeProfitBps > plan.roundTripFeeBps + plan.slippageBps);
  });

  it("sizes legs at minTradeVolume when the tiny margin target is smaller", () => {
    const qty = sizeLegQty({
      marginPerLegUsdt: 3,
      leverage: 3,
      price: 140,
      minTradeVolume: "0.1",
      basePrecision: 2,
    });
    assert.equal(qty, "0.1");
    const leg = buildLeg({
      market: market(),
      side: "LONG",
      config: DEFAULT_AUTOTRADE_CONFIG,
      leverage: 3,
    });
    assert.equal(leg.orderType, "LIMIT");
    assert.equal(leg.effect, "POST_ONLY");
    assert.ok(Number(leg.tpPrice) > leg.entryPrice);
    assert.ok(Number(leg.slPrice) < leg.entryPrice);
  });

  it("builds a balanced hedge pair when the book is two-sided", () => {
    const plan = planStrategy(
      [market({ imbalance: 0.02, longScore: 9, shortScore: 8, hedgeScore: 16, emaBias: "NEUTRAL", vwapBias: "NEUTRAL" })],
      { ...DEFAULT_AUTOTRADE_CONFIG, hedgeModeEnabled: true },
      3,
    );
    assert.equal(plan.kind, "HEDGE");
    assert.equal(plan.legs.length, 2);
    assert.deepEqual(plan.legs.map((leg) => leg.side).sort(), ["LONG", "SHORT"]);
  });

  it("refuses entries that would breach the 100 USDT reserve floor", () => {
    const result = evaluateAutotradeEntry({
      policy: DEFAULT_RISK_POLICY,
      config: DEFAULT_AUTOTRADE_CONFIG,
      leverage: 3,
      marginRequiredUsdt: 3,
      availableUsdt: 102,
      openLegs: 0,
      dailyPnlUsdt: 0,
      entryPrice: 140,
      slPrice: 138.5,
      side: "LONG",
      ordersInLastMinute: 0,
      symbolCoolingDown: false,
    });
    assert.equal(result.ok, false);
    assert.match(result.reasons.join(" "), /reserve floor/);
  });

  it("treats negative cross unrealized PnL as reducing effective available collateral", async () => {
    const { autotrade } = await makeEngine({ available: "150", crossUnrealizedPNL: "-60" });
    await autotrade.stop();
    const tick = await autotrade.tick();
    assert.equal(tick.actions.length, 0);
    assert.match(tick.skipped.join(" "), /[Rr]eserve floor/);
    await autotrade.stop();
  });

  it("rejects stop-loss distance beyond 40% of theoretical liquidation distance", () => {
    const maxSl = maxStopDistanceBps(3);
    assert.ok(maxSl < (10_000 / 3) * 0.4 + 1e-6);
    const result = evaluateAutotradeEntry({
      policy: DEFAULT_RISK_POLICY,
      config: DEFAULT_AUTOTRADE_CONFIG,
      leverage: 3,
      marginRequiredUsdt: 3,
      availableUsdt: 500,
      openLegs: 0,
      dailyPnlUsdt: 0,
      entryPrice: 100,
      slPrice: 80,
      side: "LONG",
      ordersInLastMinute: 0,
      symbolCoolingDown: false,
    });
    assert.equal(result.ok, false);
    assert.match(result.reasons.join(" "), /liquidation distance/);
  });

  it("enforces the per-minute order cap and symbol cooldown", () => {
    const capped = evaluateAutotradeEntry({
      policy: DEFAULT_RISK_POLICY,
      config: DEFAULT_AUTOTRADE_CONFIG,
      leverage: 3,
      marginRequiredUsdt: 3,
      availableUsdt: 500,
      openLegs: 0,
      dailyPnlUsdt: 0,
      entryPrice: 140,
      slPrice: 139.2,
      side: "LONG",
      ordersInLastMinute: 6,
      symbolCoolingDown: false,
    });
    assert.equal(capped.ok, false);
    const cooling = evaluateAutotradeEntry({
      policy: DEFAULT_RISK_POLICY,
      config: DEFAULT_AUTOTRADE_CONFIG,
      leverage: 3,
      marginRequiredUsdt: 3,
      availableUsdt: 500,
      openLegs: 0,
      dailyPnlUsdt: 0,
      entryPrice: 140,
      slPrice: 139.2,
      side: "LONG",
      ordersInLastMinute: 0,
      symbolCoolingDown: true,
    });
    assert.equal(cooling.ok, false);
  });

  it("computes America/Toronto and UTC day starts differently around the evening boundary", () => {
    const eveningUtc = Date.UTC(2026, 11, 23, 1, 0, 0); // 20:00 previous evening in Toronto (EST, UTC-5)
    const toronto = startOfZonedDayMs(eveningUtc, "America/Toronto");
    const utc = startOfZonedDayMs(eveningUtc, "UTC");
    assert.equal(utc, Date.UTC(2026, 11, 23));
    assert.equal(toronto, Date.UTC(2026, 11, 22, 5, 0, 0));
    assert.notEqual(toronto, utc);
  });

  it("uses America/Toronto vs UTC when requesting the daily-loss history window", async () => {
    const torontoRuntime = await createTestEngine({ policy: { dailyLossTimezone: "America/Toronto" } });
    await torontoRuntime.engine.accountRiskSnapshot();
    const torontoCall = torontoRuntime.calls.find((call) => call.url.includes("get_history_orders"));
    assert.ok(torontoCall);
    const torontoStart = Number(new URL(torontoCall.url).searchParams.get("startTime"));
    assert.equal(torontoStart, startOfZonedDayMs(Date.now(), "America/Toronto"));

    const utcRuntime = await createTestEngine({ policy: { dailyLossTimezone: "UTC" } });
    await utcRuntime.engine.accountRiskSnapshot();
    const utcCall = utcRuntime.calls.find((call) => call.url.includes("get_history_orders"));
    assert.ok(utcCall);
    const utcStart = Number(new URL(utcCall.url).searchParams.get("startTime"));
    assert.equal(utcStart, startOfZonedDayMs(Date.now(), "UTC"));
  });
});

describe("autotrade triggers and engine", () => {
  it("arms and fires price and imbalance triggers", () => {
    const armed = armTriggersFromAnalysis([market()], [], DEFAULT_AUTOTRADE_CONFIG, 400, 1);
    assert.ok(armed.some((trigger) => trigger.type === "PRICE_ABOVE"));
    assert.ok(armed.some((trigger) => trigger.type === "IMBALANCE_SPIKE"));
    const price = armed.find((trigger) => trigger.type === "PRICE_ABOVE");
    assert.ok(price);
    assert.equal(
      triggerFired(price, [{ symbol: "SOLUSDT", markPrice: 141, spreadBps: 2, imbalance: 0.22, atrBps: 28 }], [], 400),
      true,
    );
  });

  it("starts stopped and dry-run, ticks safely, and honors the kill switch", async () => {
    const { autotrade, store, calls } = await makeEngine();
    await autotrade.stop();
    const status = await autotrade.status();
    assert.equal(status.engineStatus, "STOPPED");
    assert.equal(status.mode, "dry_run");

    await assert.rejects(() => autotrade.start({ mode: "live" }), /confirmLive=true/);

    const tick = await autotrade.tick();
    assert.equal(tick.dryRun, true);
    assert.equal(
      calls.some((call) => call.url.includes("/trade/place_order")),
      false,
    );

    await assert.rejects(() => autotrade.configure({ dryRun: false }), /confirmLive=true/);

    await autotrade.start({ mode: "dry_run" });
    const stopped = await autotrade.stop({ cancelOpenOrders: false, closePositions: false });
    assert.equal(stopped.engineStatus, "STOPPED");
    const triggers = await store.listTriggers();
    assert.equal(triggers.every((trigger) => trigger.status !== "ACTIVE"), true);
    const saved = await store.loadConfig();
    assert.equal(saved.manuallyStopped, true);
  });

  it("stays stopped and dry-run on boot until bitunix_autotrade_start", async () => {
    const { autotrade, store, policies } = await makeEngine();
    await store.saveConfig({
      ...(await store.loadConfig()),
      engineStatus: "RUNNING",
      dryRun: false,
      manuallyStopped: false,
    });
    const status = await autotrade.status();
    assert.equal(status.engineStatus, "STOPPED");
    assert.equal(status.mode, "dry_run");
    const config = status.config as { extraScalpEnabled: boolean; manuallyStopped: boolean; dryRun: boolean };
    assert.equal(config.dryRun, true);
    assert.equal(config.manuallyStopped, false);
    const policy = await policies.load();
    assert.equal(policy.dryRun, true);
    const events = (status.recentEvents as Array<{ message: string }>).map((event) => event.message);
    assert.equal(
      events.some((message) => message.includes("Process start left autotrade stopped until bitunix_autotrade_start")),
      true,
    );
    assert.equal((await store.loadExtraScalpState()).lastMonitorAt, 0);

    await autotrade.start({ mode: "live", confirmLive: true });
    const started = Date.now();
    let lastMonitorAt = 0;
    while (Date.now() - started < 2000) {
      lastMonitorAt = (await store.loadExtraScalpState()).lastMonitorAt;
      if (lastMonitorAt > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(lastMonitorAt > 0);
    await autotrade.stop();
  });

  it("stays stopped across boot when bitunix_autotrade_stop set manuallyStopped", async () => {
    const first = await makeEngine();
    await first.autotrade.stop();
    const stopped = await first.store.loadConfig();
    assert.equal(stopped.manuallyStopped, true);
    assert.equal(stopped.engineStatus, "STOPPED");
    resetAutotradeEngineForTests();
    const restarted = new AutotradeEngine({
      client: first.client,
      policies: first.policies,
      engine: first.engine,
      store: first.store,
    });
    const status = await restarted.status();
    assert.equal(status.engineStatus, "STOPPED");
    assert.equal(status.mode, "dry_run");
    const config = status.config as { manuallyStopped: boolean };
    assert.equal(config.manuallyStopped, true);
    const events = (status.recentEvents as Array<{ message: string }>).map((event) => event.message);
    assert.equal(
      events.some((message) => message.includes("Process start left autotrade stopped until bitunix_autotrade_start")),
      true,
    );
    await restarted.stop();
  });

  it("reclaims a stale tick lock after 45 seconds instead of wedging", async () => {
    const { autotrade, store } = await makeEngine();
    await autotrade.stop();
    const held = await store.tryAcquireLock("tick", 1_700_000_100_000 - 46_000, 45_000);
    assert.equal(held.acquired, true);
    const blocked = await store.tryAcquireLock("tick", 1_700_000_100_000 - 10_000, 45_000);
    assert.equal(blocked.acquired, false);
    const tick = await autotrade.tick();
    assert.notEqual(tick.plan.reasons[0], "Tick already in progress");
    await autotrade.stop();
  });

  it("times out hung Bitunix fetches so the tick lock cannot stick forever", async () => {
    const { BitunixClient } = await import("../src/bitunix/client.js");
    const client = new BitunixClient({
      baseUrl: "https://fapi.bitunix.com",
      fetchImpl: (_input, init) =>
        new Promise((_, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error("missing abort signal"));
            return;
          }
          if (signal.aborted) {
            reject(signal.reason ?? new Error("aborted"));
            return;
          }
          signal.addEventListener("abort", () => {
            reject(signal.reason ?? new Error("aborted"));
          });
        }),
    });
    const started = Date.now();
    await assert.rejects(() => client.getTickers(["SOLUSDT"]), /timed out after 15000 ms/);
    assert.ok(Date.now() - started >= 14_000);
    assert.ok(Date.now() - started < 20_000);
  });

  it("kill switch can cancel open orders and close positions", async () => {
    const { autotrade, calls } = await makeEngine({ pendingOrders: true });
    await autotrade.start({ mode: "dry_run" });
    const stopped = await autotrade.stop({ cancelOpenOrders: true, closePositions: true });
    assert.equal(stopped.engineStatus, "STOPPED");
    assert.ok(Array.isArray(stopped.actions));
    assert.equal((stopped.actions as unknown[]).length >= 1, true);
    assert.equal(
      calls.some((call) => call.url.includes("/trade/place_order")),
      false,
    );
  });

  it("exposes and runs all 6 new MCP tools", async () => {
    const runtime = await makeEngine();
    const server = createMcpServer({
      client: runtime.client,
      policies: runtime.policies,
      engine: runtime.engine,
      autotrade: runtime.autotrade,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "autotrade-test", version: "1.0.0" });
    await client.connect(clientTransport);

    await runtime.autotrade.stop();
    const status = await client.callTool({ name: "bitunix_autotrade_status", arguments: {} });
    const statusText = status.content[0] && "text" in status.content[0] ? status.content[0].text : "";
    assert.match(statusText, /"engineStatus": "STOPPED"/);
    assert.doesNotMatch(statusText, /test-secret/);

    const configured = await client.callTool({
      name: "bitunix_autotrade_configure",
      arguments: { minNetProfitBps: 10, dailyLossTimezone: "UTC" },
    });
    const configuredText = configured.content[0] && "text" in configured.content[0] ? configured.content[0].text : "";
    assert.match(configuredText, /"minNetProfitBps": 10/);

    const started = await client.callTool({
      name: "bitunix_autotrade_start",
      arguments: { mode: "dry_run" },
    });
    const startedText = started.content[0] && "text" in started.content[0] ? started.content[0].text : "";
    assert.match(startedText, /RUNNING/);

    const triggers = await client.callTool({
      name: "bitunix_autotrade_triggers",
      arguments: {
        action: "create",
        trigger: { type: "PRICE_ABOVE", threshold: 150, symbol: "SOLUSDT", side: "LONG" },
      },
    });
    const triggerText = triggers.content[0] && "text" in triggers.content[0] ? triggers.content[0].text : "";
    assert.match(triggerText, /PRICE_ABOVE/);

    const tick = await client.callTool({ name: "bitunix_autotrade_tick", arguments: {} });
    const tickText = tick.content[0] && "text" in tick.content[0] ? tick.content[0].text : "";
    assert.match(tickText, /"plan"/);

    const stopped = await client.callTool({ name: "bitunix_autotrade_stop", arguments: {} });
    const stoppedText = stopped.content[0] && "text" in stopped.content[0] ? stopped.content[0].text : "";
    assert.match(stoppedText, /STOPPED/);

    await client.close();
    await server.close();
    await runtime.autotrade.stop();
    resetAutotradeEngineForTests();
  });
});
