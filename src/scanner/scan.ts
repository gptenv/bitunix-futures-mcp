import type { BitunixClient, SleepLike } from "../bitunix/client.js";
import type { FundingRate, Ticker, TradingPair } from "../bitunix/types.js";
import { HARD_MAX_LEVERAGE, type RiskPolicy } from "../policy/schema.js";
import { toNumber } from "../util/numbers.js";
import {
  analyzeBook,
  last24hKlines,
  normalizeFundingTo8h,
  trendBias,
  trendSnapshot,
  vwap,
  type BookMetrics,
  type TrendSnapshot,
} from "./indicators.js";
import { isAltcoinMarket } from "./universe.js";

const SCAN_REQUEST_CONCURRENCY = 2;
const SCAN_BATCH_PACE_MS = 200;

export interface ScanRuntimeOptions {
  sleep?: SleepLike;
}

export interface ListMarketsInput {
  altcoinOnly?: boolean;
  usdtPerpetualsOnly?: boolean;
  minQuoteVolume24h?: number;
  symbols?: string[];
}

export interface MarketRow {
  symbol: string;
  base: string;
  quote: string;
  status: string;
  apiSupported: boolean;
  basePrecision: number;
  quotePrecision: number;
  minTradeVolume: string;
  maxLeverage: number;
  markPrice: number;
  lastPrice: number;
  quoteVolume24h: number;
  fundingRate: number;
  fundingIntervalHours: number;
  fundingRate8h: number;
}

export interface ScanInput {
  altcoinOnly?: boolean;
  topN?: number;
  minQuoteVolume24h?: number;
  maxLeverage?: number;
}

export interface RankedSetup {
  symbol: string;
  direction: "LONG" | "SHORT";
  score: number;
  suggestedLeverage: number;
  entry: number;
  takeProfit: number;
  stopLoss: number;
  reasons: string[];
}

export interface HedgeSetup {
  symbol: string;
  score: number;
  long: RankedSetup;
  short: RankedSetup;
  reasons: string[];
}

export interface ScanRow {
  symbol: string;
  markPrice: number;
  quoteVolume24h: number;
  spreadBps: number;
  imbalance05: number;
  fundingRate8h: number;
  vwap24h?: number;
  rsi14_15m?: number;
  atr14_15m?: number;
  ema: {
    m15: TrendSnapshot;
    h1: TrendSnapshot;
    h4: TrendSnapshot;
  };
  book?: BookMetrics;
  longScore: number;
  shortScore: number;
}

async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function run(): Promise<void> {
    while (next < items.length) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) continue;
      results[index] = await worker(item);
    }
  }
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, () => run());
  await Promise.all(runners);
  return results;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function createRequestGate(concurrency: number, paceMs: number, sleep: SleepLike) {
  let active = 0;
  let pacing = false;
  const waiters: Array<() => void> = [];

  function wake(count: number): void {
    for (let i = 0; i < count; i += 1) {
      const next = waiters.shift();
      if (!next) return;
      next();
    }
  }

  async function acquire(): Promise<void> {
    while (pacing || active >= concurrency) {
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    }
    active += 1;
  }

  return async function gate<T>(work: () => Promise<T>): Promise<T> {
    await acquire();
    try {
      return await work();
    } finally {
      active -= 1;
      if (active === 0) {
        pacing = true;
        await sleep(paceMs);
        pacing = false;
        wake(concurrency);
      } else if (!pacing) {
        wake(1);
      }
    }
  };
}

export function deepScanCandidateLimit(topN: number): number {
  return Math.min(Math.max(topN * 3, 12), 20);
}

function isUsdtPerp(pair: TradingPair): boolean {
  return pair.quote.toUpperCase() === "USDT" && pair.symbol.toUpperCase().endsWith("USDT");
}

function fundingMap(rows: FundingRate[]): Map<string, FundingRate> {
  return new Map(rows.map((row) => [row.symbol.toUpperCase(), row]));
}

