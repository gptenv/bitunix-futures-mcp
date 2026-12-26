import {
  AUTOTRADE_HARD_MAX_LEVERAGE,
  type AutotradeConfig,
} from "../autotrade/config.js";
import {
  computeReserveFloor,
  type ReserveFloorInput,
  type ReservePositionInput,
} from "../autotrade/scaling.js";
import type { RiskPolicy } from "../policy/schema.js";

export interface AutotradeGuardInput {
  policy: RiskPolicy;
  config: AutotradeConfig;
  leverage: number;
  marginRequiredUsdt: number;
  availableUsdt: number;
  openLegs: number;
  dailyPnlUsdt: number;
  entryPrice: number;
  slPrice: number;
  side: "LONG" | "SHORT";
  ordersInLastMinute: number;
  symbolCoolingDown: boolean;
  equityUsdt?: number;
  openMarginUsdt?: number;
  positions?: ReservePositionInput[];
  effectiveReserveFloorUsdt?: number;
}

export interface AutotradeGuardResult {
  ok: boolean;
  reasons: string[];
  reserveFloorUsdt: number;
  maxStopDistanceBps: number;
}

export function autotradeReserveFloor(
  policy: RiskPolicy,
  context?: Omit<ReserveFloorInput, "userReserveFloorUsdt">,
): number {
  const userReserveFloorUsdt =
    typeof policy.minUnallocatedReserveUsdt === "number" &&
    Number.isFinite(policy.minUnallocatedReserveUsdt) &&
    policy.minUnallocatedReserveUsdt >= 0
      ? policy.minUnallocatedReserveUsdt
      : 0;
  if (!context) return userReserveFloorUsdt;
  return computeReserveFloor({
    ...context,
    userReserveFloorUsdt,
  }).effectiveReserveFloorUsdt;
}

export function maxStopDistanceBps(leverage: number): number {
  const liquidationDistanceBps = (1 / Math.max(leverage, 1)) * 10_000;
  return liquidationDistanceBps * 0.4;
}

export function stopDistanceBps(entryPrice: number, slPrice: number): number {
  if (entryPrice <= 0) return Number.POSITIVE_INFINITY;
  return (Math.abs(entryPrice - slPrice) / entryPrice) * 10_000;
}

export function evaluateAutotradeEntry(input: AutotradeGuardInput): AutotradeGuardResult {
  const reasons: string[] = [];
  const reserveFloorUsdt =
    input.effectiveReserveFloorUsdt ??
    autotradeReserveFloor(input.policy, {
      equityUsdt: input.equityUsdt ?? input.availableUsdt,
      availableUsdt: input.availableUsdt,
      openMarginUsdt: input.openMarginUsdt ?? 0,
      leverage: input.leverage,
      slBps: stopDistanceBps(input.entryPrice, input.slPrice),
      slippageBps: input.config.slippageBps,
      positions: input.positions ?? [],
    });
  const leverageCap = Math.min(input.policy.maxLeverage, AUTOTRADE_HARD_MAX_LEVERAGE);
  const maxSlBps = maxStopDistanceBps(input.leverage);

  if (input.leverage < 1 || input.leverage > leverageCap) {
    reasons.push(`Autotrade leverage ${input.leverage}x exceeds hard cap ${leverageCap}x`);
  }
  if (input.policy.preferredMarginMode !== "ISOLATED") {
    reasons.push("Autotrade requires ISOLATED margin mode");
  }
  if (input.openLegs >= input.config.maxOpenLegs) {
    reasons.push(`Open legs ${input.openLegs} reached maxOpenLegs ${input.config.maxOpenLegs}`);
  }
  if (input.ordersInLastMinute >= input.config.maxOrdersPerMinute) {
    reasons.push(`Order cap ${input.config.maxOrdersPerMinute}/minute reached`);
  }
  if (input.symbolCoolingDown) {
    reasons.push("Symbol cooldown is active");
  }

  const freeAfter = input.availableUsdt - input.marginRequiredUsdt;
  if (freeAfter + 1e-9 < reserveFloorUsdt) {
    reasons.push(
      `Free collateral after entry ${freeAfter.toFixed(4)} would breach reserve floor ${reserveFloorUsdt}`,
    );
  }

  const dailyLoss = input.dailyPnlUsdt < 0 ? -input.dailyPnlUsdt : 0;
  if (dailyLoss >= input.policy.maxDailyLossUsdt) {
    reasons.push(`Daily loss ${dailyLoss.toFixed(4)} reached circuit breaker ${input.policy.maxDailyLossUsdt}`);
  }

  const slOk =
    input.side === "LONG" ? input.slPrice < input.entryPrice : input.slPrice > input.entryPrice;
  if (!slOk || input.slPrice <= 0) {
    reasons.push("Autotrade entries require a stop-loss on the protective side of entry");
  }
  const slBps = stopDistanceBps(input.entryPrice, input.slPrice);
  if (slBps > maxSlBps + 1e-6) {
    reasons.push(
      `Stop distance ${slBps.toFixed(2)} bps exceeds 40% of theoretical liquidation distance (${maxSlBps.toFixed(2)} bps)`,
    );
  }

  return { ok: reasons.length === 0, reasons, reserveFloorUsdt, maxStopDistanceBps: maxSlBps };
}
