import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BitunixClient } from "../src/bitunix/client.js";
import { DEFAULT_RISK_POLICY } from "../src/policy/schema.js";
import { atr, ema, rsi, vwap } from "../src/scanner/indicators.js";
import { deepScanCandidateLimit, listMarkets, scanFutures } from "../src/scanner/scan.js";
import { createMockFetch, SAMPLE_PAIR, SAMPLE_TICKER } from "./helpers.js";

function candles(count: number, start = 100): Array<Record<string, string | number>> {
  return Array.from({ length: count }, (_, index) => {
    const close = start + index * 0.4;
    return {
      open: String(close - 0.2),
      high: String(close + 0.5),
      low: String(close - 0.6),
      close: String(close),
      quoteVol: "10000",
      baseVol: "80",
      time: 1_700_000_000_000 + index * 15 * 60 * 1000,
    };
  }).reverse();
}

describe("indicators", () => {
  it("computes EMA, RSI, ATR, and VWAP on a rising series", () => {
    const closes = Array.from({ length: 60 }, (_, i) => 100 + i);
    const series = ema(closes, 9);
    assert.equal(series.length, 60);
    assert.ok((series[59] ?? 0) > (series[0] ?? 0));
    const rsiValue = rsi(closes, 14);
    assert.ok(rsiValue !== undefined && rsiValue > 70);
    const klines = closes.map((close, i) => ({
      open: close - 0.2,
      high: close + 0.4,
      low: close - 0.5,
      close,
      quoteVol: 1000,
      baseVol: 10,
      time: i,
    }));
    assert.ok((atr(klines, 14) ?? 0) > 0);
    assert.ok((vwap(klines) ?? 0) > 100);
  });
});