function tickerMap(rows: Ticker[]): Map<string, Ticker> {
  return new Map(rows.map((row) => [row.symbol.toUpperCase(), row]));
}

export async function listMarkets(
  client: BitunixClient,
  input: ListMarketsInput = {},
): Promise<MarketRow[]> {
  const [pairs, tickers, funding] = await Promise.all([
    client.getTradingPairs(input.symbols),
    client.getTickers(input.symbols),
    client.getFundingRatesBatch(),
  ]);
  const tickersBySymbol = tickerMap(tickers);
  const fundingBySymbol = fundingMap(funding);
  const minVol = input.minQuoteVolume24h ?? 0;
  const usdtOnly = input.usdtPerpetualsOnly ?? true;

  return pairs
    .filter((pair) => (usdtOnly ? isUsdtPerp(pair) : true))
    .filter((pair) => (input.altcoinOnly ? isAltcoinMarket(pair.symbol, pair.base) : true))
    .map((pair) => {
      const ticker = tickersBySymbol.get(pair.symbol.toUpperCase());
      const fund = fundingBySymbol.get(pair.symbol.toUpperCase());
      const interval = fund?.fundingInterval ?? 8;
      const rate = toNumber(fund?.fundingRate);
      return {
        symbol: pair.symbol,
        base: pair.base,
        quote: pair.quote,
        status: pair.symbolStatus,
        apiSupported: pair.isApiSupported,
        basePrecision: pair.basePrecision,
        quotePrecision: pair.quotePrecision,
        minTradeVolume: pair.minTradeVolume,
        maxLeverage: pair.maxLeverage,
        markPrice: toNumber(ticker?.markPrice ?? fund?.markPrice),
        lastPrice: toNumber(ticker?.lastPrice ?? fund?.lastPrice),
        quoteVolume24h: toNumber(ticker?.quoteVol),
        fundingRate: rate,
        fundingIntervalHours: interval,
        fundingRate8h: normalizeFundingTo8h(rate, interval),
      } satisfies MarketRow;
    })
    .filter((row) => row.quoteVolume24h >= minVol)
    .sort((a, b) => b.quoteVolume24h - a.quoteVolume24h);
}

function scoreDirection(input: {
  direction: "LONG" | "SHORT";
  m15: TrendSnapshot;
  h1: TrendSnapshot;
  h4: TrendSnapshot;
  vwap24h?: number;
  mark: number;
  book?: BookMetrics;
  funding8h: number;
}): { score: number; reasons: string[] } {
  const reasons: string[] = [];
  let score = 0;
  const want = input.direction;
  const biases = [trendBias(input.m15), trendBias(input.h1), trendBias(input.h4)];
  const aligned = biases.filter((bias) => bias === want).length;
  score += aligned * 12;
  if (aligned > 0) reasons.push(`${aligned}/3 timeframes aligned ${want}`);

  const rsi = input.m15.rsi14;
  if (rsi !== undefined) {
    if (want === "LONG" && rsi >= 45 && rsi <= 68) {
      score += 8;
      reasons.push(`15m RSI ${rsi.toFixed(1)} supports continuation without being overbought`);
    } else if (want === "SHORT" && rsi <= 55 && rsi >= 32) {
      score += 8;
      reasons.push(`15m RSI ${rsi.toFixed(1)} supports continuation without being oversold`);
    } else if (want === "LONG" && rsi < 32) {
      score += 6;
      reasons.push(`15m RSI ${rsi.toFixed(1)} is washed out for a bounce long`);
    } else if (want === "SHORT" && rsi > 68) {
      score += 6;
      reasons.push(`15m RSI ${rsi.toFixed(1)} is stretched for a fade short`);
    }
  }

  if (input.vwap24h !== undefined) {
    if (want === "LONG" && input.mark >= input.vwap24h) {
      score += 6;
      reasons.push("Mark is at or above 24h VWAP");
    }
    if (want === "SHORT" && input.mark <= input.vwap24h) {
      score += 6;
      reasons.push("Mark is at or below 24h VWAP");
    }
  }

  if (input.book) {
    if (input.book.spreadBps <= 8) {
      score += 5;
      reasons.push(`Tight spread ${input.book.spreadBps.toFixed(2)} bps`);
    } else if (input.book.spreadBps > 20) {
      score -= 8;
      reasons.push(`Wide spread ${input.book.spreadBps.toFixed(2)} bps`);
    }
    if (want === "LONG" && input.book.imbalance05 > 0.12) {
      score += 7;
      reasons.push(`Bid-side ±0.5% imbalance ${input.book.imbalance05.toFixed(2)}`);
    }
    if (want === "SHORT" && input.book.imbalance05 < -0.12) {
      score += 7;
      reasons.push(`Ask-side ±0.5% imbalance ${input.book.imbalance05.toFixed(2)}`);
    }
  }

  if (want === "LONG" && input.funding8h < 0) {
    score += 4;
    reasons.push("Negative 8h funding favors longs");
  }
  if (want === "SHORT" && input.funding8h > 0) {
    score += 4;
    reasons.push("Positive 8h funding favors shorts");
  }

  return { score, reasons };
}

