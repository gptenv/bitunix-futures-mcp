import type { Kline, OrderBook } from "../bitunix/types.js";
import { bps } from "../util/numbers.js";

export function ema(values: number[], period: number): number[] {
  if (period <= 0) throw new Error("EMA period must be positive");
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = [];
  let prev = values[0] ?? 0;
  out.push(prev);
  for (let i = 1; i < values.length; i += 1) {
    const price = values[i] ?? prev;
    prev = price * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

export function lastEma(values: number[], period: number): number | undefined {
  if (values.length < period) return undefined;
  const series = ema(values, period);
  return series[series.length - 1];
}

export function rsi(values: number[], period = 14): number | undefined {
  if (values.length <= period) return undefined;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i += 1) {
    const delta = (values[i] ?? 0) - (values[i - 1] ?? 0);
    if (delta >= 0) gain += delta;
    else loss -= delta;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  for (let i = period + 1; i < values.length; i += 1) {
    const delta = (values[i] ?? 0) - (values[i - 1] ?? 0);
    const up = delta > 0 ? delta : 0;
    const down = delta < 0 ? -delta : 0;
    avgGain = (avgGain * (period - 1) + up) / period;
    avgLoss = (avgLoss * (period - 1) + down) / period;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

export function atr(klines: Kline[], period = 14): number | undefined {
  if (klines.length <= period) return undefined;
  const ranges: number[] = [];
  for (let i = 1; i < klines.length; i += 1) {
    const current = klines[i];
    const prev = klines[i - 1];
    if (!current || !prev) continue;
    const tr = Math.max(
      current.high - current.low,
      Math.abs(current.high - prev.close),
      Math.abs(current.low - prev.close),
    );
    ranges.push(tr);
  }
  if (ranges.length < period) return undefined;
  let value = ranges.slice(0, period).reduce((sum, item) => sum + item, 0) / period;
  for (let i = period; i < ranges.length; i += 1) {
    value = (value * (period - 1) + (ranges[i] ?? 0)) / period;
  }
  return value;
}

export function vwap(klines: Kline[]): number | undefined {
  let pv = 0;
  let volume = 0;
  for (const candle of klines) {
    const typical = (candle.high + candle.low + candle.close) / 3;
    const vol = candle.baseVol > 0 ? candle.baseVol : candle.quoteVol;
    pv += typical * vol;
    volume += vol;
  }
  if (volume <= 0) return undefined;
  return pv / volume;
}

export function last24hKlines(klines: Kline[], nowMs: number = Date.now()): Kline[] {
  const cutoff = nowMs - 24 * 60 * 60 * 1000;
  const window = klines.filter((candle) => candle.time >= cutoff);
  return window.length > 0 ? window : klines.slice(-96);
}

export interface BookMetrics {
  bestBid: number;
  bestAsk: number;
  mid: number;
  spreadBps: number;
  bidNotional05: number;
  askNotional05: number;
  imbalance05: number;
  bidWall?: { price: number; qty: number; notional: number };
  askWall?: { price: number; qty: number; notional: number };
}

export function analyzeBook(book: OrderBook): BookMetrics | undefined {
  const bestBid = book.bids[0]?.price;
  const bestAsk = book.asks[0]?.price;
  if (!bestBid || !bestAsk || bestBid <= 0 || bestAsk <= 0) return undefined;
  const mid = (bestBid + bestAsk) / 2;
  const spreadBps = bps(bestAsk - bestBid, mid);
  const lower = mid * 0.995;
  const upper = mid * 1.005;

  const bidNotional05 = book.bids
    .filter((level) => level.price >= lower)
    .reduce((sum, level) => sum + level.price * level.qty, 0);
  const askNotional05 = book.asks
    .filter((level) => level.price <= upper)
    .reduce((sum, level) => sum + level.price * level.qty, 0);
  const denom = bidNotional05 + askNotional05;
  const imbalance05 = denom === 0 ? 0 : (bidNotional05 - askNotional05) / denom;

  const bidWall = largestWall(book.bids);
  const askWall = largestWall(book.asks);

  return {
    bestBid,
    bestAsk,
    mid,
    spreadBps,
    bidNotional05,
    askNotional05,
    imbalance05,
    bidWall,
    askWall,
  };
}

function largestWall(
  levels: Array<{ price: number; qty: number }>,
): { price: number; qty: number; notional: number } | undefined {
  let best: { price: number; qty: number; notional: number } | undefined;
  for (const level of levels) {
    const notional = level.price * level.qty;
    if (!best || notional > best.notional) {
      best = { price: level.price, qty: level.qty, notional };
    }
  }
  return best;
}

export function normalizeFundingTo8h(rate: number, intervalHours: number): number {
  if (!Number.isFinite(rate)) return 0;
  const hours = intervalHours > 0 ? intervalHours : 8;
  return rate * (8 / hours);
}

export interface TrendSnapshot {
  ema9?: number;
  ema21?: number;
  ema50?: number;
  rsi14?: number;
  atr14?: number;
  close?: number;
}

export function trendSnapshot(klines: Kline[]): TrendSnapshot {
  const closes = klines.map((candle) => candle.close);
  return {
    ema9: lastEma(closes, 9),
    ema21: lastEma(closes, 21),
    ema50: lastEma(closes, 50),
    rsi14: rsi(closes, 14),
    atr14: atr(klines, 14),
    close: closes[closes.length - 1],
  };
}

export function trendBias(snapshot: TrendSnapshot): "LONG" | "SHORT" | "NEUTRAL" {
  if (snapshot.ema9 === undefined || snapshot.ema21 === undefined || snapshot.ema50 === undefined) {
    return "NEUTRAL";
  }
  if (snapshot.ema9 > snapshot.ema21 && snapshot.ema21 > snapshot.ema50) return "LONG";
  if (snapshot.ema9 < snapshot.ema21 && snapshot.ema21 < snapshot.ema50) return "SHORT";
  return "NEUTRAL";
}
