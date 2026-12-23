import type { BitunixClient } from "../bitunix/client.js";
import type { FuturesAccount, PlaceOrderRequest, TradingPair } from "../bitunix/types.js";
import {
  estimateInitialMargin,
  evaluateAutomationGate,
  evaluateHedgePairMargin,
  evaluateLeverage,
  evaluateOpenRisk,
  evaluateStopLoss,
  evaluateSymbolAccess,
  hedgeCloseSide,
  oneWayCloseSide,
  positionSideFromOpen,
  type GuardResult,
  type PositionSide,
  type TradeSource,
} from "../policy/guards.js";
import {
  fromBitunixMarginMode,
  normalizeSymbol,
  toBitunixMarginMode,
  type PolicyMarginMode,
  type RiskPolicy,
} from "../policy/schema.js";
import type { PolicyStore } from "../policy/store.js";
import { startOfZonedDayMs, toNumber } from "../util/numbers.js";
import { autotradeReserveFloor, maxStopDistanceBps } from "../risk/guardrails.js";
import { positionsFromPending } from "../autotrade/scaling.js";
import { DEFAULT_AUTOTRADE_CONFIG } from "../autotrade/config.js";
import { assertMaxTradeVolume, assertMinTradeVolume, PrecisionError, roundDecimal } from "./precision.js";


export class TradeRejectedError extends Error {
  readonly checks: GuardResult["checks"];

  constructor(message: string, checks: GuardResult["checks"] = []) {
    super(message);
    this.name = "TradeRejectedError";
    this.checks = checks;
  }
}

export interface PlaceOrderInput {
  symbol: string;
  qty: string | number;
  side: "BUY" | "SELL";
  tradeSide: "OPEN" | "CLOSE";
  orderType: "LIMIT" | "MARKET";
  price?: string | number;
  positionId?: string;
  tpPrice?: string | number;
  slPrice?: string | number;
  leverage?: number;
  reduceOnly?: boolean;
  clientId?: string;
  source?: TradeSource;
  effect?: "IOC" | "FOK" | "GTC" | "POST_ONLY";
}

export interface HedgeLegInput {
  qty: string | number;
  orderType: "LIMIT" | "MARKET";
  price?: string | number;
  tpPrice?: string | number;
  slPrice?: string | number;
}

export interface HedgePairInput {
  symbol: string;
  long: HedgeLegInput;
  short: HedgeLegInput;
  leverage?: number;
  source?: TradeSource;
}

export interface ClosePositionInput {
  positionId: string;
  qty?: string | number;
  orderType?: "LIMIT" | "MARKET";
  price?: string | number;
  effect?: "IOC" | "FOK" | "GTC" | "POST_ONLY";
  source?: TradeSource;
}

export interface EngineResult {
  dryRun: boolean;
  executed: boolean;
  payload: unknown;
  risk: GuardResult;
  exchangeResult?: unknown;
  notes: string[];
}

interface MarketContext {
  pair: TradingPair;
  markPrice: number;
  lastPrice: number;
}

function clientId(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `mcp${Date.now().toString(36)}${hex}`;
}

export class TradingEngine {
  constructor(
    private readonly client: BitunixClient,
    private readonly policies: PolicyStore,
  ) {}

  async getAccountSnapshot(): Promise<Record<string, unknown>> {
    this.client.requireCredentials();
    const account = await this.client.getAccount("USDT");
    const available = toNumber(account.available);
    const crossUnrealizedPNL = toNumber(account.crossUnrealizedPNL);
    const effectiveAvailable = Math.max(0, available + Math.min(0, crossUnrealizedPNL));
    const frozen = toNumber(account.frozen);
    const margin = toNumber(account.margin);
    const unrealized = crossUnrealizedPNL + toNumber(account.isolationUnrealizedPNL);
    const equity = available + frozen + margin + unrealized;
    const marginRate = equity > 0 ? margin / equity : 0;
    return {
      marginCoin: account.marginCoin,
      available,
      effectiveAvailable,
      frozen,
      margin,
      transfer: toNumber(account.transfer),
      equity,
      unrealizedPnl: unrealized,
      marginRate,
      positionMode: account.positionMode,
      bonus: toNumber(account.bonus),
      raw: account,
    };
  }

