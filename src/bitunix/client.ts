import { compactJson, createNonce, createTimestamp, serializeQueryParams, signRequest, type QueryValue } from "./sign.js";
import type {
  BitunixEnvelope,
  DepthLimit,
  FundingRate,
  FuturesAccount,
  FuturesOrder,
  Kline,
  KlineInterval,
  LeverageMarginMode,
  OrderBook,
  OrderListResponse,
  PendingPosition,
  PlaceOrderRequest,
  PlaceOrderResult,
  Ticker,
  TradingPair,
} from "./types.js";
import { toNumber } from "../util/numbers.js";

export class BitunixApiError extends Error {
  readonly code: number | undefined;
  readonly httpStatus: number | undefined;

  constructor(message: string, options?: { code?: number; httpStatus?: number }) {
    super(message);
    this.name = "BitunixApiError";
    this.code = options?.code;
    this.httpStatus = options?.httpStatus;
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface BitunixClientOptions {
  baseUrl: string;
  apiKey?: string;
  apiSecret?: string;
  fetchImpl?: FetchLike;
  now?: () => number;
  nonceFactory?: () => string;
}

interface RequestOptions {
  query?: Record<string, QueryValue | undefined | null>;
  body?: unknown;
  auth?: boolean;
}

function parseDepthSide(raw: unknown): { price: number; qty: number }[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((level) => {
      if (!Array.isArray(level) || level.length < 2) return undefined;
      return { price: toNumber(level[0]), qty: toNumber(level[1]) };
    })
    .filter((level): level is { price: number; qty: number } => Boolean(level));
}

export class BitunixClient {
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly apiSecret: string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly nonceFactory: () => string;

  constructor(options: BitunixClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.apiSecret = options.apiSecret;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.nonceFactory = options.nonceFactory ?? createNonce;
  }

  hasCredentials(): boolean {
    return Boolean(this.apiKey && this.apiSecret);
  }

  requireCredentials(): { apiKey: string; apiSecret: string } {
    if (!this.apiKey || !this.apiSecret) {
      throw new BitunixApiError(
        "Private Bitunix endpoints require BITUNIX_API_KEY and BITUNIX_API_SECRET",
      );
    }
    return { apiKey: this.apiKey, apiSecret: this.apiSecret };
  }

  async getTradingPairs(symbols?: string[]): Promise<TradingPair[]> {
    const query = symbols && symbols.length > 0 ? { symbols: symbols.join(",") } : undefined;
    return this.request<TradingPair[]>("GET", "/api/v1/futures/market/trading_pairs", { query });
  }

  async getTickers(symbols?: string[]): Promise<Ticker[]> {
    const query = symbols && symbols.length > 0 ? { symbols: symbols.join(",") } : undefined;
    return this.request<Ticker[]>("GET", "/api/v1/futures/market/tickers", { query });
  }

  async getDepth(symbol: string, limit: DepthLimit = "50"): Promise<OrderBook> {
    const data = await this.request<{ asks: unknown; bids: unknown }>(
      "GET",
      "/api/v1/futures/market/depth",
      { query: { symbol, limit } },
    );
    return {
      asks: parseDepthSide(data.asks),
      bids: parseDepthSide(data.bids),
    };
  }

  async getKlines(symbol: string, interval: KlineInterval, limit = 200): Promise<Kline[]> {
    const data = await this.request<Array<Record<string, unknown>>>(
      "GET",
      "/api/v1/futures/market/kline",
      { query: { symbol, interval, limit } },
    );
    return (data ?? [])
      .map((row) => ({
        open: toNumber(row.open),
        high: toNumber(row.high),
        low: toNumber(row.low),
        close: toNumber(row.close),
        quoteVol: toNumber(row.quoteVol),
        baseVol: toNumber(row.baseVol),
        time: toNumber(row.time),
      }))
      .sort((a, b) => a.time - b.time);
  }

  async getFundingRatesBatch(): Promise<FundingRate[]> {
    return this.request<FundingRate[]>("GET", "/api/v1/futures/market/funding_rate/batch");
  }

  async getFundingRate(symbol: string): Promise<FundingRate[]> {
    return this.request<FundingRate[]>("GET", "/api/v1/futures/market/funding_rate", {
      query: { symbol },
    });
  }

  async getAccount(marginCoin = "USDT"): Promise<FuturesAccount> {
    const data = await this.request<FuturesAccount[] | FuturesAccount>(
      "GET",
      "/api/v1/futures/account",
      { query: { marginCoin }, auth: true },
    );
    if (Array.isArray(data)) {
      const match = data.find((row) => row.marginCoin === marginCoin) ?? data[0];
      if (!match) {
        throw new BitunixApiError("Account response did not include a margin coin row");
      }
      return match;
    }
    return data;
  }

  async getPendingPositions(symbol?: string, positionId?: string): Promise<PendingPosition[]> {
    const data = await this.request<PendingPosition[] | { positionList?: PendingPosition[] }>(
      "GET",
      "/api/v1/futures/position/get_pending_positions",
      {
        query: {
          ...(symbol ? { symbol } : {}),
          ...(positionId ? { positionId } : {}),
        },
        auth: true,
      },
    );
    if (Array.isArray(data)) return data;
    return data.positionList ?? [];
  }

  async getPendingOrders(params: {
    symbol?: string;
    orderId?: string;
    clientId?: string;
    limit?: number;
    skip?: number;
  } = {}): Promise<OrderListResponse> {
    const data = await this.request<OrderListResponse | FuturesOrder[]>(
      "GET",
      "/api/v1/futures/trade/get_pending_orders",
      {
        query: {
          ...(params.symbol ? { symbol: params.symbol } : {}),
          ...(params.orderId ? { orderId: params.orderId } : {}),
          ...(params.clientId ? { clientId: params.clientId } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.skip !== undefined ? { skip: params.skip } : {}),
        },
        auth: true,
      },
    );
    if (Array.isArray(data)) {
      return { orderList: data, total: data.length };
    }
    return {
      orderList: data.orderList ?? [],
      total: data.total ?? data.orderList?.length ?? 0,
    };
  }

  async getHistoryOrders(params: {
    symbol?: string;
    startTime?: number;
    endTime?: number;
    limit?: number;
    skip?: number;
  } = {}): Promise<OrderListResponse> {
    const data = await this.request<OrderListResponse | FuturesOrder[]>(
      "GET",
      "/api/v1/futures/trade/get_history_orders",
      {
        query: {
          ...(params.symbol ? { symbol: params.symbol } : {}),
          ...(params.startTime !== undefined ? { startTime: params.startTime } : {}),
          ...(params.endTime !== undefined ? { endTime: params.endTime } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : { limit: 100 }),
          ...(params.skip !== undefined ? { skip: params.skip } : {}),
        },
        auth: true,
      },
    );
    if (Array.isArray(data)) {
      return { orderList: data, total: data.length };
    }
    return {
      orderList: data.orderList ?? [],
      total: data.total ?? data.orderList?.length ?? 0,
    };
  }

  async getLeverageMarginMode(symbol: string, marginCoin = "USDT"): Promise<LeverageMarginMode> {
    return this.request<LeverageMarginMode>(
      "GET",
      "/api/v1/futures/account/get_leverage_margin_mode",
      { query: { symbol, marginCoin }, auth: true },
    );
  }

  async changeLeverage(symbol: string, leverage: number, marginCoin = "USDT"): Promise<unknown> {
    return this.request("POST", "/api/v1/futures/account/change_leverage", {
      body: { symbol, leverage, marginCoin },
      auth: true,
    });
  }

  async changeMarginMode(
    symbol: string,
    marginMode: "ISOLATION" | "CROSS",
    marginCoin = "USDT",
  ): Promise<unknown> {
    return this.request("POST", "/api/v1/futures/account/change_margin_mode", {
      body: { marginMode, symbol, marginCoin },
      auth: true,
    });
  }

  async changePositionMode(positionMode: "ONE_WAY" | "HEDGE"): Promise<unknown> {
    return this.request("POST", "/api/v1/futures/account/change_position_mode", {
      body: { positionMode },
      auth: true,
    });
  }

  async placeOrder(order: PlaceOrderRequest): Promise<PlaceOrderResult> {
    return this.request<PlaceOrderResult>("POST", "/api/v1/futures/trade/place_order", {
      body: order,
      auth: true,
    });
  }

  async batchOrder(symbol: string, orderList: PlaceOrderRequest[]): Promise<unknown> {
    return this.request("POST", "/api/v1/futures/trade/batch_order", {
      body: {
        symbol,
        orderList: orderList.map(({ symbol: _symbol, ...rest }) => rest),
      },
      auth: true,
    });
  }

  async cancelOrders(
    symbol: string,
    orderList: Array<{ orderId?: string; clientId?: string }>,
  ): Promise<unknown> {
    return this.request("POST", "/api/v1/futures/trade/cancel_orders", {
      body: { symbol, orderList },
      auth: true,
    });
  }

  async flashClosePosition(positionId: string): Promise<unknown> {
    return this.request("POST", "/api/v1/futures/trade/flash_close_position", {
      body: { positionId },
      auth: true,
    });
  }

  async placePositionTpsl(body: {
    symbol: string;
    positionId: string;
    tpPrice?: string;
    tpStopType?: "LAST_PRICE" | "MARK_PRICE";
    slPrice?: string;
    slStopType?: "LAST_PRICE" | "MARK_PRICE";
  }): Promise<unknown> {
    return this.request("POST", "/api/v1/futures/tpsl/position/place_order", {
      body,
      auth: true,
    });
  }

  async modifyPositionTpsl(body: {
    symbol: string;
    positionId: string;
    tpPrice?: string;
    tpStopType?: "LAST_PRICE" | "MARK_PRICE";
    slPrice?: string;
    slStopType?: "LAST_PRICE" | "MARK_PRICE";
  }): Promise<unknown> {
    return this.request("POST", "/api/v1/futures/tpsl/position/modify_order", {
      body,
      auth: true,
    });
  }

  async request<T>(method: "GET" | "POST", path: string, options: RequestOptions = {}): Promise<T> {
    const query = options.query ?? {};
    const queryString = serializeQueryParams(query);
    const bodyString =
      method === "POST" && options.body !== undefined ? compactJson(options.body) : "";

    const url = new URL(path, `${this.baseUrl}/`);
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      url.searchParams.set(key, String(value));
    }

    const headers: Record<string, string> = {
      language: "en-US",
      "Content-Type": "application/json",
    };

    if (options.auth) {
      const { apiKey, apiSecret } = this.requireCredentials();
      const nonce = this.nonceFactory();
      const timestamp = createTimestamp(this.now());
      const { sign } = await signRequest({
        nonce,
        timestamp,
        apiKey,
        secretKey: apiSecret,
        queryParams: queryString,
        body: bodyString,
      });
      headers["api-key"] = apiKey;
      headers.nonce = nonce;
      headers.timestamp = timestamp;
      headers.sign = sign;
    }

    const init: RequestInit = {
      method,
      headers,
    };
    if (method === "POST") {
      init.body = bodyString;
    }

    const response = await this.fetchImpl(url.toString(), init);
    const text = await response.text();
    let parsed: BitunixEnvelope<T> | undefined;
    try {
      parsed = text ? (JSON.parse(text) as BitunixEnvelope<T>) : undefined;
    } catch {
      throw new BitunixApiError(`Bitunix returned non-JSON response for ${path}`, {
        httpStatus: response.status,
      });
    }

    if (!response.ok) {
      throw new BitunixApiError(
        `Bitunix HTTP ${response.status} for ${path}: ${parsed?.msg ?? text.slice(0, 200)}`,
        { httpStatus: response.status, code: parsed?.code },
      );
    }

    if (!parsed) {
      throw new BitunixApiError(`Empty Bitunix response for ${path}`, {
        httpStatus: response.status,
      });
    }

    if (parsed.code !== 0) {
      throw new BitunixApiError(`Bitunix error ${parsed.code} for ${path}: ${parsed.msg}`, {
        code: parsed.code,
        httpStatus: response.status,
      });
    }

    return parsed.data;
  }
}
