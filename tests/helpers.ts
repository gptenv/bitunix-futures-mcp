import { BitunixClient, type FetchLike } from "../src/bitunix/client.js";
import { MemoryPolicyStore } from "../src/policy/store.js";
import { DEFAULT_RISK_POLICY, type RiskPolicy } from "../src/policy/schema.js";
import { TradingEngine } from "../src/trading/engine.js";

export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ code: 0, data, msg: "Success" }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function createMockFetch(
  handler: (req: RecordedRequest) => unknown | Promise<unknown>,
): {
  fetchImpl: FetchLike;
  calls: RecordedRequest[];
} {
  const calls: RecordedRequest[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const headers = new Headers(init?.headers);
    const recorded: RecordedRequest = {
      url: String(input),
      method: (init?.method ?? "GET").toUpperCase(),
      headers: Object.fromEntries(headers.entries()),
      body: typeof init?.body === "string" ? init.body : undefined,
    };
    calls.push(recorded);
    const data = await handler(recorded);
    if (data instanceof Response) return data;
    return jsonResponse(data);
  };
  return { fetchImpl, calls };
}

export const SAMPLE_PAIR = {
  symbol: "SOLUSDT",
  base: "SOL",
  quote: "USDT",
  minTradeVolume: "0.1",
  maxLimitOrderVolume: "1000000",
  maxMarketOrderVolume: "10000",
  basePrecision: 2,
  quotePrecision: 2,
  maxLeverage: 100,
  minLeverage: 1,
  defaultLeverage: 10,
  defaultMarginMode: "2",
  symbolStatus: "OPEN",
  isApiSupported: true,
};

export const SAMPLE_TICKER = {
  symbol: "SOLUSDT",
  markPrice: "140.00",
  lastPrice: "140.00",
  open: "138.00",
  last: "140.00",
  quoteVol: "25000000",
  baseVol: "180000",
  high: "145",
  low: "135",
};

export async function createTestEngine(options?: {
  policy?: Partial<RiskPolicy>;
  credentials?: boolean;
  handler?: (req: RecordedRequest) => unknown;
}): Promise<{
  engine: TradingEngine;
  client: BitunixClient;
  store: MemoryPolicyStore;
  calls: RecordedRequest[];
}> {
  const store = new MemoryPolicyStore({ ...DEFAULT_RISK_POLICY, ...(options?.policy ?? {}) });

  const { fetchImpl, calls } = createMockFetch((req) => {
    if (options?.handler) {
      const custom = options.handler(req);
      if (custom !== undefined) return custom;
    }
    const url = new URL(req.url);
    if (url.pathname.endsWith("/trading_pairs")) return [SAMPLE_PAIR];
    if (url.pathname.endsWith("/tickers")) return [SAMPLE_TICKER];
    if (url.pathname.endsWith("/account") && !url.pathname.includes("change_")) {
      return [
        {
          marginCoin: "USDT",
          available: "500",
          frozen: "0",
          margin: "40",
          transfer: "500",
          positionMode: "HEDGE",
          crossUnrealizedPNL: "0",
          isolationUnrealizedPNL: "-2",
          bonus: "0",
        },
      ];
    }
    if (url.pathname.endsWith("/get_pending_positions")) {
      return [
        {
          positionId: "pos-1",
          symbol: "SOLUSDT",
          qty: "1.5",
          side: "LONG",
          marginMode: "ISOLATION",
          positionMode: "HEDGE",
          leverage: 5,
          margin: "40",
          unrealizedPNL: "-2",
          liqPrice: "90",
          avgOpenPrice: "138",
        },
      ];
    }
    if (url.pathname.endsWith("/get_history_orders")) {
      return { orderList: [{ orderId: "h1", symbol: "SOLUSDT", qty: "1", side: "BUY", realizedPNL: "-3" }], total: 1 };
    }
    if (url.pathname.endsWith("/get_leverage_margin_mode")) {
      return { symbol: "SOLUSDT", marginCoin: "USDT", leverage: 5, marginMode: "ISOLATION" };
    }
    if (url.pathname.endsWith("/place_order")) {
      return { orderId: "ord-1", clientId: "cli-1" };
    }
    if (url.pathname.endsWith("/batch_order")) {
      return { successList: [{ id: "ord-l", clientId: "l" }, { id: "ord-s", clientId: "s" }], failureList: [] };
    }
    if (url.pathname.endsWith("/change_leverage") || url.pathname.endsWith("/change_margin_mode")) {
      return { ok: true };
    }
    if (url.pathname.endsWith("/flash_close_position")) {
      return { positionId: "pos-1" };
    }
    if (url.pathname.endsWith("/cancel_orders")) {
      return { successList: [{ orderId: "ord-1" }], failureList: [] };
    }
    return {};
  });

  const credentials = options?.credentials ?? true;
  const client = new BitunixClient({
    baseUrl: "https://fapi.bitunix.com",
    apiKey: credentials ? "test-key" : undefined,
    apiSecret: credentials ? "test-secret" : undefined,
    fetchImpl,
    now: () => 1_700_000_000_000,
    nonceFactory: () => "0123456789abcdef0123456789abcdef",
    paceMs: 0,
    sleep: async () => undefined,
  });

  return {
    engine: new TradingEngine(client, store),
    client,
    store,
    calls,
  };
}