  async getPositionsSnapshot(symbol?: string): Promise<Record<string, unknown>> {
    this.client.requireCredentials();
    const positions = await this.client.getPendingPositions(symbol ? normalizeSymbol(symbol) : undefined);
    const tickers = await this.client.getTickers(
      [...new Set(positions.map((position) => position.symbol))],
    );
    const markBySymbol = new Map(tickers.map((ticker) => [ticker.symbol, toNumber(ticker.markPrice)]));

    const rows = positions.map((position) => {
      const mark = markBySymbol.get(position.symbol) ?? toNumber(position.avgOpenPrice);
      return {
        positionId: position.positionId,
        symbol: position.symbol,
        side: position.side,
        qty: toNumber(position.qty),
        entryPrice: toNumber(position.avgOpenPrice),
        markPrice: mark,
        liqPrice: toNumber(position.liqPrice),
        leverage: position.leverage,
        marginMode: fromBitunixMarginMode(position.marginMode),
        exchangeMarginMode: position.marginMode,
        positionMode: position.positionMode,
        margin: toNumber(position.margin),
        unrealizedPnl: toNumber(position.unrealizedPNL),
        realizedPnl: toNumber(position.realizedPNL),
      };
    });

    const longNotional = rows
      .filter((row) => row.side === "LONG")
      .reduce((sum, row) => sum + row.qty * row.markPrice, 0);
    const shortNotional = rows
      .filter((row) => row.side === "SHORT")
      .reduce((sum, row) => sum + row.qty * row.markPrice, 0);

    return {
      positions: rows,
      exposure: {
        longNotional,
        shortNotional,
        netNotional: longNotional - shortNotional,
        grossNotional: longNotional + shortNotional,
        openMargin: rows.reduce((sum, row) => sum + row.margin, 0),
        unrealizedPnl: rows.reduce((sum, row) => sum + row.unrealizedPnl, 0),
      },
    };
  }

  async setLeverageAndMarginMode(input: {
    symbol: string;
    leverage: number;
    marginMode?: PolicyMarginMode;
    positionMode?: "ONE_WAY" | "HEDGE";
    source?: TradeSource;
  }): Promise<EngineResult> {
    const policy = await this.policies.load();
    const symbol = normalizeSymbol(input.symbol);
    const source = input.source ?? "interactive";
    const checks = [
      ...evaluateAutomationGate(policy, source).checks,
      ...evaluateSymbolAccess(policy, symbol).checks,
      ...evaluateLeverage(policy, input.leverage).checks,
    ];
    const risk = {
      ok: checks.every((check) => check.ok),
      checks,
      reasons: checks.filter((check) => !check.ok).map((check) => check.detail),
    };
    if (!risk.ok) {
      throw new TradeRejectedError(risk.reasons.join("; "), checks);
    }

    const marginMode = toBitunixMarginMode(input.marginMode ?? policy.preferredMarginMode);
    const payload = {
      leverage: { symbol, leverage: input.leverage, marginCoin: "USDT" },
      marginMode: { symbol, marginMode, marginCoin: "USDT" },
      positionMode: input.positionMode ? { positionMode: input.positionMode } : undefined,
    };

    if (policy.dryRun) {
      return {
        dryRun: true,
        executed: false,
        payload,
        risk,
        notes: ["dryRun is enabled; leverage and margin-mode writes were not sent to Bitunix"],
      };
    }

    this.client.requireCredentials();
    const exchangeResult: Record<string, unknown> = {
      leverage: await this.client.changeLeverage(symbol, input.leverage),
      marginMode: await this.client.changeMarginMode(symbol, marginMode),
    };
    if (input.positionMode) {
      exchangeResult.positionMode = await this.client.changePositionMode(input.positionMode);
    }
    return {
      dryRun: false,
      executed: true,
      payload,
      risk,
      exchangeResult,
      notes: [],
    };
  }

  async placeOrder(input: PlaceOrderInput): Promise<EngineResult> {
    const policy = await this.policies.load();
    const prepared = await this.prepareOrder(policy, input);
    if (!prepared.risk.ok) {
      throw new TradeRejectedError(prepared.risk.reasons.join("; "), prepared.risk.checks);
    }

    if (policy.dryRun) {
      return {
        dryRun: true,
        executed: false,
        payload: prepared.payload,
        risk: prepared.risk,
        notes: [
          "dryRun is enabled; the order payload was validated and not sent to Bitunix",
          ...prepared.notes,
        ],
      };
    }

    this.client.requireCredentials();
    if (prepared.leverageToSet !== undefined) {
      await this.client.changeLeverage(prepared.payload.symbol, prepared.leverageToSet);
    }
    const exchangeResult = await this.client.placeOrder(prepared.payload);
    return {
      dryRun: false,
      executed: true,
      payload: prepared.payload,
      risk: prepared.risk,
      exchangeResult,
      notes: prepared.notes,
    };
  }

