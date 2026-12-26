import type { PendingPosition } from "../bitunix/types.js";
import type { RiskPolicy } from "../policy/schema.js";
import { toNumber } from "../util/numbers.js";
import type { AnalyzedMarket } from "./analyzer.js";
import { AUTOTRADE_HARD_MAX_LEVERAGE, type AutotradeConfig } from "./config.js";
import { stopLossPrice } from "./fees.js";
import { maxStopDistanceBps } from "../risk/guardrails.js";
import type { ScalingSnapshot, ScalingTier } from "./scaling.js";
import { minExchangeMarginUsdt } from "./scaling.js";

export const CONSERVATIVE_TAKER_FEE_RATE = 0.0006;
export const MIN_LIQUIDATION_DISTANCE = 0.15;
export const MAX_PORTFOLIO_MARGIN_UTILIZATION = 0.55;

export interface ExtraScalpPosition {
  positionId: string;
  clientId: string;
  symbol: string;
  side: "LONG" | "SHORT";
  entryPrice: number;
  qty: number;
  marginUsdt: number;
  openedAt: number;
  feeRate: number;
  simulated?: boolean;
}

export interface ExtraScalpState {
  positions: ExtraScalpPosition[];
  closesCount: number;
  realizedNetProfitUsdt: number;
  lastMonitorAt: number;
  lastSkipReason?: string;
  lastCycleSummary?: string;
}

export interface ExtraScalpPlan {
  safeTargetPositions: number;
  marginPerOrderUsdt: number;
  leverage: number;
  maxPortfolioMarginUsdt: number;
}

export interface ExtraScalpMark {
  symbol: string;
  side: "LONG" | "SHORT";
  entryPrice: number;
  markPrice: number;
  qty: number;
  unrealizedPnlUsdt: number;
  estimatedFeesUsdt: number;
  estimatedNetProfitUsdt: number;
  liquidationPrice: number;
  feeRate: number;
}

export const EMPTY_EXTRA_SCALP_STATE: ExtraScalpState = {
  positions: [],
  closesCount: 0,
  realizedNetProfitUsdt: 0,
  lastMonitorAt: 0,
  lastSkipReason: "",
  lastCycleSummary: "",
};

export const EXTRA_SCALP_PREFERRED_SYMBOLS = ["XRPUSDT", "DOGEUSDT", "SOLUSDT", "ADAUSDT", "AVAXUSDT", "LINKUSDT"];

export function normalizePositionSide(side: string | undefined): "LONG" | "SHORT" {
  const value = (side ?? "").trim().toUpperCase();
  if (value === "SHORT" || value === "SELL" || value === "2") return "SHORT";
  return "LONG";
}

export function resolveTakerFeeRate(input: {
  symbolFeeRate?: number;
  accountFeeRate?: number;
  zeroFee?: boolean;
}): number {
  if (input.zeroFee) return 0;
  if (input.symbolFeeRate !== undefined && Number.isFinite(input.symbolFeeRate) && input.symbolFeeRate >= 0) {
    return input.symbolFeeRate;
  }
  if (input.accountFeeRate !== undefined && Number.isFinite(input.accountFeeRate) && input.accountFeeRate >= 0) {
    return input.accountFeeRate;
  }
  return CONSERVATIVE_TAKER_FEE_RATE;
}

export function estimateExtraScalpNetProfit(input: {
  side: "LONG" | "SHORT";
  qty: number;
  entryPrice: number;
  markPrice: number;
  feeRate: number;
  unrealizedPnlUsdt?: number;
  realizedFeeUsdt?: number;
  fundingUsdt?: number;
}): ExtraScalpMark {
  const qty = Math.max(0, input.qty);
  const entry = Math.max(0, input.entryPrice);
  const mark = Math.max(0, input.markPrice);
  const computedUnrealized =
    input.side === "LONG" ? (mark - entry) * qty : (entry - mark) * qty;
  const unrealizedPnlUsdt =
    input.unrealizedPnlUsdt !== undefined && Number.isFinite(input.unrealizedPnlUsdt)
      ? input.unrealizedPnlUsdt
      : computedUnrealized;
  const feeRate = Math.max(0, input.feeRate);
  const entryNotional = qty * entry;
  const exitNotional = qty * mark;
  const reportedFee = Math.abs(input.realizedFeeUsdt ?? 0);
  const entryFee = reportedFee > 0 ? reportedFee : entryNotional * feeRate;
  const exitFee = exitNotional * feeRate;
  const fundingCost = (input.fundingUsdt ?? 0) < 0 ? -(input.fundingUsdt ?? 0) : 0;
  const estimatedFeesUsdt = entryFee + exitFee + fundingCost;
  return {
    symbol: "",
    side: input.side,
    entryPrice: entry,
    markPrice: mark,
    qty,
    unrealizedPnlUsdt,
    estimatedFeesUsdt,
    estimatedNetProfitUsdt: unrealizedPnlUsdt - estimatedFeesUsdt,
    liquidationPrice: 0,
    feeRate,
  };
}

