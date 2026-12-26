import type { PendingPosition } from "../bitunix/types.js";
import type { RiskPolicy } from "../policy/schema.js";
import { toNumber } from "../util/numbers.js";
import type { AnalyzedMarket } from "./analyzer.js";
import { AUTOTRADE_HARD_MAX_LEVERAGE, type AutotradeConfig } from "./config.js";
import { MIN_LIQUIDATION_DISTANCE, MAX_PORTFOLIO_MARGIN_UTILIZATION, normalizePositionSide } from "./extra-scalp.js";
import { minExchangeMarginUsdt } from "./scaling.js";
import type { ScalingSnapshot, ScalingTier } from "./scaling.js";

export const VOLATILE_TREND_MONITOR_INTERVAL_SEC = 30;
export const VOLATILE_TREND_MAX_SPREAD_BPS = 8;

export interface VolatileTrendPosition {
  positionId: string;
  clientId: string;
  symbol: string;
  side: "LONG" | "SHORT";
  entryPrice: number;
  qty: number;
  marginUsdt: number;
  openedAt: number;
  tpPrice: number;
  slPrice: number;
  targetTpPnlUsdt: number;
  targetSlPnlUsdt: number;
  effectiveSlPnlUsdt: number;
  lastMarkPrice?: number;
  lastUnrealizedPnlUsdt?: number;
  simulated?: boolean;
}

export interface VolatileTrendState {
  positions: VolatileTrendPosition[];
  closesCount: number;
  tpClosesCount: number;
  slClosesCount: number;
  realizedPnlUsdt: number;
  lastMonitorAt: number;
  lastSkipReason?: string;
  lastCycleSummary?: string;
}

export interface VolatileTrendPlan {
  safeTargetPositions: number;
  marginPerOrderUsdt: number;
  leverage: number;
  maxPortfolioMarginUsdt: number;
}

export interface VolatileTrendTriggers {
  tpPrice: string;
  slPrice: string;
  tpPriceNum: number;
  slPriceNum: number;
  targetTpPnlUsdt: number;
  targetSlPnlUsdt: number;
  effectiveTpPnlUsdt: number;
  effectiveSlPnlUsdt: number;
  slClamped: boolean;
  tpClamped: boolean;
}

export interface VolatileTrendMark {
  symbol: string;
  side: "LONG" | "SHORT";
  entryPrice: number;
  markPrice: number;
  tpPrice: number;
  slPrice: number;
  unrealizedPnlUsdt: number;
  qty: number;
}

export const EMPTY_VOLATILE_TREND_STATE: VolatileTrendState = {
  positions: [],
  closesCount: 0,
  tpClosesCount: 0,
  slClosesCount: 0,
  realizedPnlUsdt: 0,
  lastMonitorAt: 0,
  lastSkipReason: "",
  lastCycleSummary: "",
};

export function priceTick(quotePrecision: number): number {
  return 10 ** -Math.max(0, quotePrecision);
}

export function roundToTick(value: number, quotePrecision: number): number {
  const factor = 10 ** Math.max(0, quotePrecision);
  return Math.round(value * factor) / factor;
}

export function formatTickPrice(value: number, quotePrecision: number): string {
  return roundToTick(value, quotePrecision).toFixed(Math.max(0, quotePrecision));
}

export function passesVolatileTrendVolume(quoteVolume24h: number, minVolume24hUsdt: number): boolean {
  return Number.isFinite(quoteVolume24h) && quoteVolume24h + 1e-9 >= minVolume24hUsdt;
}

export function occupiedSymbolSet(
  rows: Array<{ symbol: string } | string>,
): Set<string> {
  const occupied = new Set<string>();
  for (const row of rows) {
    const symbol = typeof row === "string" ? row : row.symbol;
    if (symbol) occupied.add(symbol.trim().toUpperCase());
  }
  return occupied;
}

