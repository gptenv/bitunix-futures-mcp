import { HARD_MAX_LEVERAGE, normalizeSymbol, type RiskPolicy } from "./schema.js";

export type TradeSource = "interactive" | "automated";
export type OrderIntent = "OPEN" | "CLOSE";
export type PositionSide = "LONG" | "SHORT";

export interface RiskCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface GuardResult {
  ok: boolean;
  checks: RiskCheck[];
  reasons: string[];
}

export interface OpenOrderGuardInput {
  policy: RiskPolicy;
  source: TradeSource;
  symbol: string;
  intent: OrderIntent;
  leverage: number;
  marginRequiredUsdt: number;
  availableUsdt: number;
  openMarginUsdt: number;
  dailyPnlUsdt: number;
  slPrice?: number;
  entryPrice: number;
  positionSide: PositionSide;
  effectiveReserveFloorUsdt?: number;
}

function push(checks: RiskCheck[], name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail });
}

export function evaluateSymbolAccess(policy: RiskPolicy, symbol: string): GuardResult {
  const checks: RiskCheck[] = [];
  const normalized = normalizeSymbol(symbol);
  const blocked = new Set((policy.blockedSymbols ?? []).map(normalizeSymbol));
  const allowed = policy.allowedSymbols?.map(normalizeSymbol);

  push(
    checks,
    "blockedSymbols",
    !blocked.has(normalized),
    blocked.has(normalized)
      ? `${normalized} is on the blockedSymbols list`
      : `${normalized} is not blocked`,
  );

  if (allowed && allowed.length > 0) {
    push(
      checks,
      "allowedSymbols",
      allowed.includes(normalized),
      allowed.includes(normalized)
        ? `${normalized} is on the allowedSymbols list`
        : `${normalized} is not on the allowedSymbols list`,
    );
  } else {
    push(checks, "allowedSymbols", true, "No allowlist configured");
  }

  return finalize(checks);
}

export function evaluateLeverage(policy: RiskPolicy, leverage: number): GuardResult {
  const checks: RiskCheck[] = [];
  const ceiling = Math.min(policy.maxLeverage, HARD_MAX_LEVERAGE);
  push(
    checks,
    "maxLeverage",
    Number.isFinite(leverage) && leverage >= 1 && leverage <= ceiling,
    `Requested leverage ${leverage}x; policy max is ${ceiling}x (hard ceiling ${HARD_MAX_LEVERAGE}x)`,
  );
  return finalize(checks);
}

export function evaluateStopLoss(input: {
  policy: RiskPolicy;
  intent: OrderIntent;
  slPrice?: number;
  entryPrice: number;
  positionSide: PositionSide;
}): GuardResult {
  const checks: RiskCheck[] = [];
  if (input.intent !== "OPEN") {
    push(checks, "requireStopLoss", true, "Stop-loss is not required for closing orders");
    return finalize(checks);
  }

  if (!input.policy.requireStopLoss) {
    if (input.slPrice === undefined) {
      push(checks, "requireStopLoss", true, "Stop-loss is optional under current policy");
      return finalize(checks);
    }
  } else if (input.slPrice === undefined) {
    push(checks, "requireStopLoss", false, "Opening orders require a valid slPrice");
    return finalize(checks);
  }

  const sl = input.slPrice as number;
  const onCorrectSide =
    input.positionSide === "LONG" ? sl < input.entryPrice : sl > input.entryPrice;
  push(
    checks,
    "stopLossSide",
    Number.isFinite(sl) && sl > 0 && onCorrectSide,
    input.positionSide === "LONG"
      ? `LONG stop-loss ${sl} must be below entry ${input.entryPrice}`
      : `SHORT stop-loss ${sl} must be above entry ${input.entryPrice}`,
  );
  return finalize(checks);
}

export function evaluateAutomationGate(policy: RiskPolicy, source: TradeSource): GuardResult {
  const checks: RiskCheck[] = [];
  if (source === "automated") {
    push(
      checks,
      "preauthorizedTrading",
      policy.preauthorizedTrading,
      policy.preauthorizedTrading
        ? "Automated trading is preauthorized"
        : "Automated source requires preauthorizedTrading=true",
    );
  } else {
    push(checks, "preauthorizedTrading", true, "Interactive source does not require preauthorization");
  }
  return finalize(checks);
}