export function liquidationDistanceRatio(input: {
  side: "LONG" | "SHORT";
  entryPrice: number;
  liquidationPrice: number;
  leverage: number;
}): number {
  if (input.entryPrice > 0 && input.liquidationPrice > 0) {
    return input.side === "LONG"
      ? (input.entryPrice - input.liquidationPrice) / input.entryPrice
      : (input.liquidationPrice - input.entryPrice) / input.entryPrice;
  }
  return 1 / Math.max(input.leverage, 1);
}

export function extraScalpLeverageCap(input: {
  config: AutotradeConfig;
  policy: RiskPolicy;
}): number {
  const distanceCap = Math.floor(1 / MIN_LIQUIDATION_DISTANCE);
  return Math.max(
    1,
    Math.min(
      input.config.extraScalpMaxLeverage,
      input.policy.maxLeverage,
      AUTOTRADE_HARD_MAX_LEVERAGE,
      distanceCap,
    ),
  );
}

function tierTarget(tier: ScalingTier, deployableUsdt: number): number {
  if (tier === "INSUFFICIENT") return 0;
  if (tier === "MICRO") return deployableUsdt >= 4 ? 2 : deployableUsdt > 0 ? 1 : 0;
  if (tier === "SMALL") return deployableUsdt >= 45 ? 3 : 2;
  if (tier === "MEDIUM") return deployableUsdt >= 180 ? 4 : 3;
  return deployableUsdt >= 600 ? 6 : 4;
}

function tierMargin(tier: ScalingTier, deployableUsdt: number): number {
  if (tier === "INSUFFICIENT") return 0;
  if (tier === "MICRO") {
    const target = tierTarget(tier, deployableUsdt);
    const perSlot = target > 0 ? deployableUsdt / target : deployableUsdt;
    return Math.min(1.8, Math.max(1.5, Math.min(perSlot, deployableUsdt * 0.25 || 1.5)));
  }
  if (tier === "SMALL") return deployableUsdt * 0.08;
  if (tier === "MEDIUM") return deployableUsdt * 0.06;
  return deployableUsdt * 0.05;
}

export function computeExtraScalpPlan(input: {
  config: AutotradeConfig;
  policy: RiskPolicy;
  scaling: ScalingSnapshot;
  equityUsdt: number;
  openMarginUsdt: number;
}): ExtraScalpPlan {
  const leverage = extraScalpLeverageCap({ config: input.config, policy: input.policy });
  const equity = Math.max(0, input.equityUsdt);
  const utilizationRoom = Math.max(0, equity * MAX_PORTFOLIO_MARGIN_UTILIZATION - input.openMarginUsdt);
  const totalRoom = Math.max(0, input.policy.maxTotalOpenMarginUsdt - input.openMarginUsdt);
  const maxPortfolioMarginUsdt = Math.min(input.scaling.deployableUsdt, utilizationRoom, totalRoom);

  if (!input.config.extraScalpEnabled || input.scaling.tier === "INSUFFICIENT" || maxPortfolioMarginUsdt <= 0) {
    return { safeTargetPositions: 0, marginPerOrderUsdt: 0, leverage, maxPortfolioMarginUsdt };
  }

  let safeTarget = tierTarget(input.scaling.tier, input.scaling.deployableUsdt);
  if (input.config.extraScalpMaxPositions > 0) {
    safeTarget = Math.min(safeTarget, input.config.extraScalpMaxPositions);
  }
  const autoMargin = tierMargin(input.scaling.tier, input.scaling.deployableUsdt);
  let marginPerOrderUsdt =
    input.config.extraScalpMarginPerOrderUsdt > 0 ? input.config.extraScalpMarginPerOrderUsdt : autoMargin;
  if (input.scaling.tier === "MICRO" && input.scaling.deployableUsdt >= 4) {
    marginPerOrderUsdt = Math.min(marginPerOrderUsdt, autoMargin, maxPortfolioMarginUsdt / 2);
  }
  marginPerOrderUsdt = Math.min(marginPerOrderUsdt, input.policy.maxMarginPerTradeUsdt, maxPortfolioMarginUsdt);
  if (safeTarget > 0 && marginPerOrderUsdt > 0) {
    safeTarget = Math.min(safeTarget, Math.max(1, Math.floor(maxPortfolioMarginUsdt / marginPerOrderUsdt)));
  } else {
    safeTarget = 0;
  }
  if (input.scaling.tier === "MICRO") safeTarget = Math.min(safeTarget, 2);
  return { safeTargetPositions: safeTarget, marginPerOrderUsdt, leverage, maxPortfolioMarginUsdt };
}