export function computeVolatileTrendTriggers(input: {
  side: "LONG" | "SHORT";
  entryPrice: number;
  qty: number;
  tpPnlUsdt: number;
  slPnlUsdt: number;
  quotePrecision: number;
}): VolatileTrendTriggers {
  const entry = Math.max(0, input.entryPrice);
  const qty = Math.max(input.qty, 0);
  const tick = priceTick(input.quotePrecision);
  const tpDistance = qty > 0 ? input.tpPnlUsdt / qty : 0;
  const slDistance = qty > 0 ? input.slPnlUsdt / qty : 0;
  const rawTp = input.side === "LONG" ? entry + tpDistance : entry - tpDistance;
  const rawSl = input.side === "LONG" ? entry - slDistance : entry + slDistance;
  let tp = roundToTick(rawTp, input.quotePrecision);
  let sl = roundToTick(rawSl, input.quotePrecision);
  let tpClamped = false;
  let slClamped = false;

  if (input.side === "LONG") {
    if (!(tp > entry) || tp - entry + 1e-12 < tick) {
      tp = roundToTick(entry + tick, input.quotePrecision);
      tpClamped = true;
    }
    if (!(sl < entry) || entry - sl + 1e-12 < tick) {
      sl = roundToTick(entry - tick, input.quotePrecision);
      slClamped = true;
    }
    if (!(sl < entry)) {
      sl = roundToTick(entry - 2 * tick, input.quotePrecision);
      slClamped = true;
    }
  } else {
    if (!(tp < entry) || entry - tp + 1e-12 < tick) {
      tp = roundToTick(entry - tick, input.quotePrecision);
      tpClamped = true;
    }
    if (!(sl > entry) || sl - entry + 1e-12 < tick) {
      sl = roundToTick(entry + tick, input.quotePrecision);
      slClamped = true;
    }
    if (!(sl > entry)) {
      sl = roundToTick(entry + 2 * tick, input.quotePrecision);
      slClamped = true;
    }
  }

  const effectiveTpPnlUsdt = Math.abs(tp - entry) * qty;
  const effectiveSlPnlUsdt = Math.abs(sl - entry) * qty;
  return {
    tpPrice: formatTickPrice(tp, input.quotePrecision),
    slPrice: formatTickPrice(sl, input.quotePrecision),
    tpPriceNum: tp,
    slPriceNum: sl,
    targetTpPnlUsdt: input.tpPnlUsdt,
    targetSlPnlUsdt: -Math.abs(input.slPnlUsdt),
    effectiveTpPnlUsdt,
    effectiveSlPnlUsdt: -effectiveSlPnlUsdt,
    slClamped,
    tpClamped,
  };
}

export function volatileTrendLeverageCap(input: {
  config: AutotradeConfig;
  policy: RiskPolicy;
  tier?: ScalingTier;
}): number {
  const distanceCap = Math.floor(1 / MIN_LIQUIDATION_DISTANCE);
  const microCap = input.tier === "MICRO" ? 3 : input.config.volatileTrendMaxLeverage;
  return Math.max(
    1,
    Math.min(
      input.config.volatileTrendMaxLeverage,
      input.policy.maxLeverage,
      AUTOTRADE_HARD_MAX_LEVERAGE,
      distanceCap,
      microCap,
    ),
  );
}

function tierTarget(tier: ScalingTier, deployableUsdt: number, utilizationRoom: number, marginHint: number): number {
  if (tier === "INSUFFICIENT" || deployableUsdt <= 0) return 0;
  if (tier === "MICRO") {
    if (deployableUsdt < 3) return 0;
    const twoFit = deployableUsdt >= 3 && utilizationRoom >= Math.max(marginHint, 1.2) * 2;
    return twoFit ? 2 : 1;
  }
  if (tier === "SMALL") return deployableUsdt >= 45 ? 3 : 2;
  if (tier === "MEDIUM") return deployableUsdt >= 180 ? 4 : 3;
  return deployableUsdt >= 600 ? 5 : 4;
}

function tierMargin(tier: ScalingTier, deployableUsdt: number): number {
  if (tier === "INSUFFICIENT") return 0;
  if (tier === "MICRO") {
    return Math.min(1.6, Math.max(1.2, Math.min(deployableUsdt * 0.35, 1.6)));
  }
  if (tier === "SMALL") return Math.max(1.6, deployableUsdt * 0.07);
  if (tier === "MEDIUM") return Math.max(2, deployableUsdt * 0.055);
  return Math.max(2.5, deployableUsdt * 0.045);
}