  async placeHedgePair(input: HedgePairInput): Promise<EngineResult> {
    const policy = await this.policies.load();
    const source = input.source ?? "interactive";
    const symbol = normalizeSymbol(input.symbol);
    const account = await this.safeAccount();
    if (account && account.positionMode !== "HEDGE" && policy.positionMode === "HEDGE") {
      throw new TradeRejectedError(
        "Hedge pairs require Bitunix HEDGE position mode. Switch while the account is flat.",
      );
    }

    const longOrder = await this.prepareOrder(policy, {
      symbol,
      qty: input.long.qty,
      side: "BUY",
      tradeSide: "OPEN",
      orderType: input.long.orderType,
      price: input.long.price,
      tpPrice: input.long.tpPrice,
      slPrice: input.long.slPrice,
      leverage: input.leverage,
      source,
    });
    const shortOrder = await this.prepareOrder(policy, {
      symbol,
      qty: input.short.qty,
      side: "SELL",
      tradeSide: "OPEN",
      orderType: input.short.orderType,
      price: input.short.price,
      tpPrice: input.short.tpPrice,
      slPrice: input.short.slPrice,
      leverage: input.leverage,
      source,
    });

    const snapshot = await this.accountRiskSnapshot(policy);
    const hedgeMargin = evaluateHedgePairMargin({
      policy,
      longMarginUsdt: longOrder.marginRequiredUsdt,
      shortMarginUsdt: shortOrder.marginRequiredUsdt,
      availableUsdt: snapshot.availableUsdt,
      openMarginUsdt: snapshot.openMarginUsdt,
      effectiveReserveFloorUsdt: snapshot.effectiveReserveFloorUsdt,
    });

    const checks = [...longOrder.risk.checks, ...shortOrder.risk.checks, ...hedgeMargin.checks];
    const risk: GuardResult = {
      ok: checks.every((check) => check.ok),
      checks,
      reasons: checks.filter((check) => !check.ok).map((check) => check.detail),
    };
    if (!risk.ok) {
      throw new TradeRejectedError(risk.reasons.join("; "), checks);
    }

    const payload = {
      symbol,
      orderList: [longOrder.payload, shortOrder.payload],
    };

    if (policy.dryRun) {
      return {
        dryRun: true,
        executed: false,
        payload,
        risk,
        notes: ["dryRun is enabled; hedge-pair orders were validated and not sent to Bitunix"],
      };
    }

    this.client.requireCredentials();
    if (input.leverage !== undefined) {
      await this.client.changeLeverage(symbol, input.leverage);
    }
    const exchangeResult = await this.client.batchOrder(symbol, [longOrder.payload, shortOrder.payload]);
    return {
      dryRun: false,
      executed: true,
      payload,
      risk,
      exchangeResult,
      notes: [],
    };
  }

