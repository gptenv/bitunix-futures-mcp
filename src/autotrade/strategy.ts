import { estimateInitialMargin } from "../policy/guards.js";
import { roundDecimal } from "../trading/precision.js";
import { toNumber } from "../util/numbers.js";
import type { AutotradeConfig } from "./config.js";
import { feePlan, stopLossPrice, takeProfitPrice, type FeePlan } from "./fees.js";
import type { AnalyzedMarket } from "./analyzer.js";
import { maxStopDistanceBps } from "../risk/guardrails.js";
import {
  expectedNetProfitUsdt,
  marketFitsCapital,
  minExchangeMarginUsdt,
  type ScalingSnapshot,
} from "./scaling.js";

export interface SizedLeg {
  symbol: string;
  side: "LONG" | "SHORT";
  qty: string;
  orderType: "LIMIT" | "MARKET";
  effect?: "POST_ONLY" | "GTC";
  price?: string;
  tpPrice: string;
  slPrice: string;
  entryPrice: number;
  marginUsdt: number;
  tpBps: number;
  slBps: number;
  fees: FeePlan;
}

export interface StrategyPlan {
  kind: "LONG" | "SHORT" | "HEDGE" | "NONE";
  symbol?: string;
  legs: SizedLeg[];
  reasons: string[];
}

export function sizeLegQty(input: {
  marginPerLegUsdt: number;
  leverage: number;
  price: number;
  minTradeVolume: string;
  basePrecision: number;
}): string {
  const rawQty = input.price > 0 ? (input.marginPerLegUsdt * input.leverage) / input.price : 0;
  let qty = roundDecimal(Math.max(rawQty, 0), input.basePrecision, "down");
  if (toNumber(qty) < toNumber(input.minTradeVolume)) {
    qty = ceilToPrecision(input.minTradeVolume, input.basePrecision);
  }
  return qty;
}

function roundPrice(value: number, precision: number): string {
  return roundDecimal(value, precision, "nearest");
}

function ceilToPrecision(value: string, precision: number): string {
  const rounded = roundDecimal(value, precision, "nearest");
  if (toNumber(rounded) + 1e-12 >= toNumber(value)) return rounded;
  const step = 10 ** -precision;
  return roundDecimal(toNumber(rounded) + step, precision, "nearest");
}

export function buildLeg(input: {
  market: AnalyzedMarket;
  side: "LONG" | "SHORT";
  config: AutotradeConfig;
  leverage: number;
}): SizedLeg {
  const fees = feePlan(input.config);
  const maker = input.config.preferMaker && input.market.spreadBps <= 8;
  const entryPrice = maker
    ? input.side === "LONG"
      ? input.market.bestBid
      : input.market.bestAsk
    : input.market.markPrice;
  const tpBps = fees.minTakeProfitBps;
  const maxSl = maxStopDistanceBps(input.leverage);
  const slBps = Math.min(Math.max(tpBps * 1.25, 12), maxSl);
  const qty = sizeLegQty({
    marginPerLegUsdt: input.config.marginPerLegUsdt,
    leverage: input.leverage,
    price: entryPrice,
    minTradeVolume: input.market.minTradeVolume,
    basePrecision: input.market.basePrecision,
  });
  const tpPrice = protectiveTakeProfit(
    entryPrice,
    input.side,
    tpBps,
    input.market.quotePrecision,
  );
  const slPrice = protectiveStopLoss(
    entryPrice,
    input.side,
    slBps,
    maxSl,
    input.market.quotePrecision,
  );
  return {
    symbol: input.market.symbol,
    side: input.side,
    qty,
    orderType: maker ? "LIMIT" : "MARKET",
    effect: maker ? "POST_ONLY" : undefined,
    price: maker ? roundPrice(entryPrice, input.market.quotePrecision) : undefined,
    tpPrice,
    slPrice,
    entryPrice,
    marginUsdt: estimateInitialMargin(toNumber(qty), entryPrice, input.leverage),
    tpBps,
    slBps,
    fees,
  };
}

function priceStep(precision: number): number {
  return 10 ** -precision;
}

function protectiveTakeProfit(
  entry: number,
  side: "LONG" | "SHORT",
  minTpBps: number,
  precision: number,
): string {
  let price = takeProfitPrice(entry, side, minTpBps);
  const step = priceStep(precision);
  for (let i = 0; i < 8; i += 1) {
    const rounded = roundPrice(price, precision);
    const moveBps = entry > 0 ? (Math.abs(toNumber(rounded) - entry) / entry) * 10_000 : 0;
    const beyond = side === "LONG" ? toNumber(rounded) > entry : toNumber(rounded) < entry;
    if (beyond && moveBps + 1e-9 >= minTpBps) return rounded;
    price = side === "LONG" ? price + step : price - step;
  }
  return roundPrice(price, precision);
}