describe("market list and scanner", () => {
  it("filters altcoin USDT markets by volume and attaches funding", async () => {
    const { fetchImpl } = createMockFetch((req) => {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/trading_pairs")) {
        return [
          { ...SAMPLE_PAIR, symbol: "BTCUSDT", base: "BTC" },
          SAMPLE_PAIR,
          { ...SAMPLE_PAIR, symbol: "TINYUSDT", base: "TINY" },
        ];
      }
      if (url.pathname.endsWith("/tickers")) {
        return [
          { ...SAMPLE_TICKER, symbol: "BTCUSDT", quoteVol: "900000000" },
          SAMPLE_TICKER,
          { ...SAMPLE_TICKER, symbol: "TINYUSDT", quoteVol: "10" },
        ];
      }
      if (url.pathname.endsWith("/funding_rate/batch")) {
        return [
          { symbol: "SOLUSDT", fundingRate: "0.0004", fundingInterval: 4, markPrice: "140", lastPrice: "140", indexPrice: "140", nextFundingTime: 1 },
        ];
      }
      return [];
    });
    const client = new BitunixClient({ baseUrl: "https://fapi.bitunix.com", fetchImpl, paceMs: 0 });
    const rows = await listMarkets(client, { altcoinOnly: true, minQuoteVolume24h: 1_000_000 });
    assert.deepEqual(rows.map((row) => row.symbol), ["SOLUSDT"]);
    assert.equal(rows[0]?.fundingRate8h, 0.0008);
    assert.equal(rows[0]?.maxLeverage, 100);
  });

  it("ranks long/short/hedge setups from mocked books and klines", async () => {
    const { fetchImpl } = createMockFetch((req) => {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/trading_pairs")) return [SAMPLE_PAIR];
      if (url.pathname.endsWith("/tickers")) return [SAMPLE_TICKER];
      if (url.pathname.endsWith("/funding_rate/batch")) {
        return [{ symbol: "SOLUSDT", fundingRate: "-0.0001", fundingInterval: 8, markPrice: "140", lastPrice: "140", indexPrice: "140", nextFundingTime: 1 }];
      }
      if (url.pathname.endsWith("/depth")) {
        return {
          asks: [["140.10", "20"], ["140.20", "10"]],
          bids: [["140.00", "40"], ["139.90", "15"]],
        };
      }
      if (url.pathname.endsWith("/kline")) return candles(80, 120);
      return [];
    });
    const client = new BitunixClient({ baseUrl: "https://fapi.bitunix.com", fetchImpl, paceMs: 0 });
    const result = await scanFutures(client, DEFAULT_RISK_POLICY, { altcoinOnly: true, topN: 3, minQuoteVolume24h: 0 });
    assert.equal(result.scanned, 1);
    assert.equal(result.longSetups[0]?.symbol, "SOLUSDT");
    assert.ok((result.longSetups[0]?.suggestedLeverage ?? 99) <= 5);
    assert.ok((result.longSetups[0]?.stopLoss ?? 0) < (result.longSetups[0]?.entry ?? 0));
    assert.equal(result.hedgeSetups[0]?.long.direction, "LONG");
    assert.equal(result.hedgeSetups[0]?.short.direction, "SHORT");
  });

  it("excludes tokenized metals, equities, and ETFs only when altcoinOnly is true", async () => {
    const pairs = [
      { ...SAMPLE_PAIR, symbol: "BTCUSDT", base: "BTC" },
      SAMPLE_PAIR,
      { ...SAMPLE_PAIR, symbol: "XAUUSDT", base: "XAU" },
      { ...SAMPLE_PAIR, symbol: "XAGUSDT", base: "XAG" },
      { ...SAMPLE_PAIR, symbol: "ANTHROPICUSDT", base: "ANTHROPIC" },
      { ...SAMPLE_PAIR, symbol: "SOXLUSDT", base: "SOXL" },
      { ...SAMPLE_PAIR, symbol: "SOXSUSDT", base: "SOXS" },
      { ...SAMPLE_PAIR, symbol: "KORUUSDT", base: "KORU" },
    ];
    const tickers = pairs.map((pair) => ({ ...SAMPLE_TICKER, symbol: pair.symbol, quoteVol: "25000000" }));
    const { fetchImpl } = createMockFetch((req) => {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/trading_pairs")) return pairs;
      if (url.pathname.endsWith("/tickers")) return tickers;
      if (url.pathname.endsWith("/funding_rate/batch")) return [];
      return [];
    });
    const client = new BitunixClient({ baseUrl: "https://fapi.bitunix.com", fetchImpl, paceMs: 0 });

    const altcoins = await listMarkets(client, { altcoinOnly: true, minQuoteVolume24h: 0 });
    assert.deepEqual(altcoins.map((row) => row.symbol), ["SOLUSDT"]);

    const all = await listMarkets(client, { altcoinOnly: false, minQuoteVolume24h: 0 });
    assert.deepEqual(
      all.map((row) => row.symbol).sort(),
      ["ANTHROPICUSDT", "BTCUSDT", "KORUUSDT", "SOLUSDT", "SOXLUSDT", "SOXSUSDT", "XAGUSDT", "XAUUSDT"],
    );
  });

  it("skips isApiSupported=false pairs and caps the deep-scan candidate set", async () => {
    assert.equal(deepScanCandidateLimit(1), 12);
    assert.equal(deepScanCandidateLimit(4), 12);
    assert.equal(deepScanCandidateLimit(8), 20);
    assert.equal(deepScanCandidateLimit(20), 20);

    const pairs = [
      { ...SAMPLE_PAIR, symbol: "BLOCKEDUSDT", base: "BLOCKED", isApiSupported: false },
      ...Array.from({ length: 24 }, (_, index) => ({
        ...SAMPLE_PAIR,
        symbol: `ALT${index}USDT`,
        base: `ALT${index}`,
      })),
    ];
    const tickers = pairs.map((pair, index) => ({
      ...SAMPLE_TICKER,
      symbol: pair.symbol,
      quoteVol: String(50_000_000 - index * 1000),
    }));
    const klineSymbols = new Set<string>();
    const { fetchImpl } = createMockFetch((req) => {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/trading_pairs")) return pairs;
      if (url.pathname.endsWith("/tickers")) return tickers;
      if (url.pathname.endsWith("/funding_rate/batch")) return [];
      if (url.pathname.endsWith("/depth")) {
        return { asks: [["140.10", "20"]], bids: [["140.00", "40"]] };
      }
      if (url.pathname.endsWith("/kline")) {
        klineSymbols.add(url.searchParams.get("symbol") ?? "");
        return candles(40, 120);
      }
      return [];
    });
    const client = new BitunixClient({ baseUrl: "https://fapi.bitunix.com", fetchImpl, paceMs: 0 });
    const result = await scanFutures(
      client,
      DEFAULT_RISK_POLICY,
      { altcoinOnly: true, topN: 8, minQuoteVolume24h: 0 },
      { sleep: async () => undefined },
    );

    assert.equal(result.universe, 24);
    assert.equal(klineSymbols.has("BLOCKEDUSDT"), false);
    assert.equal(klineSymbols.size, 20);
    assert.equal(result.scanned, 20);
  });

  it("throttles kline and depth fetches and skips a symbol that keeps failing", async () => {
    const pairs = [
      SAMPLE_PAIR,
      { ...SAMPLE_PAIR, symbol: "ADAUSDT", base: "ADA" },
      { ...SAMPLE_PAIR, symbol: "DOGEUSDT", base: "DOGE" },
    ];
    const tickers = pairs.map((pair, index) => ({
      ...SAMPLE_TICKER,
      symbol: pair.symbol,
      quoteVol: String(40_000_000 - index * 1000),
    }));
    let inFlight = 0;
    let maxInFlight = 0;
    const sleeps: number[] = [];
    const { fetchImpl } = createMockFetch(async (req) => {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/trading_pairs")) return pairs;
      if (url.pathname.endsWith("/tickers")) return tickers;
      if (url.pathname.endsWith("/funding_rate/batch")) return [];
      if (url.pathname.endsWith("/kline") && url.searchParams.get("symbol") === "DOGEUSDT") {
        return new Response(JSON.stringify({ code: 10006, msg: "request too frequently", data: null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.pathname.endsWith("/depth") || url.pathname.endsWith("/kline")) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return url.pathname.endsWith("/depth")
          ? { asks: [["140.10", "20"]], bids: [["140.00", "40"]] }
          : candles(40, 120);
      }
      return [];
    });
    const client = new BitunixClient({
      baseUrl: "https://fapi.bitunix.com",
      fetchImpl,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const result = await scanFutures(
      client,
      DEFAULT_RISK_POLICY,
      { altcoinOnly: true, topN: 3, minQuoteVolume24h: 0 },
      {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    );

    assert.ok(maxInFlight <= 2);
    assert.ok(sleeps.includes(200));
    assert.deepEqual(
      sleeps.filter((ms) => ms === 500 || ms === 1500 || ms === 3000),
      [500, 1500, 3000],
    );
    assert.equal(result.scanned, 2);
    assert.deepEqual(result.rows.map((row) => row.symbol).sort(), ["ADAUSDT", "SOLUSDT"]);
  });
});