  async setPositionTpsl(input: {
    symbol: string;
    positionId: string;
    tpPrice?: string | number;
    slPrice?: string | number;
    source?: TradeSource;
  }): Promise<EngineResult> {
    const policy = await this.policies.load();
    const source = input.source ?? "interactive";
    const symbol = normalizeSymbol(input.symbol);
    const auto = evaluateAutomationGate(policy, source);
    if (!auto.ok) throw new TradeRejectedError(auto.reasons.join("; "), auto.checks);
    if (input.tpPrice === undefined && input.slPrice === undefined) {
      throw new TradeRejectedError("At least one of tpPrice or slPrice is required");
    }

    const positions = this.client.hasCredentials()
      ? await this.client.getPendingPositions(symbol, input.positionId)
      : [];
    const position = positions.find((row) => row.positionId === input.positionId) ?? positions[0];
    const pair = await this.getPair(symbol);
    const tpPrice =
      input.tpPrice !== undefined
        ? roundDecimal(input.tpPrice, pair.quotePrecision, "nearest")
        : undefined;
    const slPrice =
      input.slPrice !== undefined
        ? roundDecimal(input.slPrice, pair.quotePrecision, "nearest")
        : undefined;
    const payload: {
      symbol: string;
      positionId: string;
      tpPrice?: string;
      tpStopType?: "MARK_PRICE" | "LAST_PRICE";
      slPrice?: string;
      slStopType?: "MARK_PRICE" | "LAST_PRICE";
    } = {
      symbol,
      positionId: input.positionId,
      ...(tpPrice !== undefined ? { tpPrice, tpStopType: "MARK_PRICE" as const } : {}),
      ...(slPrice !== undefined ? { slPrice, slStopType: "MARK_PRICE" as const } : {}),
    };

    const checks = [...auto.checks];
    if (position && payload.slPrice) {
      const slCheck = evaluateStopLoss({
        policy: { ...policy, requireStopLoss: true },
        intent: "OPEN",
        slPrice: toNumber(payload.slPrice),
        entryPrice: toNumber(position.avgOpenPrice),
        positionSide: position.side === "SHORT" ? "SHORT" : "LONG",
      });
      checks.push(...slCheck.checks);
    }
    if (position && payload.tpPrice) {
      const posSide: PositionSide = position.side === "SHORT" ? "SHORT" : "LONG";
      const entryPrice = toNumber(position.avgOpenPrice);
      const tp = toNumber(payload.tpPrice);
      const tpOk = posSide === "LONG" ? tp > entryPrice : tp < entryPrice;
      checks.push({
        name: "takeProfitSide",
        ok: tpOk,
        detail:
          posSide === "LONG"
            ? `LONG take-profit ${tp} must be above avgOpenPrice ${entryPrice}`
            : `SHORT take-profit ${tp} must be below avgOpenPrice ${entryPrice}`,
      });
    }
    const risk: GuardResult = {
      ok: checks.every((check) => check.ok),
      checks,
      reasons: checks.filter((check) => !check.ok).map((check) => check.detail),
    };
    if (!risk.ok) throw new TradeRejectedError(risk.reasons.join("; "), checks);

    if (policy.dryRun) {
      return {
        dryRun: true,
        executed: false,
        payload,
        risk,
        notes: ["dryRun is enabled; TP/SL write was not sent to Bitunix"],
      };
    }

    this.client.requireCredentials();
    let exchangeResult: unknown;
    try {
      exchangeResult = await this.client.modifyPositionTpsl(payload);
    } catch {
      exchangeResult = await this.client.placePositionTpsl(payload);
    }
    return { dryRun: false, executed: true, payload, risk, exchangeResult, notes: [] };
  }

  async cancelOrder(input: {
    symbol: string;
    orderId?: string;
    clientId?: string;
    source?: TradeSource;
  }): Promise<EngineResult> {
    const policy = await this.policies.load();
    if (!input.orderId && !input.clientId) {
      throw new TradeRejectedError("cancel_order requires orderId or clientId");
    }
    const payload = {
      symbol: normalizeSymbol(input.symbol),
      orderList: [
        {
          ...(input.orderId ? { orderId: input.orderId } : {}),
          ...(input.clientId ? { clientId: input.clientId } : {}),
        },
      ],
    };
    const risk: GuardResult = {
      ok: true,
      checks: [
        {
          name: "cancelAlwaysAllowed",
          ok: true,
          detail: "Cancel is permitted even when the daily loss breaker is tripped",
        },
      ],
      reasons: [],
    };
    if (policy.dryRun) {
      return {
        dryRun: true,
        executed: false,
        payload,
        risk,
        notes: ["dryRun is enabled; cancel was not sent to Bitunix"],
      };
    }
    this.client.requireCredentials();
    const exchangeResult = await this.client.cancelOrders(payload.symbol, payload.orderList);
    return { dryRun: false, executed: true, payload, risk, exchangeResult, notes: [] };
  }

