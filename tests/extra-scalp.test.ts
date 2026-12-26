import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AutotradeEngine, resetAutotradeEngineForTests } from "../src/autotrade/engine.js";
import { DEFAULT_AUTOTRADE_CONFIG } from "../src/autotrade/config.js";
import {
  candidateFitsExtraScalp,
  computeExtraScalpPlan,
  estimateExtraScalpNetProfit,
  rankExtraScalpCandidates,
  resolveTakerFeeRate,
  selectIndividualExtraScalpCloses,
} from "../src/autotrade/extra-scalp.js";
import { computeScaling } from "../src/autotrade/scaling.js";
import { MemoryAutotradeStore } from "../src/autotrade/store.js";
import { armTriggersFromAnalysis } from "../src/autotrade/triggers.js";
import { DEFAULT_RISK_POLICY } from "../src/policy/schema.js";
import { createTestEngine, SAMPLE_PAIR } from "./helpers.js";

function scalingFor(equity: number, userFloor = 0) {
  return computeScaling({
    policy: { ...DEFAULT_RISK_POLICY, minUnallocatedReserveUsdt: userFloor },
    config: DEFAULT_AUTOTRADE_CONFIG,
    equityUsdt: equity,
    availableUsdt: equity,
    openMarginUsdt: 0,
    positions: [],
  });
}