function protectiveStopLoss(
  entry: number,
  side: "LONG" | "SHORT",
  slBps: number,
  maxSlBps: number,
  precision: number,
): string {
  let price = stopLossPrice(entry, side, slBps);
  const step = priceStep(precision);
  for (let i = 0; i < 8; i += 1) {
    const rounded = roundPrice(price, precision);
    const moveBps = entry > 0 ? (Math.abs(entry - toNumber(rounded)) / entry) * 10_000 : Number.POSITIVE_INFINITY;
    const protective = side === "LONG" ? toNumber(rounded) < entry : toNumber(rounded) > entry;
    if (protective && moveBps <= maxSlBps + 1e-6) return rounded;
    price = side === "LONG" ? price + step : price - step;
  }
  return roundPrice(price, precision);
}

function legFitsAndProfitable(
  market: AnalyzedMarket,
  side: "LONG" | "SHORT",
  config: AutotradeConfig,
  leverage: number,
  scaling?: ScalingSnapshot,
  maxMarginPerTradeUsdt = 100,
): SizedLeg | undefined {
  const sizedConfig =
    scaling?.tier === "MICRO"
      ? { ...config, marginPerLegUsdt: Math.max(minExchangeMarginUsdt(market, leverage), 0.0001) }
      : config;
  if (
    scaling &&
    !marketFitsCapital({
      market,
      leverage,
      deployableUsdt: scaling.deployableUsdt,
      maxMarginPerTradeUsdt,
    })
  ) {
    return undefined;
  }
  const leg = buildLeg({ market, side, config: sizedConfig, leverage });
  if (scaling && leg.marginUsdt > scaling.deployableUsdt + 1e-9) return undefined;
  if (leg.marginUsdt > maxMarginPerTradeUsdt + 1e-9) return undefined;
  const net = expectedNetProfitUsdt({
    qty: toNumber(leg.qty),
    price: leg.entryPrice,
    tpBps: leg.tpBps,
    config,
  });
  if (!(net > 0)) return undefined;
  return leg;
}

export function planStrategy(
  markets: AnalyzedMarket[],
  config: AutotradeConfig,
  leverage: number,
  scaling?: ScalingSnapshot,
  options?: { maxMarginPerTradeUsdt?: number; openSymbols?: string[] },
): StrategyPlan {
  const minScore = scaling?.minSignalScore ?? 14;
  const maxMargin = options?.maxMarginPerTradeUsdt ?? 100;
  const openSymbols = new Set((options?.openSymbols ?? []).map((symbol) => symbol.toUpperCase()));
  const ranked = [...markets]
    .filter((market) => !market.rejectReason)
    .filter((market) => {
      if (!scaling || scaling.tier !== "LARGE") return true;
      return !openSymbols.has(market.symbol.toUpperCase());
    })
    .sort(
      (a, b) => Math.max(b.longScore, b.shortScore, b.hedgeScore) - Math.max(a.longScore, a.shortScore, a.hedgeScore),
    );

  for (const best of ranked) {
    if (
      config.hedgeModeEnabled &&
      best.hedgeScore >= Math.max(12, minScore - 2) &&
      best.hedgeScore >= best.longScore &&
      best.hedgeScore >= best.shortScore
    ) {
      const longLeg = legFitsAndProfitable(best, "LONG", config, leverage, scaling, maxMargin);
      const shortLeg = legFitsAndProfitable(best, "SHORT", config, leverage, scaling, maxMargin);
      if (
        longLeg &&
        shortLeg &&
        (!scaling || longLeg.marginUsdt + shortLeg.marginUsdt <= scaling.deployableUsdt + 1e-9)
      ) {
        return {
          kind: "HEDGE",
          symbol: best.symbol,
          legs: [longLeg, shortLeg],
          reasons: [`Balanced hedge on ${best.symbol}: two-sided book and muted directional scores`],
        };
      }
    }

    if (best.longScore >= minScore && best.longScore > best.shortScore) {
      const leg = legFitsAndProfitable(best, "LONG", config, leverage, scaling, maxMargin);
      if (leg) {
        return {
          kind: "LONG",
          symbol: best.symbol,
          legs: [leg],
          reasons: [`Long scalp on ${best.symbol}: EMA/VWAP/imbalance alignment`],
        };
      }
    }

    if (best.shortScore >= minScore && best.shortScore > best.longScore) {
      const leg = legFitsAndProfitable(best, "SHORT", config, leverage, scaling, maxMargin);
      if (leg) {
        return {
          kind: "SHORT",
          symbol: best.symbol,
          legs: [leg],
          reasons: [`Short scalp on ${best.symbol}: EMA/VWAP/imbalance alignment`],
        };
      }
    }
  }

  const skipped = markets.find((market) => market.rejectReason)?.rejectReason;
  return {
    kind: "NONE",
    legs: [],
    reasons: [skipped ?? "No setup cleared the fee-aware scalp threshold or capital-fit filter"],
  };
}
