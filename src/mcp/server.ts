import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AutotradeEngine } from "../autotrade/engine.js";
import { triggerTypeSchema } from "../autotrade/config.js";
import type { BitunixClient } from "../bitunix/client.js";
import { HARD_MAX_LEVERAGE } from "../policy/schema.js";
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
  autotrade: AutotradeEngine;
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
        "Patch and persist the risk policy. dryRun defaults to true. Live automated trading also requires preauthorizedTrading=true. maxLeverage cannot exceed the hard ceiling of 10. minUnallocatedReserveUsdt may be any value >= 0; 0 uses the automatic hard minimum floor.",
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
        dailyLossTimezone: z.enum(["America/Toronto", "UTC"]).optional(),
        allowedSymbols: z.array(z.string()).optional(),
        blockedSymbols: z.array(z.string()).optional(),
      },
      annotations: writeSafe,
    },
    async (args) =>
      runTool(async () => {
        const policy = await deps.policies.update(args);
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

  server.registerTool(
    "bitunix_autotrade_status",
    {
      title: "Get autotrade engine status",
      description:
        "Read the autonomous engine status, mode, config, scaling snapshot, extra scalp monitor state, active triggers, open-position summary, reserve headroom, session PnL, order-rate counter, and recent event log.",
      inputSchema: {},
      annotations: readOnly,
    },
    async () => runTool(() => deps.autotrade.status()),
  );

  server.registerTool(
    "bitunix_autotrade_configure",
    {
      title: "Configure the autotrade engine",
      description:
        "Update autonomous scalping config. Does not start the engine. tickIntervalMs must be at least 5000 and maxOrdersPerMinute cannot exceed 12. minUnallocatedReserveUsdt syncs with the persisted risk policy; 0 selects the automatic hard minimum floor. extraScalp* and volatileTrend* settings persist across start and status.",
      inputSchema: {
        marginPerLegUsdt: z.number().positive().max(25).optional(),
        leverage: z.number().int().min(1).max(5).optional(),
        minNetProfitBps: z.number().nonnegative().optional(),
        slippageBps: z.number().nonnegative().optional(),
        preferMaker: z.boolean().optional(),
        tickIntervalMs: z.number().int().min(5000).optional(),
        maxOrdersPerMinute: z.number().int().min(1).max(12).optional(),
        symbolCooldownSec: z.number().int().min(0).optional(),
        maxOpenLegs: z.number().int().min(1).max(8).optional(),
        hedgeModeEnabled: z.boolean().optional(),
        autoArmTriggers: z.boolean().optional(),
        dailyLossTimezone: z.enum(["America/Toronto", "UTC"]).optional(),
        symbols: z.array(z.string()).optional(),
        altcoinOnly: z.boolean().optional(),
        dryRun: z.boolean().optional(),
        dynamicScaling: z.boolean().optional(),
        minUnallocatedReserveUsdt: z.number().nonnegative().optional(),
        extraScalpEnabled: z.boolean().optional(),
        extraScalpMonitorIntervalSec: z.number().int().min(10).max(300).optional(),
        extraScalpMinNetProfitUsdt: z.number().nonnegative().optional(),
        extraScalpMaxPositions: z.number().int().min(0).max(8).optional(),
        extraScalpMarginPerOrderUsdt: z.number().nonnegative().optional(),
        extraScalpMaxLeverage: z.number().int().min(1).max(5).optional(),
        volatileTrendEnabled: z.boolean().optional(),
        volatileTrendMinVolume24hUsdt: z.number().nonnegative().optional(),
        volatileTrendTpPnlUsdt: z.number().positive().optional(),
        volatileTrendSlPnlUsdt: z.number().positive().optional(),
        volatileTrendMaxPositions: z.number().int().min(0).max(8).optional(),
        volatileTrendMarginPerOrderUsdt: z.number().nonnegative().optional(),
        volatileTrendMaxLeverage: z.number().int().min(1).max(5).optional(),
      },
      annotations: writeSafe,
    },
    async (args) => runTool(() => deps.autotrade.configure(args)),
  );

  server.registerTool(
    "bitunix_autotrade_start",
    {
      title: "Start the autotrade loop",
      description:
        "Start the non-overlapping autonomous monitoring loop. Live mode requires confirmLive=true. Process boot leaves autotrade stopped until this tool is called.",
      inputSchema: {
        mode: z.enum(["dry_run", "live"]),
        confirmLive: z.boolean().optional(),
      },
      annotations: destructive,
    },
    async (args) => runTool(() => deps.autotrade.start(args)),
  );

  server.registerTool(
    "bitunix_autotrade_stop",
    {
      title: "Stop the autotrade engine",
      description:
        "Emergency kill switch. Stops the autonomous loop, disarms pending triggers, and optionally cancels open orders and/or closes open positions.",
      inputSchema: {
        cancelOpenOrders: z.boolean().optional(),
        closePositions: z.boolean().optional(),
      },
      annotations: destructive,
    },
    async (args) => runTool(() => deps.autotrade.stop(args)),
  );

  server.registerTool(
    "bitunix_autotrade_triggers",
    {
      title: "Manage autotrade triggers",
      description: "List, create, cancel, or clear autonomous event triggers.",
      inputSchema: {
        action: z.enum(["list", "create", "cancel", "clear_all"]),
        id: z.string().optional(),
        trigger: z
          .object({
            type: triggerTypeSchema,
            threshold: z.number(),
            symbol: z.string().optional(),
            side: z.enum(["LONG", "SHORT", "HEDGE"]).optional(),
            note: z.string().optional(),
          })
          .optional(),
      },
      annotations: writeSafe,
    },
    async (args) => runTool(() => deps.autotrade.manageTriggers(args)),
  );

  server.registerTool(
    "bitunix_autotrade_tick",
    {
      title: "Run one autotrade cycle",
      description:
        "Run one analyze, self-trigger, evaluate, and plan/execute cycle. Safe in dry_run; live execution requires the engine to have been started in live mode.",
      inputSchema: {},
      annotations: destructive,
    },
    async () => runTool(() => deps.autotrade.tick()),
  );

  return server;
}