async function makeExtraEngine(options?: { markPrice?: string; positions?: unknown[] }) {
  resetAutotradeEngineForTests();
  const runtime = await createTestEngine({
    policy: { dryRun: true, preauthorizedTrading: true, minUnallocatedReserveUsdt: 0 },
    handler: (req) => {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/account") && !url.pathname.includes("change_")) {
        return [{
          marginCoin: "USDT",
          available: "500",
          frozen: "0",
          margin: "0",
          transfer: "500",
          positionMode: "HEDGE",
          crossUnrealizedPNL: "0",
          isolationUnrealizedPNL: "0",
          bonus: "0",
        }];
      }
      if (url.pathname.endsWith("/trading_pairs")) {
        return [
          SAMPLE_PAIR,
          { ...SAMPLE_PAIR, symbol: "BTCUSDT", base: "BTC", minTradeVolume: "0.001", maxLeverage: 50 },
        ];
      }
      if (url.pathname.endsWith("/tickers")) {
        const symbol = url.searchParams.get("symbols")?.split(",")[0] ?? "SOLUSDT";
        const mark = symbol.toUpperCase().includes("BTC") ? "90000" : (options?.markPrice ?? "140.00");
        return [{
          symbol: symbol.toUpperCase().includes("BTC") ? "BTCUSDT" : "SOLUSDT",
          markPrice: mark,
          lastPrice: mark,
          open: mark,
          last: mark,
          quoteVol: "25000000",
          baseVol: "180000",
          high: mark,
          low: mark,
        }, {
          symbol: "BTCUSDT",
          markPrice: "90000",
          lastPrice: "90000",
          open: "90000",
          last: "90000",
          quoteVol: "90000000",
          baseVol: "1000",
          high: "91000",
          low: "89000",
        }];
      }
      if (url.pathname.endsWith("/funding_rate/batch")) {
        return [
          { symbol: "SOLUSDT", fundingRate: "-0.0001", fundingInterval: 8, markPrice: "140", lastPrice: "140", indexPrice: "140", nextFundingTime: 1 },
          { symbol: "BTCUSDT", fundingRate: "0.0001", fundingInterval: 8, markPrice: "90000", lastPrice: "90000", indexPrice: "90000", nextFundingTime: 1 },
        ];
      }
      if (url.pathname.endsWith("/depth")) {
        const symbol = url.searchParams.get("symbol") ?? "SOLUSDT";
        if (symbol.toUpperCase() === "BTCUSDT") {
          return { asks: [["90010", "2"]], bids: [["89990", "2"]] };
        }
        return { asks: [["140.02", "8"], ["140.10", "10"]], bids: [["139.98", "30"], ["139.90", "12"]] };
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

describe("extra scalp net profit and individual rotation", () => {
  it("computes estimated net profit after conservative round-trip fees", () => {
    const feeRate = resolveTakerFeeRate({});
    assert.equal(feeRate, 0.0006);
    assert.equal(resolveTakerFeeRate({ zeroFee: true }), 0);
    const mark = estimateExtraScalpNetProfit({
      side: "LONG",
      qty: 1,
      entryPrice: 140,
      markPrice: 142,
      feeRate,
    });
    assert.ok(Math.abs(mark.unrealizedPnlUsdt - 2) < 1e-9);
    assert.ok(mark.estimatedFeesUsdt > 0.16 && mark.estimatedFeesUsdt < 0.18);
    assert.ok(mark.estimatedNetProfitUsdt >= 0.1);
    const flat = estimateExtraScalpNetProfit({
      side: "LONG",
      qty: 1,
      entryPrice: 140,
      markPrice: 140.05,
      feeRate,
    });
    assert.ok(flat.estimatedNetProfitUsdt < 0.1);
  });

  it("selects only the individual extra positions that clear the net-profit threshold", () => {
    const winner = {
      positionId: "extra-win",
      ...estimateExtraScalpNetProfit({ side: "LONG", qty: 1, entryPrice: 140, markPrice: 142, feeRate: 0.0006 }),
    };
    const loser = {
      positionId: "extra-lose",
      ...estimateExtraScalpNetProfit({ side: "SHORT", qty: 1, entryPrice: 140, markPrice: 142, feeRate: 0.0006 }),
    };
    const selected = selectIndividualExtraScalpCloses([winner, loser], 0.1);
    assert.deepEqual(selected.map((row) => row.positionId), ["extra-win"]);
  });

  it("closes only the profitable extra position and opens one replacement", async () => {
    const { autotrade, store, calls } = await makeExtraEngine({ markPrice: "142.00" });
    await store.saveExtraScalpState({
      closesCount: 0,
      realizedNetProfitUsdt: 0,
      lastMonitorAt: 0,
      positions: [
        {
          positionId: "extra-win",
          clientId: "c-win",
          symbol: "SOLUSDT",
          side: "LONG",
          entryPrice: 140,
          qty: 1,
          marginUsdt: 20,
          openedAt: 1,
          feeRate: 0.0006,
          simulated: true,
        },
        {
          positionId: "extra-keep",
          clientId: "c-keep",
          symbol: "SOLUSDT",
          side: "SHORT",
          entryPrice: 140,
          qty: 1,
          marginUsdt: 20,
          openedAt: 1,
          feeRate: 0.0006,
          simulated: true,
        },
      ],
    });
    await autotrade.stop();
    await autotrade.configure({ extraScalpMaxPositions: 2, extraScalpMarginPerOrderUsdt: 8 });
    await autotrade.start({ mode: "dry_run" });
    let result = await autotrade.monitorExtraScalps();
    if (Array.isArray(result.skipped) && (result.skipped as string[]).includes("non-overlapping extra scalp monitor")) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      result = await autotrade.monitorExtraScalps();
    }
    const state = await store.loadExtraScalpState();
    assert.equal(state.positions.some((row) => row.positionId === "extra-keep"), true);
    assert.equal(state.positions.some((row) => row.positionId === "extra-win"), false);
    assert.equal(state.closesCount, 1);
    assert.equal(typeof state.lastCycleSummary, "string");
    assert.equal((state.lastCycleSummary ?? "").length > 0, true);
    assert.equal(state.positions.length >= 1, true);
    assert.equal(calls.some((call) => call.url.includes("flash_close") || call.url.includes("close_position")), false);
    await autotrade.stop();
  });

  it("never closes an unrelated manual BTCUSDT short", async () => {
    const { autotrade, store, calls } = await makeExtraEngine({
      markPrice: "140.00",
      positions: [{
        positionId: "manual-btc-short",
        symbol: "BTCUSDT",
        qty: "0.01",
        side: "SHORT",
        marginMode: "ISOLATION",
        positionMode: "HEDGE",
        leverage: 3,
        margin: "30",
        unrealizedPNL: "5",
        liqPrice: "120000",
        avgOpenPrice: "91000",
      }],
    });
    await store.saveExtraScalpState({
      closesCount: 0,
      realizedNetProfitUsdt: 0,
      lastMonitorAt: 0,
      positions: [],
    });
    await autotrade.stop();
    await autotrade.start({ mode: "dry_run" });
    let result = await autotrade.monitorExtraScalps();
    if (Array.isArray(result.skipped) && (result.skipped as string[]).includes("non-overlapping extra scalp monitor")) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      result = await autotrade.monitorExtraScalps();
    }
    assert.equal(((result.closed as unknown[]) ?? []).length, 0);
    assert.equal(
      calls.some((call) => call.body?.includes("manual-btc-short") || call.url.includes("manual-btc-short")),
      false,
    );
    const state = await store.loadExtraScalpState();
    assert.equal(state.positions.some((row) => row.positionId === "manual-btc-short"), false);
    await autotrade.stop();
  });
});

describe("extra scalp safety caps and trigger labels", () => {
  it("caps extra positions by tier, reserve floor, and liquidation distance", () => {
    const insufficient = computeExtraScalpPlan({
      config: DEFAULT_AUTOTRADE_CONFIG,
      policy: DEFAULT_RISK_POLICY,
      scaling: scalingFor(0),
      equityUsdt: 0,
      openMarginUsdt: 0,
    });
    assert.equal(insufficient.safeTargetPositions, 0);

    const micro = computeExtraScalpPlan({
      config: DEFAULT_AUTOTRADE_CONFIG,
      policy: { ...DEFAULT_RISK_POLICY, minUnallocatedReserveUsdt: 0 },
      scaling: scalingFor(30, 0),
      equityUsdt: 30,
      openMarginUsdt: 0,
    });
    assert.ok(micro.safeTargetPositions >= 1 && micro.safeTargetPositions <= 2);
    assert.ok(micro.leverage >= 2 && micro.leverage <= 3);
    assert.ok(micro.marginPerOrderUsdt > 0);

    const tightReserve = computeExtraScalpPlan({
      config: DEFAULT_AUTOTRADE_CONFIG,
      policy: { ...DEFAULT_RISK_POLICY, minUnallocatedReserveUsdt: 30 },
      scaling: scalingFor(30, 30),
      equityUsdt: 30,
      openMarginUsdt: 0,
    });
    assert.equal(tightReserve.safeTargetPositions, 0);
    assert.equal(scalingFor(30, 30).deployableUsdt, 0);
    assert.ok(1 / micro.leverage >= 0.15);

    const liveMicro = computeExtraScalpPlan({
      config: DEFAULT_AUTOTRADE_CONFIG,
      policy: { ...DEFAULT_RISK_POLICY, minUnallocatedReserveUsdt: 0 },
      scaling: { ...scalingFor(12, 0), tier: "MICRO", deployableUsdt: 6.94 },
      equityUsdt: 11.45,
      openMarginUsdt: 0,
    });
    assert.equal(liveMicro.safeTargetPositions, 2);
    assert.ok(liveMicro.marginPerOrderUsdt >= 1.5 && liveMicro.marginPerOrderUsdt <= 1.8);
    assert.ok(liveMicro.leverage <= 3);
  });

  it("skips oversized minTradeVolume pairs and keeps later ranked candidates eligible", () => {
    const oversized = {
      symbol: "BTCUSDT",
      markPrice: 90_000,
      bestBid: 89_990,
      bestAsk: 90_010,
      spreadBps: 2,
      imbalance: 0.2,
      atrBps: 20,
      fundingRate8h: 0,
      emaBias: "LONG" as const,
      vwapBias: "LONG" as const,
      quoteVolume24h: 90_000_000,
      minTradeVolume: "0.01",
      basePrecision: 3,
      quotePrecision: 1,
      longScore: 30,
      shortScore: 2,
      hedgeScore: 0,
    };
    const liquid = {
      ...oversized,
      symbol: "XRPUSDT",
      markPrice: 2,
      bestBid: 1.999,
      bestAsk: 2.001,
      minTradeVolume: "1",
      quoteVolume24h: 40_000_000,
      longScore: 22,
    };
    assert.equal(
      candidateFitsExtraScalp({
        market: oversized,
        leverage: 3,
        marginPerOrderUsdt: 1.8,
        deployableUsdt: 6.94,
        maxMarginPerTradeUsdt: 100,
      }),
      false,
    );
    assert.equal(
      candidateFitsExtraScalp({
        market: liquid,
        leverage: 3,
        marginPerOrderUsdt: 1.8,
        deployableUsdt: 6.94,
        maxMarginPerTradeUsdt: 100,
      }),
      true,
    );
    const ranked = rankExtraScalpCandidates([oversized, liquid], []);
    assert.equal(ranked[0]?.market.symbol, "BTCUSDT");
    assert.equal(ranked.some((row) => row.market.symbol === "XRPUSDT"), true);
  });

  it("labels counter-hedge triggers with the actual short position side", () => {
    const armed = armTriggersFromAnalysis(
      [],
      [{
        positionId: "btc-short",
        symbol: "BTCUSDT",
        qty: "0.01",
        side: "SHORT",
        marginMode: "ISOLATION",
        positionMode: "HEDGE",
        leverage: 3,
        margin: "30",
        unrealizedPNL: "0",
        liqPrice: "120000",
        avgOpenPrice: "90000",
      }],
      DEFAULT_AUTOTRADE_CONFIG,
      10,
      1,
    );
    const hedge = armed.find((trigger) => trigger.type === "DRAWDOWN_HEDGE");
    assert.ok(hedge);
    assert.match(hedge.note, /BTCUSDT SHORT/);
    assert.doesNotMatch(hedge.note, /BTCUSDT LONG/);
    assert.equal(hedge.side, "LONG");

    const extraSafe = armTriggersFromAnalysis(
      [],
      [{
        positionId: "extra-sol",
        symbol: "SOLUSDT",
        qty: "1",
        side: "LONG",
        marginMode: "ISOLATION",
        positionMode: "HEDGE",
        leverage: 3,
        margin: "2",
        unrealizedPNL: "0.02",
        liqPrice: "90",
        avgOpenPrice: "140",
      }],
      DEFAULT_AUTOTRADE_CONFIG,
      10,
      1,
      0,
      ["extra-sol"],
    );
    assert.equal(extraSafe.some((trigger) => trigger.type === "PNL_TAKE_PROFIT"), false);
  });

  it("persists symbols and extraScalp settings across start and status", async () => {
    const { autotrade } = await makeExtraEngine();
    await autotrade.stop();
    await autotrade.configure({
      symbols: ["solusdt", "BTCUSDT"],
      extraScalpEnabled: true,
      extraScalpMonitorIntervalSec: 30,
      extraScalpMinNetProfitUsdt: 0.1,
      extraScalpMaxPositions: 2,
      extraScalpMarginPerOrderUsdt: 5,
      extraScalpMaxLeverage: 3,
    });
    await autotrade.start({ mode: "dry_run" });
    const status = await autotrade.status();
    const config = status.config as Record<string, unknown>;
    assert.deepEqual(config.symbols, ["SOLUSDT", "BTCUSDT"]);
    assert.equal(config.extraScalpMaxPositions, 2);
    assert.equal(config.extraScalpMarginPerOrderUsdt, 5);
    const extra = status.extraScalp as Record<string, unknown>;
    assert.equal(typeof extra.safeTargetPositions, "number");
    assert.equal(extra.closesCount, 0);
    await autotrade.stop();
  });
});