  async closePosition(input: ClosePositionInput): Promise<EngineResult> {
    const policy = await this.policies.load();
    this.client.requireCredentials();
    const positions = await this.client.getPendingPositions(undefined, input.positionId);
    const position = positions.find((row) => row.positionId === input.positionId);
    if (!position) {
      throw new TradeRejectedError(`No open position found for positionId ${input.positionId}`);
    }

    const pair = await this.getPair(position.symbol);
    const fullClose = input.qty === undefined;
    const qty = roundDecimal(input.qty ?? position.qty, pair.basePrecision, "down");
    if (toNumber(qty) <= 0) {
      throw new TradeRejectedError("Close quantity must be greater than zero");
    }

    const account = await this.client.getAccount("USDT");
    const side =
      account.positionMode === "HEDGE"
        ? hedgeCloseSide(position.side === "SHORT" ? "SHORT" : "LONG")
        : oneWayCloseSide(position.side === "SHORT" ? "SHORT" : "LONG");

    const closeOrderType = input.orderType ?? "MARKET";
    if (!fullClose && closeOrderType === "LIMIT" && input.price === undefined) {
      throw new TradeRejectedError("LIMIT close orders require price");
    }
    const payload: PlaceOrderRequest | { positionId: string } = fullClose
      ? { positionId: input.positionId }
      : {
          symbol: position.symbol,
          qty,
          side,
          tradeSide: "CLOSE",
          positionId: input.positionId,
          orderType: closeOrderType,
          ...(closeOrderType === "LIMIT" && input.price !== undefined
            ? {
                price: roundDecimal(input.price, pair.quotePrecision, "nearest"),
                effect: input.effect ?? "GTC",
              }
            : {}),
          ...(account.positionMode === "ONE_WAY" ? { reduceOnly: true } : {}),
          clientId: clientId(),
        };

    const risk: GuardResult = {
      ok: true,
      checks: [
        {
          name: "closeAlwaysAllowed",
          ok: true,
          detail: "Reduce-only and emergency closes remain allowed after a daily-loss trip",
        },
      ],
      reasons: [],
    };

    if (policy.dryRun) {
      return {
        dryRun: true,
        executed: false,
        payload,
        risk,
        notes: ["dryRun is enabled; close was not sent to Bitunix"],
      };
    }

    const exchangeResult = fullClose
      ? await this.client.flashClosePosition(input.positionId)
      : await this.client.placeOrder(payload as PlaceOrderRequest);
    return { dryRun: false, executed: true, payload, risk, exchangeResult, notes: [] };
  }