export function evaluateOpenRisk(input: OpenOrderGuardInput): GuardResult {
  const checks: RiskCheck[] = [];

  checks.push(...evaluateAutomationGate(input.policy, input.source).checks);
  checks.push(...evaluateSymbolAccess(input.policy, input.symbol).checks);

  if (input.intent === "CLOSE") {
    push(checks, "closeAlwaysAllowed", true, "Closing and reduce-only orders bypass open-risk breakers");
    return finalize(checks);
  }

  checks.push(...evaluateLeverage(input.policy, input.leverage).checks);
  checks.push(
    ...evaluateStopLoss({
      policy: input.policy,
      intent: input.intent,
      slPrice: input.slPrice,
      entryPrice: input.entryPrice,
      positionSide: input.positionSide,
    }).checks,
  );

  push(
    checks,
    "maxMarginPerTradeUsdt",
    input.marginRequiredUsdt <= input.policy.maxMarginPerTradeUsdt + 1e-9,
    `Trade margin ${input.marginRequiredUsdt.toFixed(4)} USDT vs max ${input.policy.maxMarginPerTradeUsdt} USDT`,
  );

  const totalAfter = input.openMarginUsdt + input.marginRequiredUsdt;
  push(
    checks,
    "maxTotalOpenMarginUsdt",
    totalAfter <= input.policy.maxTotalOpenMarginUsdt + 1e-9,
    `Open margin after trade ${totalAfter.toFixed(4)} USDT vs max ${input.policy.maxTotalOpenMarginUsdt} USDT`,
  );

  const freeAfter = input.availableUsdt - input.marginRequiredUsdt;
  const reserveFloorUsdt = input.effectiveReserveFloorUsdt ?? input.policy.minUnallocatedReserveUsdt;
  push(
    checks,
    "minUnallocatedReserveUsdt",
    freeAfter + 1e-9 >= reserveFloorUsdt,
    `Free USDT after trade ${freeAfter.toFixed(4)} vs reserve floor ${reserveFloorUsdt}`,
  );

  const dailyLoss = input.dailyPnlUsdt < 0 ? -input.dailyPnlUsdt : 0;
  push(
    checks,
    "maxDailyLossUsdt",
    dailyLoss < input.policy.maxDailyLossUsdt,
    `Daily loss ${dailyLoss.toFixed(4)} USDT vs circuit breaker ${input.policy.maxDailyLossUsdt} USDT`,
  );

  return finalize(checks);
}

export function evaluateHedgePairMargin(input: {
  policy: RiskPolicy;
  longMarginUsdt: number;
  shortMarginUsdt: number;
  availableUsdt: number;
  openMarginUsdt: number;
  effectiveReserveFloorUsdt?: number;
}): GuardResult {
  const checks: RiskCheck[] = [];
  const combined = input.longMarginUsdt + input.shortMarginUsdt;

  push(
    checks,
    "maxMarginPerTradeUsdt",
    input.longMarginUsdt <= input.policy.maxMarginPerTradeUsdt + 1e-9 &&
      input.shortMarginUsdt <= input.policy.maxMarginPerTradeUsdt + 1e-9,
    `Long margin ${input.longMarginUsdt.toFixed(4)} / short margin ${input.shortMarginUsdt.toFixed(4)} vs per-trade max ${input.policy.maxMarginPerTradeUsdt}`,
  );

  const totalAfter = input.openMarginUsdt + combined;
  push(
    checks,
    "maxTotalOpenMarginUsdt",
    totalAfter <= input.policy.maxTotalOpenMarginUsdt + 1e-9,
    `Combined hedge margin after trade ${totalAfter.toFixed(4)} vs max ${input.policy.maxTotalOpenMarginUsdt}`,
  );

  const freeAfter = input.availableUsdt - combined;
  const reserveFloorUsdt = input.effectiveReserveFloorUsdt ?? input.policy.minUnallocatedReserveUsdt;
  push(
    checks,
    "minUnallocatedReserveUsdt",
    freeAfter + 1e-9 >= reserveFloorUsdt,
    `Free USDT after hedge pair ${freeAfter.toFixed(4)} vs reserve floor ${reserveFloorUsdt}`,
  );

  return finalize(checks);
}

function finalize(checks: RiskCheck[]): GuardResult {
  const reasons = checks.filter((check) => !check.ok).map((check) => check.detail);
  return { ok: reasons.length === 0, checks, reasons };
}

export function estimateInitialMargin(qty: number, price: number, leverage: number): number {
  if (leverage <= 0) return Number.POSITIVE_INFINITY;
  return (qty * price) / leverage;
}

export function positionSideFromOpen(side: "BUY" | "SELL"): PositionSide {
  return side === "BUY" ? "LONG" : "SHORT";
}

/**
 * Bitunix hedge-mode close grammar is inverted versus typical CEX APIs:
 * close long = BUY + CLOSE, close short = SELL + CLOSE.
 */
export function hedgeCloseSide(positionSide: PositionSide): "BUY" | "SELL" {
  return positionSide === "LONG" ? "BUY" : "SELL";
}

export function oneWayCloseSide(positionSide: PositionSide): "BUY" | "SELL" {
  return positionSide === "LONG" ? "SELL" : "BUY";
}
