import type { PendingPosition } from "../bitunix/types.js";
import { toNumber } from "../util/numbers.js";
import type { AnalyzedMarket } from "./analyzer.js";
import type { AutotradeConfig, AutotradeTrigger, TriggerType } from "./config.js";
import { normalizePositionSide } from "./extra-scalp.js";

function triggerId(type: TriggerType, symbol: string | undefined, threshold: number): string {
  return `${type}:${symbol ?? "ACCOUNT"}:${threshold}`;
}

export function armTriggersFromAnalysis(
  markets: AnalyzedMarket[],
  positions: PendingPosition[],
  config: AutotradeConfig,
  reserveHeadroomUsdt: number,
  nowMs: number,
  reserveFloorUsdt = 0,
  extraScalpPositionIds: Iterable<string> = [],
  protectedPositionIds: Iterable<string> = [],
): AutotradeTrigger[] {
  if (!config.autoArmTriggers) return [];
  const armed: AutotradeTrigger[] = [];

  for (const market of markets) {
    if (market.rejectReason) continue;
    if (market.longScore >= 14) {
      armed.push({
        id: triggerId("PRICE_ABOVE", market.symbol, market.bestAsk),
        type: "PRICE_ABOVE",
        symbol: market.symbol,
        status: "ACTIVE",
        threshold: market.bestAsk,
        side: "LONG",
        note: `Long continuation if ${market.symbol} trades above ${market.bestAsk}`,
        createdAt: nowMs,
      });
    }
    if (market.shortScore >= 14) {
      armed.push({
        id: triggerId("PRICE_BELOW", market.symbol, market.bestBid),
        type: "PRICE_BELOW",
        symbol: market.symbol,
        status: "ACTIVE",
        threshold: market.bestBid,
        side: "SHORT",
        note: `Short continuation if ${market.symbol} trades below ${market.bestBid}`,
        createdAt: nowMs,
      });
    }
    if (Math.abs(market.imbalance) >= 0.18) {
      armed.push({
        id: triggerId("IMBALANCE_SPIKE", market.symbol, market.imbalance),
        type: "IMBALANCE_SPIKE",
        symbol: market.symbol,
        status: "ACTIVE",
        threshold: market.imbalance,
        side: market.imbalance > 0 ? "LONG" : "SHORT",
        note: `Order-book imbalance ${market.imbalance.toFixed(2)} on ${market.symbol}`,
        createdAt: nowMs,
      });
    }
    if (market.spreadBps <= 4) {
      armed.push({
        id: triggerId("SPREAD_TIGHT", market.symbol, market.spreadBps),
        type: "SPREAD_TIGHT",
        symbol: market.symbol,
        status: "ACTIVE",
        threshold: 4,
        side: market.longScore >= market.shortScore ? "LONG" : "SHORT",
        note: `Tight spread ${market.spreadBps.toFixed(2)} bps on ${market.symbol}`,
        createdAt: nowMs,
      });
    }
    if (market.atrBps >= 35) {
      armed.push({
        id: triggerId("VOLATILITY_BREAKOUT", market.symbol, market.atrBps),
        type: "VOLATILITY_BREAKOUT",
        symbol: market.symbol,
        status: "ACTIVE",
        threshold: 35,
        side: market.emaBias === "SHORT" ? "SHORT" : "LONG",
        note: `Volatility breakout candidate on ${market.symbol}`,
        createdAt: nowMs,
      });
    }
  }

  const extraIds = new Set([...extraScalpPositionIds].map((id) => id.trim()).filter(Boolean));
  const protectedIds = new Set(
    [...extraIds, ...protectedPositionIds].map((id) => id.trim()).filter(Boolean),
  );
  for (const position of positions) {
    const entry = toNumber(position.avgOpenPrice);
    const side = normalizePositionSide(position.side);
    if (!protectedIds.has(position.positionId)) {
      armed.push({
        id: triggerId("PNL_TAKE_PROFIT", `${position.symbol}:${position.positionId}`, 8),
        type: "PNL_TAKE_PROFIT",
        symbol: position.symbol,
        status: "ACTIVE",
        threshold: 8,
        side,
        note: `Take profit if ${position.symbol} ${side} unrealized PnL reaches target`,
        createdAt: nowMs,
      });
    }
    if (protectedIds.has(position.positionId) && !extraIds.has(position.positionId)) {
      continue;
    }
    armed.push({
      id: triggerId("DRAWDOWN_HEDGE", `${position.symbol}:${position.positionId}`, entry),
      type: "DRAWDOWN_HEDGE",
      symbol: position.symbol,
      status: "ACTIVE",
      threshold: side === "LONG" ? entry * 0.996 : entry * 1.004,
      side: side === "LONG" ? "SHORT" : "LONG",
      note: `Counter-hedge if ${position.symbol} ${side} moves adversely`,
      createdAt: nowMs,
    });
  }

  armed.push({
    id: triggerId("RESERVE_FLOOR_BREACH", undefined, reserveFloorUsdt),
    type: "RESERVE_FLOOR_BREACH",
    status: "ACTIVE",
    threshold: reserveFloorUsdt,
    note: `Reserve headroom is ${reserveHeadroomUsdt.toFixed(2)} USDT`,
    createdAt: nowMs,
  });

  return armed;
}

export interface TriggerMarketView {
  symbol: string;
  markPrice: number;
  spreadBps: number;
  imbalance: number;
  atrBps: number;
}

export function triggerFired(
  trigger: AutotradeTrigger,
  markets: TriggerMarketView[],
  positions: PendingPosition[],
  reserveHeadroomUsdt: number,
): boolean {
  if (trigger.status !== "ACTIVE") return false;
  const market = trigger.symbol
    ? markets.find((row) => row.symbol.toUpperCase() === trigger.symbol?.toUpperCase())
    : undefined;

  switch (trigger.type) {
    case "PRICE_ABOVE":
      return Boolean(market && market.markPrice >= trigger.threshold);
    case "PRICE_BELOW":
      return Boolean(market && market.markPrice <= trigger.threshold);
    case "IMBALANCE_SPIKE":
      return Boolean(market && Math.abs(market.imbalance) >= Math.abs(trigger.threshold));
    case "SPREAD_TIGHT":
      return Boolean(market && market.spreadBps <= trigger.threshold);
    case "VOLATILITY_BREAKOUT":
      return Boolean(market && market.atrBps >= trigger.threshold);
    case "PNL_TAKE_PROFIT": {
      const position = positions.find((row) => trigger.id.includes(row.positionId));
      if (!position) return false;
      const entry = toNumber(position.avgOpenPrice);
      const mark = market?.markPrice ?? entry;
      const moveBps = entry > 0 ? (Math.abs(mark - entry) / entry) * 10_000 : 0;
      const profitable =
        normalizePositionSide(position.side) === "SHORT" ? mark < entry : mark > entry;
      return profitable && moveBps >= trigger.threshold;
    }
    case "DRAWDOWN_HEDGE": {
      const position = positions.find((row) => trigger.symbol === row.symbol && trigger.id.includes(row.positionId));
      if (!position || !market) return false;
      return normalizePositionSide(position.side) === "SHORT"
        ? market.markPrice >= trigger.threshold
        : market.markPrice <= trigger.threshold;
    }
    case "RESERVE_FLOOR_BREACH":
      return reserveHeadroomUsdt < 0;
    default:
      return false;
  }
}
