import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { BitunixClient } from "../bitunix/client.js";
import { HARD_MAX_LEVERAGE, riskPolicyPatchSchema } from "../policy/schema.js";
import type { PolicyStore } from "../policy/store.js";
import { listMarkets, scanFutures } from "../scanner/scan.js";
import { serializeEngineError, TradingEngine } from "../trading/engine.js";
import { errorResult, jsonResult } from "./result.js";

const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;
const writeSafe = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
const destructive = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;

const sourceSchema = z.enum(["interactive", "automated"]).optional();

export interface ServerDeps {
  client: BitunixClient;
  policies: PolicyStore;
  engine: TradingEngine;
  secrets?: readonly string[];
}

export function createMcpServer(deps: ServerDeps): McpServer {
  const secrets = deps.secrets ?? [];
  const runTool = async (fn: () => Promise<unknown>) => {
    try {
      return jsonResult(await fn(), false, secrets);
    } catch (error) {
      const serialized = serializeEngineError(error);
      if (serialized.checks) {
        return jsonResult(serialized, true, secrets);
      }
      return errorResult(error, secrets);
    }
  };

  const server = new McpServer({
    name: "bitunix-futures-mcp",
    version: "1.0.0",
  });

  server.registerTool(
    "bitunix_list_markets",
    {
      title: "List Bitunix futures markets",
      description:
        "List Bitunix USDT perpetual markets with precision, minTradeVolume, maxLeverage, mark price, and funding. Filter by altcoin-only, USDT perpetuals, and minimum 24h quote volume.",
      inputSchema: {
        altcoinOnly: z
          .boolean()
          .optional()
          .describe("Exclude BTCUSDT, ETHUSDT, and tokenized metals, equities, and ETFs"),
        usdtPerpetualsOnly: z.boolean().optional().describe("Restrict to USDT-quoted perpetuals. Default true."),
        minQuoteVolume24h: z.number().nonnegative().optional(),
        symbols: z.array(z.string()).optional(),
      },
      annotations: readOnly,
    },
    async (args) =>
      runTool(() =>
        listMarkets(deps.client, {
          altcoinOnly: args.altcoinOnly,
          usdtPerpetualsOnly: args.usdtPerpetualsOnly,
          minQuoteVolume24h: args.minQuoteVolume24h,
          symbols: args.symbols,
        }),
      ),
  );

  server.registerTool(
    "bitunix_scan_futures",
    {
      title: "Scan Bitunix futures for setups",
      description:
        "Quantitative scanner across liquid Bitunix USDT perpetuals. Computes EMA(9/21/50), 24h VWAP, RSI(14), ATR(14), spread bps, ±0.5% book imbalance, 8h-normalized funding, and liquidity walls, then ranks LONG/SHORT and hedge setups with suggested safe leverage, entry, TP, and SL. This is decision support, not a guarantee of profit.",
      inputSchema: {
        altcoinOnly: z
          .boolean()
          .optional()
          .describe("Default true. Excludes majors and tokenized metals, equities, and ETFs."),
        topN: z.number().int().min(1).max(20).optional(),
        minQuoteVolume24h: z.number().nonnegative().optional(),
      },
      annotations: readOnly,
    },
    async (args) =>
      runTool(async () => {
        const policy = await deps.policies.load();
        return scanFutures(deps.client, policy, {
          altcoinOnly: args.altcoinOnly,
          topN: args.topN,
          minQuoteVolume24h: args.minQuoteVolume24h,
        });
      }),
  );

  server.registerTool(
    "bitunix_get_account",
    {
      title: "Get Bitunix futures account",
      description:
        "Return futures balances, available margin, frozen margin, equity, unrealized PnL, margin rate, and position mode.",
      inputSchema: {},
      annotations: readOnly,
    },
    async () => runTool(() => deps.engine.getAccountSnapshot()),
  );

  server.registerTool(
    "bitunix_get_positions",
    {
      title: "Get open Bitunix futures positions",
      description:
        "Return open positions with entry, mark, liquidation price, leverage, margin mode, unrealized PnL, and a net exposure summary.",
      inputSchema: {
        symbol: z.string().optional(),
      },
      annotations: readOnly,
    },
    async (args) => runTool(() => deps.engine.getPositionsSnapshot(args.symbol)),
  );

  server.registerTool(
    "bitunix_get_open_orders",
    {
      title: "Get open Bitunix futures orders",
      description: "List pending Bitunix futures orders, optionally filtered by symbol.",
      inputSchema: {
        symbol: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: readOnly,
    },
    async (args) =>
      runTool(() =>
        deps.client.getPendingOrders({
          symbol: args.symbol,
          limit: args.limit ?? 50,
        }),
      ),
  );

  server.registerTool(
    "bitunix_get_order_history",
    {
      title: "Get Bitunix futures order history",
      description: "List historical Bitunix futures orders, optionally filtered by symbol and time range.",
      inputSchema: {
        symbol: z.string().optional(),
        startTime: z.number().int().optional(),
        endTime: z.number().int().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: readOnly,
    },
    async (args) =>
      runTool(() =>
        deps.client.getHistoryOrders({
          symbol: args.symbol,
          startTime: args.startTime,
          endTime: args.endTime,
          limit: args.limit ?? 50,
        }),
      ),
  );

  server.registerTool(
    "bitunix_get_risk_policy",
    {
      title: "Get Bitunix risk policy",
      description:
        "Read the persisted risk policy, including dryRun, preauthorizedTrading, leverage caps, reserve floor, and daily loss breaker.",
      inputSchema: {},
      annotations: readOnly,
    },
    async () =>
      runTool(async () => ({
        path: deps.policies.location,
        policy: await deps.policies.load(),
        hardMaxLeverage: HARD_MAX_LEVERAGE,
      })),
  );

  server.registerTool(
    "bitunix_set_risk_policy",
    {
      title: "Update Bitunix risk policy",
      description:
        "Patch and persist the risk policy. dryRun defaults to true. Live automated trading also requires preauthorizedTrading=true. maxLeverage cannot exceed the hard ceiling of 10.",
      inputSchema: {
        dryRun: z.boolean().optional(),
        preauthorizedTrading: z.boolean().optional(),
        maxLeverage: z.number().int().min(1).max(HARD_MAX_LEVERAGE).optional(),
        preferredMarginMode: z.enum(["ISOLATED", "CROSS"]).optional(),
        positionMode: z.enum(["ONE_WAY", "HEDGE"]).optional(),
        minUnallocatedReserveUsdt: z.number().nonnegative().optional(),
        maxMarginPerTradeUsdt: z.number().positive().optional(),
        maxTotalOpenMarginUsdt: z.number().positive().optional(),
        maxDailyLossUsdt: z.number().positive().optional(),
        requireStopLoss: z.boolean().optional(),
        allowedSymbols: z.array(z.string()).optional(),
        blockedSymbols: z.array(z.string()).optional(),
      },
      annotations: writeSafe,
    },
    async (args) =>
      runTool(async () => {
        const patch = riskPolicyPatchSchema.parse(args);
        const policy = await deps.policies.update(patch);
        return { path: deps.policies.location, policy };
      }),
  );

  server.registerTool(
    "bitunix_set_leverage_and_margin_mode",
    {
      title: "Set leverage and margin mode",
      description:
        "Set symbol leverage and margin mode. Rejects leverage above policy maxLeverage (hard ceiling 10). Honors dryRun.",
      inputSchema: {
        symbol: z.string(),
        leverage: z.number().int().min(1),
        marginMode: z.enum(["ISOLATED", "CROSS"]).optional(),
        positionMode: z.enum(["ONE_WAY", "HEDGE"]).optional(),
        source: sourceSchema,
      },
      annotations: destructive,
    },
    async (args) => runTool(() => deps.engine.setLeverageAndMarginMode(args)),
  );

  server.registerTool(
    "bitunix_place_order",
    {
      title: "Place a guarded Bitunix futures order",
      description:
        "Validate risk policy, tick/step precision, and minTradeVolume, then place or dry-run a futures order. OPEN orders require a valid stop-loss when policy.requireStopLoss is true. Automated source requires preauthorizedTrading.",
      inputSchema: {
        symbol: z.string(),
        qty: z.union([z.string(), z.number()]),
        side: z.enum(["BUY", "SELL"]),
        tradeSide: z.enum(["OPEN", "CLOSE"]),
        orderType: z.enum(["LIMIT", "MARKET"]),
        price: z.union([z.string(), z.number()]).optional(),
        positionId: z.string().optional(),
        tpPrice: z.union([z.string(), z.number()]).optional(),
        slPrice: z.union([z.string(), z.number()]).optional(),
        leverage: z.number().int().min(1).optional(),
        reduceOnly: z.boolean().optional(),
        clientId: z.string().optional(),
        source: sourceSchema,
        effect: z.enum(["IOC", "FOK", "GTC", "POST_ONLY"]).optional(),
      },
      annotations: destructive,
    },
    async (args) => runTool(() => deps.engine.placeOrder(args)),
  );

  server.registerTool(
    "bitunix_place_hedge_pair",
    {
      title: "Open a hedged long and short pair",
      description:
        "Open a coordinated Hedge Mode long and short on the same symbol with separate TP/SL. Combined margin is checked against the reserve floor and max total open margin.",
      inputSchema: {
        symbol: z.string(),
        leverage: z.number().int().min(1).optional(),
        source: sourceSchema,
        long: z.object({
          qty: z.union([z.string(), z.number()]),
          orderType: z.enum(["LIMIT", "MARKET"]),
          price: z.union([z.string(), z.number()]).optional(),
          tpPrice: z.union([z.string(), z.number()]).optional(),
          slPrice: z.union([z.string(), z.number()]).optional(),
        }),
        short: z.object({
          qty: z.union([z.string(), z.number()]),
          orderType: z.enum(["LIMIT", "MARKET"]),
          price: z.union([z.string(), z.number()]).optional(),
          tpPrice: z.union([z.string(), z.number()]).optional(),
          slPrice: z.union([z.string(), z.number()]).optional(),
        }),
      },
      annotations: destructive,
    },
    async (args) => runTool(() => deps.engine.placeHedgePair(args)),
  );

  server.registerTool(
    "bitunix_set_position_tpsl",
    {
      title: "Set position take-profit and stop-loss",
      description: "Attach or update position TP/SL triggers on an existing Bitunix futures position.",
      inputSchema: {
        symbol: z.string(),
        positionId: z.string(),
        tpPrice: z.union([z.string(), z.number()]).optional(),
        slPrice: z.union([z.string(), z.number()]).optional(),
        source: sourceSchema,
      },
      annotations: destructive,
    },
    async (args) => runTool(() => deps.engine.setPositionTpsl(args)),
  );

  server.registerTool(
    "bitunix_cancel_order",
    {
      title: "Cancel a Bitunix futures order",
      description: "Cancel a pending order by orderId or clientId. Allowed even if the daily loss breaker is tripped.",
      inputSchema: {
        symbol: z.string(),
        orderId: z.string().optional(),
        clientId: z.string().optional(),
        source: sourceSchema,
      },
      annotations: destructive,
    },
    async (args) => runTool(() => deps.engine.cancelOrder(args)),
  );

  server.registerTool(
    "bitunix_close_position",
    {
      title: "Close a Bitunix futures position",
      description:
        "Emergency or reduce-only close. Full closes use flash_close_position. Always permitted even if the daily loss circuit breaker is tripped.",
      inputSchema: {
        positionId: z.string(),
        qty: z.union([z.string(), z.number()]).optional(),
        orderType: z.enum(["LIMIT", "MARKET"]).optional(),
        price: z.union([z.string(), z.number()]).optional(),
        source: sourceSchema,
      },
      annotations: destructive,
    },
    async (args) => runTool(() => deps.engine.closePosition(args)),
  );

  return server;
}