export function extraScalpStopPrice(input: {
  side: "LONG" | "SHORT";
  entryPrice: number;
  leverage: number;
  quotePrecision: number;
}): string {
  const maxSlBps = Math.min(maxStopDistanceBps(input.leverage), MIN_LIQUIDATION_DISTANCE * 10_000 * 0.4);
  const slBps = Math.min(Math.max(18, maxSlBps * 0.6), maxSlBps);
  const raw = stopLossPrice(input.entryPrice, input.side, slBps);
  const factor = 10 ** input.quotePrecision;
  const rounded = Math.round(raw * factor) / factor;
  return rounded.toFixed(input.quotePrecision);
}

export function candidateFitsExtraScalp(input: {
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

export function rankExtraScalpCandidates(
  markets: AnalyzedMarket[],
  occupied: Array<{ symbol: string; side: string }>,
): Array<{ market: AnalyzedMarket; side: "LONG" | "SHORT"; score: number }> {
  const taken = new Set(occupied.map((row) => `${row.symbol.toUpperCase()}:${normalizePositionSide(row.side)}`));
  const ranked: Array<{ market: AnalyzedMarket; side: "LONG" | "SHORT"; score: number }> = [];
  for (const market of markets) {
    if (market.rejectReason && !/minTradeVolume/i.test(market.rejectReason)) continue;
    const preferredBoost = EXTRA_SCALP_PREFERRED_SYMBOLS.includes(market.symbol.toUpperCase()) ? 8 : 0;
    const liquidityBoost = Math.log10(Math.max(market.quoteVolume24h, 1)) + preferredBoost;
    if (market.longScore >= 14 && market.longScore >= market.shortScore) {
      const key = `${market.symbol.toUpperCase()}:LONG`;
      if (!taken.has(key)) ranked.push({ market, side: "LONG", score: market.longScore + liquidityBoost });
    }
    if (market.shortScore >= 14 && market.shortScore > market.longScore) {
      const key = `${market.symbol.toUpperCase()}:SHORT`;
      if (!taken.has(key)) ranked.push({ market, side: "SHORT", score: market.shortScore + liquidityBoost });
    }
  }
  return ranked.sort((a, b) => b.score - a.score);
}

export function selectIndividualExtraScalpCloses(
  marks: Array<ExtraScalpMark & { positionId: string }>,
  minNetProfitUsdt: number,
): Array<ExtraScalpMark & { positionId: string }> {
  return marks.filter((mark) => mark.estimatedNetProfitUsdt + 1e-12 >= minNetProfitUsdt);
}

export function liveMarkForTracked(
  tracked: ExtraScalpPosition,
  live: PendingPosition | undefined,
  markPrice: number,
): ExtraScalpMark {
  const side = tracked.side;
  const entry = live ? toNumber(live.avgOpenPrice, tracked.entryPrice) : tracked.entryPrice;
  const qty = live ? toNumber(live.qty, tracked.qty) : tracked.qty;
  const mark = markPrice > 0 ? markPrice : entry;
  const estimate = estimateExtraScalpNetProfit({
    side,
    qty,
    entryPrice: entry,
    markPrice: mark,
    feeRate: tracked.feeRate,
    unrealizedPnlUsdt: live?.unrealizedPNL !== undefined ? toNumber(live.unrealizedPNL) : undefined,
    realizedFeeUsdt: live?.fee !== undefined ? toNumber(live.fee) : undefined,
    fundingUsdt: live?.funding !== undefined ? toNumber(live.funding) : undefined,
  });
  return {
    ...estimate,
    symbol: tracked.symbol,
    liquidationPrice: live ? toNumber(live.liqPrice) : 0,
  };
}