  private async prepareOrder(
    policy: RiskPolicy,
    input: PlaceOrderInput,
  ): Promise<{
    payload: PlaceOrderRequest;
    risk: GuardResult;
    notes: string[];
    marginRequiredUsdt: number;
    leverageToSet?: number;
  }> {
    const notes: string[] = [];
    const symbol = normalizeSymbol(input.symbol);
    const source = input.source ?? "interactive";
    const market = await this.getMarketContext(symbol);
    const qty = roundDecimal(input.qty, market.pair.basePrecision, "down");
    try {
      assertMinTradeVolume(qty, market.pair.minTradeVolume);
      assertMaxTradeVolume(qty, input.orderType, market.pair);
    } catch (error) {
      if (error instanceof PrecisionError) {
        throw new TradeRejectedError(error.message);
      }
      throw error;
    }

    if (input.orderType === "LIMIT" && input.price === undefined) {
      throw new TradeRejectedError("LIMIT orders require price");
    }

    const price =
      input.orderType === "LIMIT" && input.price !== undefined
        ? roundDecimal(input.price, market.pair.quotePrecision, "nearest")
        : undefined;
    const entryPrice = price !== undefined ? toNumber(price) : market.markPrice;
    const tpPrice =
      input.tpPrice !== undefined
        ? roundDecimal(input.tpPrice, market.pair.quotePrecision, "nearest")
        : undefined;
    const slPrice =
      input.slPrice !== undefined
        ? roundDecimal(input.slPrice, market.pair.quotePrecision, "nearest")
        : undefined;

    const account = await this.safeAccount();
    const positionMode = account?.positionMode ?? policy.positionMode;
    let side = input.side;
    let positionId = input.positionId;
    let positionSide: PositionSide = positionSideFromOpen(input.side);

    if (input.tradeSide === "CLOSE") {
      const resolved = await this.resolveCloseTarget(symbol, input);
      positionSide = resolved.side;
      positionId = resolved.positionId;
      side =
        positionMode === "HEDGE" ? hedgeCloseSide(resolved.side) : oneWayCloseSide(resolved.side);
      notes.push(`Resolved close side ${side} for ${resolved.side} position ${resolved.positionId}`);
    }

    let leverage = input.leverage;
    if (this.client.hasCredentials()) {
      try {
        const current = await this.client.getLeverageMarginMode(symbol);
        leverage = input.leverage ?? current.leverage;
      } catch {
        leverage = input.leverage ?? policy.maxLeverage;
      }
    } else {
      leverage = input.leverage ?? policy.maxLeverage;
      notes.push("API credentials are missing; leverage checks used the requested or policy default");
    }

    const qtyNum = toNumber(qty);
    const marginRequiredUsdt = estimateInitialMargin(qtyNum, entryPrice, leverage ?? policy.maxLeverage);
    const snapshot = await this.accountRiskSnapshot(policy);

    const risk = evaluateOpenRisk({
      policy,
      source,
      symbol,
      intent: input.tradeSide,
      leverage: leverage ?? policy.maxLeverage,
      marginRequiredUsdt,
      availableUsdt: snapshot.availableUsdt,
      openMarginUsdt: snapshot.openMarginUsdt,
      dailyPnlUsdt: snapshot.dailyPnlUsdt,
      slPrice: slPrice !== undefined ? toNumber(slPrice) : undefined,
      entryPrice,
      positionSide,
      effectiveReserveFloorUsdt: snapshot.effectiveReserveFloorUsdt,
    });

    if (input.tradeSide === "OPEN" && tpPrice !== undefined) {
      const tp = toNumber(tpPrice);
      const tpOk = positionSide === "LONG" ? tp > entryPrice : tp < entryPrice;
      risk.checks.push({
        name: "takeProfitSide",
        ok: tpOk,
        detail:
          positionSide === "LONG"
            ? `LONG take-profit ${tp} must be above entry ${entryPrice}`
            : `SHORT take-profit ${tp} must be below entry ${entryPrice}`,
      });
      risk.ok = risk.checks.every((check) => check.ok);
      risk.reasons = risk.checks.filter((check) => !check.ok).map((check) => check.detail);
    }

    const resolvedLeverage = leverage ?? policy.maxLeverage;
    if (
      resolvedLeverage < market.pair.minLeverage ||
      resolvedLeverage > market.pair.maxLeverage
    ) {
      risk.checks.push({
        name: "symbolLeverageBounds",
        ok: false,
        detail: `Leverage ${resolvedLeverage}x is outside ${symbol} bounds [${market.pair.minLeverage}x, ${market.pair.maxLeverage}x]`,
      });
      risk.ok = false;
      risk.reasons = risk.checks.filter((check) => !check.ok).map((check) => check.detail);
    }

    const shouldSetReduceOnly =
      input.reduceOnly === true || (input.tradeSide === "CLOSE" && positionMode === "ONE_WAY");
    const payload: PlaceOrderRequest = {
      symbol,
      qty,
      side,
      tradeSide: input.tradeSide,
      orderType: input.orderType,
      clientId: input.clientId ?? clientId(),
      ...(shouldSetReduceOnly ? { reduceOnly: true } : {}),
    };
    if (price !== undefined) payload.price = price;
    if (positionId) payload.positionId = positionId;
    if (input.orderType === "LIMIT") payload.effect = input.effect ?? "GTC";
    if (tpPrice !== undefined) {
      payload.tpPrice = tpPrice;
      payload.tpStopType = "MARK_PRICE";
      payload.tpOrderType = "MARKET";
    }
    if (slPrice !== undefined) {
      payload.slPrice = slPrice;
      payload.slStopType = "MARK_PRICE";
      payload.slOrderType = "MARKET";
    }

    return {
      payload,
      risk,
      notes,
      marginRequiredUsdt,
      leverageToSet: input.leverage,
    };
  }

  private async resolveCloseTarget(
    symbol: string,
    input: PlaceOrderInput,
  ): Promise<{ positionId: string; side: PositionSide }> {
    if (!this.client.hasCredentials()) {
      if (!input.positionId) {
        throw new TradeRejectedError("CLOSE orders require positionId when credentials are missing");
      }
      return {
        positionId: input.positionId,
        side: input.side === "BUY" ? "LONG" : "SHORT",
      };
    }
    const positions = await this.client.getPendingPositions(symbol, input.positionId);
    const match = input.positionId
      ? positions.find((row) => row.positionId === input.positionId)
      : positions[0];
    if (!match) {
      throw new TradeRejectedError(`No open position found to close on ${symbol}`);
    }
    return {
      positionId: match.positionId,
      side: match.side === "SHORT" ? "SHORT" : "LONG",
    };
  }