function suggestLeverage(atrPct: number, policyMax: number): number {
  let suggested = 5;
  if (atrPct >= 0.04) suggested = 2;
  else if (atrPct >= 0.025) suggested = 3;
  else if (atrPct >= 0.015) suggested = 4;
  return Math.max(1, Math.min(suggested, policyMax, HARD_MAX_LEVERAGE));
}

function buildSetup(input: {
  symbol: string;
  direction: "LONG" | "SHORT";
  score: number;
  reasons: string[];
  mark: number;
  atr?: number;
  policyMaxLeverage: number;
}): RankedSetup {
  const atr = input.atr && input.atr > 0 ? input.atr : input.mark * 0.012;
  const atrPct = atr / input.mark;
  const stopDistance = atr * 1.5;
  const takeDistance = atr * 2.5;
  const stopLoss = input.direction === "LONG" ? input.mark - stopDistance : input.mark + stopDistance;
  const takeProfit =
    input.direction === "LONG" ? input.mark + takeDistance : input.mark - takeDistance;
  return {
    symbol: input.symbol,
    direction: input.direction,
    score: Number(input.score.toFixed(2)),
    suggestedLeverage: suggestLeverage(atrPct, input.policyMaxLeverage),
    entry: input.mark,
    takeProfit,
    stopLoss,
    reasons: input.reasons,
  };
}