export function computeVolatileTrendPlan(input: {
  config: AutotradeConfig;
  policy: RiskPolicy;
  scaling: ScalingSnapshot;
  equityUsdt: number;
  openMarginUsdt: number;
}): VolatileTrendPlan {
  const leverage = volatileTrendLeverageCap({
    config: input.config,
    policy: input.policy,
    tier: input.scaling.tier,
  });
  const equity = Math.max(0, input.equityUsdt);
  const utilizationRoom = Math.max(0, equity * MAX_PORTFOLIO_MARGIN_UTILIZATION - input.openMarginUsdt);
  const totalRoom = Math.max(0, input.policy.maxTotalOpenMarginUsdt - input.openMarginUsdt);
  const maxPortfolioMarginUsdt = Math.min(input.scaling.deployableUsdt, utilizationRoom, totalRoom);
  const liquidationDistance = 1 / Math.max(leverage, 1);

  if (
    !input.config.volatileTrendEnabled ||
    input.scaling.tier === "INSUFFICIENT" ||
    maxPortfolioMarginUsdt <= 0 ||
    liquidationDistance + 1e-12 < MIN_LIQUIDATION_DISTANCE
  ) {
    return { safeTargetPositions: 0, marginPerOrderUsdt: 0, leverage, maxPortfolioMarginUsdt };
  }

  const autoMargin = tierMargin(input.scaling.tier, input.scaling.deployableUsdt);
  let marginPerOrderUsdt =
    input.config.volatileTrendMarginPerOrderUsdt > 0 ? input.config.volatileTrendMarginPerOrderUsdt : autoMargin;
  if (input.scaling.tier === "MICRO") {
    marginPerOrderUsdt = Math.min(Math.max(marginPerOrderUsdt, 1.2), 1.6, maxPortfolioMarginUsdt);
  }
  marginPerOrderUsdt = Math.min(marginPerOrderUsdt, input.policy.maxMarginPerTradeUsdt, maxPortfolioMarginUsdt);

  let safeTarget = tierTarget(
    input.scaling.tier,
    input.scaling.deployableUsdt,
    Math.min(utilizationRoom, input.scaling.deployableUsdt),
    marginPerOrderUsdt,
  );
  if (input.config.volatileTrendMaxPositions > 0) {
    safeTarget = Math.min(safeTarget, input.config.volatileTrendMaxPositions);
  }
  if (safeTarget > 0 && marginPerOrderUsdt > 0) {
    safeTarget = Math.min(safeTarget, Math.max(1, Math.floor(maxPortfolioMarginUsdt / marginPerOrderUsdt)));
  } else {
    safeTarget = 0;
  }
  if (input.scaling.tier === "MICRO") safeTarget = Math.min(safeTarget, 2);
  return { safeTargetPositions: safeTarget, marginPerOrderUsdt, leverage, maxPortfolioMarginUsdt };
}

export function candidateFitsVolatileTrend(input: {
  market: AnalyzedMarket;
  leverage: number;
  marginPerOrderUsdt: number;
  deployableUsdt: number;
  maxMarginPerTradeUsdt: number;
}): boolean {
  if (input.market.rejectReason && !/minTradeVolume/i.test(input.market.rejectReason)) return false;
  const minMargin = minExchangeMarginUsdt(input.market, input.leverage);
  const safeOrderMarginUsdt = Math.min(input.deployableUsdt, input.maxMarginPerTradeUsdt);
  return (
    Number.isFinite(minMargin) &&
    minMargin <= safeOrderMarginUsdt + 1e-9 &&
    Math.max(minMargin, Math.min(input.marginPerOrderUsdt, safeOrderMarginUsdt)) <= input.deployableUsdt + 1e-9
  );
}

export function directionalVolatileTrendSide(market: AnalyzedMarket): "LONG" | "SHORT" | undefined {
  const longSignal =
    market.longScore +
    (market.emaBias === "LONG" ? 4 : 0) +
    (market.vwapBias === "LONG" ? 3 : 0) +
    (market.imbalance > 0.08 ? market.imbalance * 20 : 0);
  const shortSignal =
    market.shortScore +
    (market.emaBias === "SHORT" ? 4 : 0) +
    (market.vwapBias === "SHORT" ? 3 : 0) +
    (market.imbalance < -0.08 ? Math.abs(market.imbalance) * 20 : 0);
  if (longSignal >= 14 && longSignal > shortSignal + 1) return "LONG";
  if (shortSignal >= 14 && shortSignal > longSignal + 1) return "SHORT";
  return undefined;
}