  private async getPair(symbol: string): Promise<TradingPair> {
    const pairs = await this.client.getTradingPairs([symbol]);
    const pair = pairs.find((row) => row.symbol.toUpperCase() === symbol);
    if (!pair) throw new TradeRejectedError(`Unknown Bitunix symbol ${symbol}`);
    if (pair.symbolStatus !== "OPEN") {
      throw new TradeRejectedError(`${symbol} is not open for trading (${pair.symbolStatus})`);
    }
    if (pair.isApiSupported === false) {
      throw new TradeRejectedError(`${symbol} does not support API trading (isApiSupported=false)`);
    }
    return pair;
  }

  private async getMarketContext(symbol: string): Promise<MarketContext> {
    const [pair, tickers] = await Promise.all([this.getPair(symbol), this.client.getTickers([symbol])]);
    const ticker = tickers.find((row) => row.symbol.toUpperCase() === symbol) ?? tickers[0];
    const markPrice = toNumber(ticker?.markPrice);
    const lastPrice = toNumber(ticker?.lastPrice, markPrice);
    if (markPrice <= 0) {
      throw new TradeRejectedError(`No mark price available for ${symbol}`);
    }
    return { pair, markPrice, lastPrice };
  }

  private async safeAccount(): Promise<FuturesAccount | undefined> {
    if (!this.client.hasCredentials()) return undefined;
    try {
      return await this.client.getAccount("USDT");
    } catch {
      return undefined;
    }
  }

  async accountRiskSnapshot(policy?: RiskPolicy): Promise<{
    availableUsdt: number;
    openMarginUsdt: number;
    dailyPnlUsdt: number;
    unrealizedPnlUsdt: number;
    realizedPnlUsdt: number;
    equityUsdt: number;
    effectiveReserveFloorUsdt: number;
    positions: Awaited<ReturnType<BitunixClient["getPendingPositions"]>>;
  }> {
    const resolved = policy ?? (await this.policies.load());
    if (!this.client.hasCredentials()) {
      return {
        availableUsdt: Number.POSITIVE_INFINITY,
        openMarginUsdt: 0,
        dailyPnlUsdt: 0,
        unrealizedPnlUsdt: 0,
        realizedPnlUsdt: 0,
        equityUsdt: 0,
        effectiveReserveFloorUsdt: Math.max(0, resolved.minUnallocatedReserveUsdt),
        positions: [],
      };
    }
    const [account, positions, history] = await Promise.all([
      this.client.getAccount("USDT"),
      this.client.getPendingPositions(),
      this.client.getHistoryOrders({
        startTime: startOfZonedDayMs(Date.now(), resolved.dailyLossTimezone),
        limit: 100,
      }),
    ]);
    const realized = history.orderList.reduce((sum, order) => sum + toNumber(order.realizedPNL), 0);
    const unrealized = positions.reduce((sum, position) => sum + toNumber(position.unrealizedPNL), 0);
    const available = toNumber(account.available);
    const frozen = toNumber(account.frozen);
    const margin = toNumber(account.margin);
    const crossUnrealizedPNL = toNumber(account.crossUnrealizedPNL);
    const accountUnrealized = crossUnrealizedPNL + toNumber(account.isolationUnrealizedPNL);
    const effectiveAvailableUsdt = Math.max(0, available + Math.min(0, crossUnrealizedPNL));
    const equityUsdt = available + frozen + margin + accountUnrealized;
    const openMarginUsdt =
      margin || positions.reduce((sum, position) => sum + toNumber(position.margin), 0);
    const effectiveReserveFloorUsdt = autotradeReserveFloor(resolved, {
      equityUsdt,
      availableUsdt: effectiveAvailableUsdt,
      openMarginUsdt,
      leverage: Math.min(resolved.maxLeverage, 5),
      slBps: maxStopDistanceBps(Math.min(resolved.maxLeverage, 5)),
      slippageBps: DEFAULT_AUTOTRADE_CONFIG.slippageBps,
      positions: positionsFromPending(positions),
    });
    return {
      availableUsdt: effectiveAvailableUsdt,
      openMarginUsdt,
      dailyPnlUsdt: realized + unrealized,
      unrealizedPnlUsdt: unrealized,
      realizedPnlUsdt: realized,
      equityUsdt,
      effectiveReserveFloorUsdt,
      positions,
    };
  }
}

export function serializeEngineError(error: unknown): Record<string, unknown> {
  if (error instanceof TradeRejectedError) {
    return { error: error.message, checks: error.checks };
  }
  if (error instanceof Error) {
    return { error: error.message };
  }
  return { error: String(error) };
}