export async function scanFutures(
  client: BitunixClient,
  policy: RiskPolicy,
  input: ScanInput = {},
  runtime: ScanRuntimeOptions = {},
): Promise<{
  scanned: number;
  universe: number;
  rows: ScanRow[];
  longSetups: RankedSetup[];
  shortSetups: RankedSetup[];
  hedgeSetups: HedgeSetup[];
}> {
  const topN = Math.min(Math.max(input.topN ?? 8, 1), 20);
  const markets = await listMarkets(client, {
    altcoinOnly: input.altcoinOnly ?? true,
    usdtPerpetualsOnly: true,
    minQuoteVolume24h: input.minQuoteVolume24h ?? 1_000_000,
  });
  const universe = markets.filter(
    (row) => row.status === "OPEN" && row.apiSupported !== false && row.markPrice > 0,
  );
  const candidates = universe.slice(0, deepScanCandidateLimit(topN));
  const policyMax = Math.min(input.maxLeverage ?? policy.maxLeverage, policy.maxLeverage, HARD_MAX_LEVERAGE);
  const gate = createRequestGate(
    SCAN_REQUEST_CONCURRENCY,
    SCAN_BATCH_PACE_MS,
    runtime.sleep ?? defaultSleep,
  );

  const scannedRows = (
    await mapPool(candidates, SCAN_REQUEST_CONCURRENCY, async (market) => {
      try {
        const book = await gate(() => client.getDepth(market.symbol, "50"));
        const k15 = await gate(() => client.getKlines(market.symbol, "15m", 200));
        const k1h = await gate(() => client.getKlines(market.symbol, "1h", 200));
        const k4h = await gate(() => client.getKlines(market.symbol, "4h", 120));

        const metrics = analyzeBook(book);
        const m15 = trendSnapshot(k15);
        const h1 = trendSnapshot(k1h);
        const h4 = trendSnapshot(k4h);
        const vwap24h = vwap(last24hKlines(k15));
        const long = scoreDirection({
          direction: "LONG",
          m15,
          h1,
          h4,
          vwap24h,
          mark: market.markPrice,
          book: metrics,
          funding8h: market.fundingRate8h,
        });
        const short = scoreDirection({
          direction: "SHORT",
          m15,
          h1,
          h4,
          vwap24h,
          mark: market.markPrice,
          book: metrics,
          funding8h: market.fundingRate8h,
        });
        const row: ScanRow = {
          symbol: market.symbol,
          markPrice: market.markPrice,
          quoteVolume24h: market.quoteVolume24h,
          spreadBps: metrics?.spreadBps ?? 0,
          imbalance05: metrics?.imbalance05 ?? 0,
          fundingRate8h: market.fundingRate8h,
          vwap24h,
          rsi14_15m: m15.rsi14,
          atr14_15m: m15.atr14,
          ema: { m15, h1, h4 },
          book: metrics,
          longScore: long.score,
          shortScore: short.score,
        };
        return { row, long, short, market, m15 };
      } catch {
        return undefined;
      }
    })
  ).filter((item): item is NonNullable<typeof item> => item !== undefined);

  const longSetups = scannedRows
    .map((item) =>
      buildSetup({
        symbol: item.market.symbol,
        direction: "LONG",
        score: item.long.score,
        reasons: item.long.reasons,
        mark: item.market.markPrice,
        atr: item.m15.atr14,
        policyMaxLeverage: policyMax,
      }),
    )
    .sort((a, b) => b.score - a.score)
    .slice(0, topN);

  const shortSetups = scannedRows
    .map((item) =>
      buildSetup({
        symbol: item.market.symbol,
        direction: "SHORT",
        score: item.short.score,
        reasons: item.short.reasons,
        mark: item.market.markPrice,
        atr: item.m15.atr14,
        policyMaxLeverage: policyMax,
      }),
    )
    .sort((a, b) => b.score - a.score)
    .slice(0, topN);

  const hedgeSetups: HedgeSetup[] = scannedRows
    .map((item) => {
      const long = buildSetup({
        symbol: item.market.symbol,
        direction: "LONG",
        score: item.long.score,
        reasons: item.long.reasons,
        mark: item.market.markPrice,
        atr: item.m15.atr14,
        policyMaxLeverage: Math.min(policyMax, 3),
      });
      const short = buildSetup({
        symbol: item.market.symbol,
        direction: "SHORT",
        score: item.short.score,
        reasons: item.short.reasons,
        mark: item.market.markPrice,
        atr: item.m15.atr14,
        policyMaxLeverage: Math.min(policyMax, 3),
      });
      const disagreement = Math.abs(item.long.score - item.short.score) <= 8;
      const highVol = (item.m15.atr14 ?? 0) / item.market.markPrice >= 0.012;
      const score = (item.long.score + item.short.score) / 2 + (highVol ? 6 : 0) + (disagreement ? 5 : 0);
      const reasons = [
        disagreement
          ? "Long and short scores are close, so a hedged inventory can harvest range"
          : "Directional scores diverged; hedge only if you want inventory on both sides",
        highVol ? "Elevated 15m ATR favors defined-risk hedge brackets" : "Volatility is moderate",
      ];
      return { symbol: item.market.symbol, score: Number(score.toFixed(2)), long, short, reasons };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, topN);

  return {
    scanned: scannedRows.length,
    universe: universe.length,
    rows: scannedRows.map((item) => item.row).sort((a, b) => b.quoteVolume24h - a.quoteVolume24h),
    longSetups,
    shortSetups,
    hedgeSetups,
  };
}
