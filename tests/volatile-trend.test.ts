import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AutotradeEngine, resetAutotradeEngineForTests } from "../src/autotrade/engine.js";
import { DEFAULT_AUTOTRADE_CONFIG } from "../src/autotrade/config.js";
import type { AnalyzedMarket } from "../src/autotrade/analyzer.js";
import { computeScaling } from "../src/autotrade/scaling.js";
import { MemoryAutotradeStore } from "../src/autotrade/store.js";
import {
  candidateFitsVolatileTrend,
  classifyVolatileTrendClose,
  computeVolatileTrendPlan,
  computeVolatileTrendTriggers,
  directionalVolatileTrendSide,
  occupiedSymbolSet,
  passesVolatileTrendVolume,
  rankVolatileTrendCandidates,
  scoreVolatileTrendCandidate,
} from "../src/autotrade/volatile-trend.js";
import { DEFAULT_RISK_POLICY } from "../src/policy/schema.js";
import { createTestEngine, SAMPLE_PAIR } from "./helpers.js";

function scalingFor(equity: number, userFloor = 0, openMarginUsdt = 0) {
  return computeScaling({
    policy: { ...DEFAULT_RISK_POLICY, minUnallocatedReserveUsdt: userFloor },
    config: DEFAULT_AUTOTRADE_CONFIG,
    equityUsdt: equity,
    availableUsdt: Math.max(0, equity - openMarginUsdt),
    openMarginUsdt,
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
    atrBps: 48,
    fundingRate8h: -0.0001,
    emaBias: "LONG",
    vwapBias: "LONG",
    quoteVolume24h: 25_000_000,
    minTradeVolume: "0.1",
    basePrecision: 2,
    quotePrecision: 2,
    longScore: 24,
    shortScore: 6,
    hedgeScore: 0,
    ...overrides,
  };
}

async function makeTrendEngine(options?: { markPrice?: string; positions?: unknown[]; volume?: string }) {
  resetAutotradeEngineForTests();
  const runtime = await createTestEngine({
    policy: { dryRun: true, preauthorizedTrading: true, minUnallocatedReserveUsdt: 0 },
    handler: (req) => {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/account") && !url.pathname.includes("change_")) {
        return [{
          marginCoin: "USDT",
          available: "40",
          frozen: "0",
          margin: "0",
          transfer: "40",
          positionMode: "HEDGE",
          crossUnrealizedPNL: "0",
          isolationUnrealizedPNL: "0",
          bonus: "0",
        }];
      }
      if (url.pathname.endsWith("/trading_pairs")) {
        return [
          SAMPLE_PAIR,
          { ...SAMPLE_PAIR, symbol: "XRPUSDT", base: "XRP", minTradeVolume: "1", quotePrecision: 4, basePrecision: 1 },
          { ...SAMPLE_PAIR, symbol: "BTCUSDT", base: "BTC", minTradeVolume: "0.001", maxLeverage: 50 },
        ];
      }
      if (url.pathname.endsWith("/tickers")) {
        const mark = options?.markPrice ?? "140.00";
        return [
          {
            symbol: "SOLUSDT",
            markPrice: mark,
            lastPrice: mark,
            open: mark,
            last: mark,
            quoteVol: options?.volume ?? "25000000",
            baseVol: "180000",
            high: mark,
            low: mark,
          },
          {
            symbol: "XRPUSDT",
            markPrice: "0.6200",
            lastPrice: "0.6200",
            open: "0.6000",
            last: "0.6200",
            quoteVol: "8000000",
            baseVol: "12000000",
            high: "0.63",
            low: "0.59",
          },
          {
            symbol: "BTCUSDT",
            markPrice: "90000",
            lastPrice: "90000",
            open: "90000",
            last: "90000",
            quoteVol: "90000000",
            baseVol: "1000",
            high: "91000",
            low: "89000",
          },
        ];
      }
      if (url.pathname.endsWith("/funding_rate/batch")) {
        return [
          { symbol: "SOLUSDT", fundingRate: "-0.0001", fundingInterval: 8, markPrice: "140", lastPrice: "140", indexPrice: "140", nextFundingTime: 1 },
          { symbol: "XRPUSDT", fundingRate: "-0.0001", fundingInterval: 8, markPrice: "0.62", lastPrice: "0.62", indexPrice: "0.62", nextFundingTime: 1 },
          { symbol: "BTCUSDT", fundingRate: "0.0001", fundingInterval: 8, markPrice: "90000", lastPrice: "90000", indexPrice: "90000", nextFundingTime: 1 },
        ];
      }
      if (url.pathname.endsWith("/depth")) {
        const symbol = (url.searchParams.get("symbol") ?? "SOLUSDT").toUpperCase();
        if (symbol === "BTCUSDT") return { asks: [["90010", "2"]], bids: [["89990", "2"]] };
        if (symbol === "XRPUSDT") return { asks: [["0.6202", "800"]], bids: [["0.6198", "2400"]] };
        return { asks: [["140.02", "8"], ["140.10", "10"]], bids: [["139.98", "30"], ["139.90", "12"]] };
      }
      if (url.pathname.endsWith("/kline")) {
        return Array.from({ length: 60 }, (_, index) => {
          const close = 120 + index * 0.4;
          return {
            open: String(close - 0.2),
            high: String(close + 0.8),
            low: String(close - 0.9),
            close: String(close),
            quoteVol: "10000",
            baseVol: "80",
            time: 1_700_000_000_000 + index * 15 * 60 * 1000,
          };
        }).reverse();
      }
      if (url.pathname.endsWith("/get_pending_positions")) return options?.positions ?? [];
      if (url.pathname.endsWith("/get_history_orders")) return { orderList: [], total: 0 };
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
  return { ...runtime, store, autotrade };
}

describe("volatile trend selection and pricing", () => {
  it("keeps only markets at or above the 300K volume floor", () => {
    assert.equal(passesVolatileTrendVolume(299_999, 300_000), false);
    assert.equal(passesVolatileTrendVolume(300_000, 300_000), true);
    const ranked = rankVolatileTrendCandidates(
      [
        market({ symbol: "THINUSDT", quoteVolume24h: 250_000 }),
        market({ symbol: "SOLUSDT", quoteVolume24h: 300_000 }),
      ],
      [],
      300_000,
    );
    assert.deepEqual(ranked.map((row) => row.market.symbol), ["SOLUSDT"]);
  });

  it("excludes every occupied symbol across strategies", () => {
    const occupied = occupiedSymbolSet(["BTCUSDT", { symbol: "SOLUSDT" }, { symbol: "XRPUSDT" }]);
    const ranked = rankVolatileTrendCandidates(
      [
        market({ symbol: "BTCUSDT", longScore: 30 }),
        market({ symbol: "SOLUSDT", longScore: 28 }),
        market({ symbol: "DOGEUSDT", longScore: 22, quoteVolume24h: 4_000_000 }),
      ],
      occupied,
      300_000,
    );
    assert.deepEqual(ranked.map((row) => row.market.symbol), ["DOGEUSDT"]);
  });

  it("picks LONG or SHORT from the stronger trend and order-book signal", () => {
    const longMarket = market({ longScore: 26, shortScore: 4, imbalance: 0.3, emaBias: "LONG" });
    const shortMarket = market({
      symbol: "XRPUSDT",
      longScore: 3,
      shortScore: 25,
      imbalance: -0.28,
      emaBias: "SHORT",
      vwapBias: "SHORT",
    });
    assert.equal(directionalVolatileTrendSide(longMarket), "LONG");
    assert.equal(directionalVolatileTrendSide(shortMarket), "SHORT");
    assert.ok(scoreVolatileTrendCandidate(longMarket, "LONG") > scoreVolatileTrendCandidate(longMarket, "SHORT"));
    const ranked = rankVolatileTrendCandidates([longMarket, shortMarket], [], 300_000);
    assert.equal(ranked[0]?.side, "LONG");
    assert.equal(ranked.find((row) => row.market.symbol === "XRPUSDT")?.side, "SHORT");
  });

  it("prices +0.05 TP and -0.001 SL and clamps a sub-tick stop", () => {
    const wide = computeVolatileTrendTriggers({
      side: "LONG",
      entryPrice: 140,
      qty: 1,
      tpPnlUsdt: 0.05,
      slPnlUsdt: 0.001,
      quotePrecision: 2,
    });
    assert.equal(wide.tpPrice, "140.05");
    assert.equal(wide.slPrice, "139.99");
    assert.equal(wide.targetSlPnlUsdt, -0.001);
    assert.equal(wide.slClamped, true);
    assert.ok(wide.effectiveSlPnlUsdt < 0);

    const short = computeVolatileTrendTriggers({
      side: "SHORT",
      entryPrice: 140,
      qty: 0.2,
      tpPnlUsdt: 0.05,
      slPnlUsdt: 0.001,
      quotePrecision: 2,
    });
    assert.equal(short.tpPrice, "139.75");
    assert.equal(Number(short.slPrice) > 140, true);

    const exact = computeVolatileTrendTriggers({
      side: "LONG",
      entryPrice: 100,
      qty: 10,
      tpPnlUsdt: 0.05,
      slPnlUsdt: 0.001,
      quotePrecision: 4,
    });
    assert.equal(exact.tpPrice, "100.0050");
    assert.equal(exact.slClamped, false);
    assert.equal(exact.targetSlPnlUsdt, -0.001);
  });

  it("classifies TP and SL closes from mark versus trigger prices", () => {
    assert.equal(
      classifyVolatileTrendClose({ side: "LONG", markPrice: 140.06, tpPrice: 140.05, slPrice: 139.99 }),
      "TP",
    );
    assert.equal(
      classifyVolatileTrendClose({ side: "SHORT", markPrice: 140.02, tpPrice: 139.75, slPrice: 140.01 }),
      "SL",
    );
  });
});

describe("volatile trend safety caps and engine rotation", () => {
  it("caps target count by tier, 55% utilization, reserve floor, and liquidation distance", () => {
    const insufficient = computeVolatileTrendPlan({
      config: DEFAULT_AUTOTRADE_CONFIG,
      policy: DEFAULT_RISK_POLICY,
      scaling: scalingFor(0),
      equityUsdt: 0,
      openMarginUsdt: 0,
    });
    assert.equal(insufficient.safeTargetPositions, 0);

    const micro = computeVolatileTrendPlan({
      config: DEFAULT_AUTOTRADE_CONFIG,
      policy: { ...DEFAULT_RISK_POLICY, minUnallocatedReserveUsdt: 0 },
      scaling: scalingFor(20, 0),
      equityUsdt: 20,
      openMarginUsdt: 0,
    });
    assert.ok(micro.safeTargetPositions >= 1 && micro.safeTargetPositions <= 2);
    assert.ok(micro.marginPerOrderUsdt >= 1.2 && micro.marginPerOrderUsdt <= 1.6);
    assert.ok(micro.leverage >= 2 && micro.leverage <= 3);
    assert.ok(1 / micro.leverage >= 0.15);

    const crowded = computeVolatileTrendPlan({
      config: DEFAULT_AUTOTRADE_CONFIG,
      policy: { ...DEFAULT_RISK_POLICY, minUnallocatedReserveUsdt: 0 },
      scaling: scalingFor(20, 0, 11),
      equityUsdt: 20,
      openMarginUsdt: 11,
    });
    assert.equal(crowded.safeTargetPositions, 0);

    const tightReserve = computeVolatileTrendPlan({
      config: DEFAULT_AUTOTRADE_CONFIG,
      policy: { ...DEFAULT_RISK_POLICY, minUnallocatedReserveUsdt: 20 },
      scaling: scalingFor(20, 20),
      equityUsdt: 20,
      openMarginUsdt: 0,
    });
    assert.equal(tightReserve.safeTargetPositions, 0);

    const unsafeLev = computeVolatileTrendPlan({
      config: { ...DEFAULT_AUTOTRADE_CONFIG, volatileTrendMaxLeverage: 5 },
      policy: { ...DEFAULT_RISK_POLICY, maxLeverage: 5 },
      scaling: scalingFor(200, 0),
      equityUsdt: 200,
      openMarginUsdt: 0,
    });
    assert.ok(unsafeLev.leverage <= 5);
    assert.ok(1 / unsafeLev.leverage >= 0.15);
  });

  it("skips a candidate whose minTradeVolume exceeds the safe order margin", () => {
    const expensive = market({ minTradeVolume: "10", markPrice: 140 });
    assert.equal(
      candidateFitsVolatileTrend({
        market: expensive,
        leverage: 3,
        marginPerOrderUsdt: 1.4,
        deployableUsdt: 4,
        maxMarginPerTradeUsdt: 100,
      }),
      false,
    );
    assert.equal(
      candidateFitsVolatileTrend({
        market: market({ minTradeVolume: "0.1" }),
        leverage: 3,
        marginPerOrderUsdt: 1.4,
        deployableUsdt: 8,
        maxMarginPerTradeUsdt: 100,
      }),
      true,
    );
  });

  it("replaces a closed volatile-trend position and leaves other strategies untouched", async () => {
    const { autotrade, store } = await makeTrendEngine({ markPrice: "140.20" });
    await autotrade.stop();
    await autotrade.configure({
      volatileTrendEnabled: true,
      volatileTrendMaxPositions: 1,
      volatileTrendMarginPerOrderUsdt: 1.4,
    });
    await store.saveVolatileTrendState({
      positions: [{
        positionId: "vt-win",
        clientId: "c-win",
        symbol: "SOLUSDT",
        side: "LONG",
        entryPrice: 140,
        qty: 1,
        marginUsdt: 1.4,
        openedAt: 1,
        tpPrice: 140.05,
        slPrice: 139.99,
        targetTpPnlUsdt: 0.05,
        targetSlPnlUsdt: -0.001,
        effectiveSlPnlUsdt: -0.01,
        simulated: true,
      }],
      closesCount: 0,
      tpClosesCount: 0,
      slClosesCount: 0,
      realizedPnlUsdt: 0,
      lastMonitorAt: 0,
    });
    await store.saveExtraScalpState({
      positions: [{
        positionId: "extra-keep",
        clientId: "c-keep",
        symbol: "XRPUSDT",
        side: "LONG",
        entryPrice: 0.62,
        qty: 10,
        marginUsdt: 2,
        openedAt: 1,
        feeRate: 0.0006,
        simulated: true,
      }],
      closesCount: 0,
      realizedNetProfitUsdt: 0,
      lastMonitorAt: 0,
    });
    await autotrade.start({ mode: "dry_run" });
    let result = await autotrade.monitorVolatileTrend();
    if (Array.isArray(result.skipped) && (result.skipped as string[]).includes("non-overlapping volatile trend monitor")) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      result = await autotrade.monitorVolatileTrend();
    }
    const state = await store.loadVolatileTrendState();
    const extra = await store.loadExtraScalpState();
    assert.equal(state.positions.some((row) => row.positionId === "vt-win"), false);
    assert.equal(state.closesCount, 1);
    assert.equal(state.tpClosesCount, 1);
    assert.equal(extra.positions.some((row) => row.positionId === "extra-keep"), true);
    assert.equal(state.positions.every((row) => row.symbol.toUpperCase() !== "XRPUSDT"), true);
    assert.equal(typeof state.lastCycleSummary, "string");
    await autotrade.stop();
  });

  it("persists volatileTrend settings and exposes them in status", async () => {
    const { autotrade } = await makeTrendEngine();
    await autotrade.stop();
    await autotrade.configure({
      volatileTrendEnabled: true,
      volatileTrendMinVolume24hUsdt: 300_000,
      volatileTrendTpPnlUsdt: 0.05,
      volatileTrendSlPnlUsdt: 0.001,
      volatileTrendMaxPositions: 2,
      volatileTrendMarginPerOrderUsdt: 1.5,
      volatileTrendMaxLeverage: 3,
    });
    await autotrade.start({ mode: "dry_run" });
    const status = await autotrade.status();
    const config = status.config as Record<string, unknown>;
    assert.equal(config.volatileTrendMinVolume24hUsdt, 300_000);
    assert.equal(config.volatileTrendTpPnlUsdt, 0.05);
    assert.equal(config.volatileTrendSlPnlUsdt, 0.001);
    const trend = status.volatileTrend as Record<string, unknown>;
    assert.equal((trend.config as Record<string, unknown>).volatileTrendMaxPositions, 2);
    assert.equal(typeof trend.safeTargetPositions, "number");
    assert.equal(typeof trend.lastMonitorAt, "number");
    await autotrade.stop();
  });
});
