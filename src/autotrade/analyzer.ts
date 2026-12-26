import type { BitunixClient } from "../bitunix/client.js";
import { analyzeBook, trendBias, trendSnapshot, vwap, last24hKlines } from "../scanner/indicators.js";
import { listMarkets, type MarketRow } from "../scanner/scan.js";
import { toNumber } from "../util/numbers.js";
import type { AutotradeConfig } from "./config.js";
import { marketFitsCapital, type ScalingSnapshot } from "./scaling.js";

export interface AnalyzedMarket {
  symbol: string;
  markPrice: number;
  bestBid: number;
  bestAsk: number;
  spreadBps: number;
  imbalance: number;
  atrBps: number;
  fundingRate8h: number;
  emaBias: "LONG" | "SHORT" | "NEUTRAL";
  vwapBias: "LONG" | "SHORT" | "NEUTRAL";
  quoteVolume24h: number;
  minTradeVolume: string;
  basePrecision: number;
  quotePrecision: number;
  rejectReason?: string;
  longScore: number;
  shortScore: number;
  hedgeScore: number;
}

const MAX_SCALP_SPREAD_BPS = 8;
const ANALYZE_LIMIT = 6;
const LARGE_ANALYZE_LIMIT = 8;

export async function analyzeMarkets(
  client: BitunixClient,
  config: AutotradeConfig,
  scaling?: ScalingSnapshot,
  maxMarginPerTradeUsdt = 100,
  options?: {
    anyMarket?: boolean;
    analyzeLimit?: number;
    ignoreConfiguredSymbols?: boolean;
    skipCapitalReject?: boolean;
    minQuoteVolume24h?: number;
    allowHighAtr?: boolean;
  },
): Promise<{ universe: number; markets: AnalyzedMarket[] }> {
  const listed = await listMarkets(client, {
    altcoinOnly: options?.anyMarket ? false : config.altcoinOnly,
    usdtPerpetualsOnly: true,
    minQuoteVolume24h: options?.minQuoteVolume24h ?? 1_000_000,
    symbols: options?.ignoreConfiguredSymbols ? undefined : config.symbols.length > 0 ? config.symbols : undefined,
  });
  const universe = listed.filter(
    (row) => row.status === "OPEN" && row.apiSupported !== false && row.markPrice > 0,
  );
  const limit = options?.analyzeLimit ?? (scaling?.tier === "LARGE" ? LARGE_ANALYZE_LIMIT : ANALYZE_LIMIT);
  const candidates = universe.slice(0, limit);
  const markets: AnalyzedMarket[] = [];

  for (const market of candidates) {
    const analyzed = await analyzeOne(client, market, options?.allowHighAtr === true);
    if (!analyzed) continue;
    if (
      !options?.skipCapitalReject &&
      scaling &&
      !analyzed.rejectReason &&
      !marketFitsCapital({
        market: analyzed,
        leverage: scaling.leverage,
        deployableUsdt: scaling.deployableUsdt,
        maxMarginPerTradeUsdt,
      })
    ) {
      analyzed.rejectReason = `minTradeVolume margin does not fit deployable ${scaling.deployableUsdt.toFixed(2)} USDT`;
      analyzed.longScore = 0;
      analyzed.shortScore = 0;
      analyzed.hedgeScore = 0;
    }
    markets.push(analyzed);
  }

  return { universe: universe.length, markets };
}

async function analyzeOne(
  client: BitunixClient,
  market: MarketRow,
  allowHighAtr = false,
): Promise<AnalyzedMarket | undefined> {
  try {
    const [book, klines, pairs] = await Promise.all([
      client.getDepth(market.symbol, "15"),
      client.getKlines(market.symbol, "15m", 80),
      client.getTradingPairs([market.symbol]),
    ]);
    const pair = pairs.find((row) => row.symbol.toUpperCase() === market.symbol.toUpperCase()) ?? pairs[0];
    if (!pair || pair.isApiSupported === false) return undefined;
    const metrics = analyzeBook(book);
    if (!metrics) return undefined;
    const trend = trendSnapshot(klines);
    const vwap24h = vwap(last24hKlines(klines));
    const emaBias = trendBias(trend);
    const vwapBias =
      vwap24h === undefined ? "NEUTRAL" : market.markPrice >= vwap24h ? "LONG" : "SHORT";
    const atrBps = trend.atr14 && market.markPrice > 0 ? (trend.atr14 / market.markPrice) * 10_000 : 0;

    let longScore = 0;
    let shortScore = 0;
    if (emaBias === "LONG") longScore += 10;
    if (emaBias === "SHORT") shortScore += 10;
    if (vwapBias === "LONG") longScore += 6;
    if (vwapBias === "SHORT") shortScore += 6;
    if (metrics.imbalance05 > 0.12) longScore += 8;
    if (metrics.imbalance05 < -0.12) shortScore += 8;
    if (market.fundingRate8h < 0) longScore += 3;
    if (market.fundingRate8h > 0) shortScore += 3;

    const twoSided = Math.abs(metrics.imbalance05) <= 0.12 && Math.abs(longScore - shortScore) <= 6;
    const hedgeScore = twoSided ? 12 + (atrBps >= 20 && atrBps <= 80 ? 4 : 0) : 0;

    const rejectReason =
      metrics.spreadBps > MAX_SCALP_SPREAD_BPS
        ? `Spread ${metrics.spreadBps.toFixed(2)} bps is too wide for micro-scalping`
        : !allowHighAtr && atrBps > 120
          ? `ATR ${atrBps.toFixed(1)} bps is outside the scalp volatility regime`
          : undefined;

    return {
      symbol: market.symbol,
      markPrice: market.markPrice,
      bestBid: metrics.bestBid,
      bestAsk: metrics.bestAsk,
      spreadBps: metrics.spreadBps,
      imbalance: metrics.imbalance05,
      atrBps,
      fundingRate8h: market.fundingRate8h,
      emaBias,
      vwapBias,
      quoteVolume24h: market.quoteVolume24h,
      minTradeVolume: pair.minTradeVolume,
      basePrecision: pair.basePrecision,
      quotePrecision: pair.quotePrecision,
      rejectReason,
      longScore: rejectReason ? 0 : longScore,
      shortScore: rejectReason ? 0 : shortScore,
      hedgeScore: rejectReason ? 0 : hedgeScore,
    };
  } catch {
    return undefined;
  }
}

export function topOfBookImbalance(bestBidQty: number, bestAskQty: number): number {
  const denom = bestBidQty + bestAskQty;
  if (denom <= 0) return 0;
  return (bestBidQty - bestAskQty) / denom;
}

export function markFromTicker(markPrice: string | undefined, fallback: number): number {
  return toNumber(markPrice, fallback);
}