export function scoreVolatileTrendCandidate(market: AnalyzedMarket, side: "LONG" | "SHORT"): number {
  const directional = side === "LONG" ? market.longScore : market.shortScore;
  const imbalanceAlign = side === "LONG" ? Math.max(0, market.imbalance) : Math.max(0, -market.imbalance);
  const trendAlign =
    (side === "LONG" && market.emaBias === "LONG" ? 6 : 0) +
    (side === "SHORT" && market.emaBias === "SHORT" ? 6 : 0) +
    (side === "LONG" && market.vwapBias === "LONG" ? 4 : 0) +
    (side === "SHORT" && market.vwapBias === "SHORT" ? 4 : 0);
  const volatility = Math.min(Math.max(market.atrBps, 0), 180) / 6;
  const spreadBonus = Math.max(0, VOLATILE_TREND_MAX_SPREAD_BPS - market.spreadBps);
  const liquidity = Math.log10(Math.max(market.quoteVolume24h, 1));
  return directional + trendAlign + imbalanceAlign * 18 + volatility + spreadBonus + liquidity;
}

export function rankVolatileTrendCandidates(
  markets: AnalyzedMarket[],
  occupiedSymbols: Iterable<string>,
  minVolume24hUsdt: number,
): Array<{ market: AnalyzedMarket; side: "LONG" | "SHORT"; score: number }> {
  const occupied = occupiedSymbolSet([...occupiedSymbols]);
  const ranked: Array<{ market: AnalyzedMarket; side: "LONG" | "SHORT"; score: number }> = [];
  for (const market of markets) {
    if (!passesVolatileTrendVolume(market.quoteVolume24h, minVolume24hUsdt)) continue;
    if (occupied.has(market.symbol.toUpperCase())) continue;
    if (market.spreadBps > VOLATILE_TREND_MAX_SPREAD_BPS) continue;
    if (market.rejectReason && !/minTradeVolume/i.test(market.rejectReason) && !/ATR/i.test(market.rejectReason)) {
      continue;
    }
    const side = directionalVolatileTrendSide(market);
    if (!side) continue;
    ranked.push({ market, side, score: scoreVolatileTrendCandidate(market, side) });
  }
  return ranked.sort((a, b) => b.score - a.score);
}

export function classifyVolatileTrendClose(input: {
  side: "LONG" | "SHORT";
  markPrice: number;
  tpPrice: number;
  slPrice: number;
  unrealizedPnlUsdt?: number;
}): "TP" | "SL" {
  if (input.side === "LONG") {
    if (input.markPrice >= input.tpPrice) return "TP";
    if (input.markPrice <= input.slPrice) return "SL";
  } else {
    if (input.markPrice <= input.tpPrice) return "TP";
    if (input.markPrice >= input.slPrice) return "SL";
  }
  if ((input.unrealizedPnlUsdt ?? 0) >= 0) return "TP";
  return "SL";
}

export function dryRunVolatileTrendHit(input: {
  side: "LONG" | "SHORT";
  markPrice: number;
  tpPrice: number;
  slPrice: number;
}): "TP" | "SL" | undefined {
  if (input.side === "LONG") {
    if (input.markPrice >= input.tpPrice) return "TP";
    if (input.markPrice <= input.slPrice) return "SL";
  } else {
    if (input.markPrice <= input.tpPrice) return "TP";
    if (input.markPrice >= input.slPrice) return "SL";
  }
  return undefined;
}

export function liveVolatileTrendMark(
  tracked: VolatileTrendPosition,
  live: PendingPosition | undefined,
  markPrice: number,
): VolatileTrendMark {
  const entry = live ? toNumber(live.avgOpenPrice, tracked.entryPrice) : tracked.entryPrice;
  const qty = live ? toNumber(live.qty, tracked.qty) : tracked.qty;
  const mark = markPrice > 0 ? markPrice : tracked.lastMarkPrice ?? entry;
  const computed = tracked.side === "LONG" ? (mark - entry) * qty : (entry - mark) * qty;
  const unrealized =
    live?.unrealizedPNL !== undefined && Number.isFinite(toNumber(live.unrealizedPNL))
      ? toNumber(live.unrealizedPNL)
      : computed;
  return {
    symbol: tracked.symbol,
    side: tracked.side,
    entryPrice: entry,
    markPrice: mark,
    tpPrice: tracked.tpPrice,
    slPrice: tracked.slPrice,
    unrealizedPnlUsdt: unrealized,
    qty,
  };
}

export function liquidationDistanceOk(leverage: number): boolean {
  return 1 / Math.max(leverage, 1) + 1e-12 >= MIN_LIQUIDATION_DISTANCE;
}

export { normalizePositionSide };
