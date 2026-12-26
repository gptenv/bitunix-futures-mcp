import type { PendingPosition } from "../bitunix/types.js";
import type { RiskPolicy } from "../policy/schema.js";
import { toNumber } from "../util/numbers.js";
import type { AnalyzedMarket } from "./analyzer.js";
import {
  AUTOTRADE_HARD_MAX_LEVERAGE,
  TAKER_FEE_BPS,
  type AutotradeConfig,
} from "./config.js";
import { feePlan, netProfitBps } from "./fees.js";

export type ScalingTier = "INSUFFICIENT" | "MICRO" | "SMALL" | "MEDIUM" | "LARGE";

export interface ReservePositionInput {
  qty: number;
  price: number;
  margin: number;
  leverage: number;
}

export interface ReserveFloorInput {
  userReserveFloorUsdt: number;
  equityUsdt: number;
  availableUsdt: number;
  openMarginUsdt: number;
  leverage: number;
  slBps: number;
  slippageBps: number;
  positions: ReservePositionInput[];
}

export interface ReserveFloorResult {
  userReserveFloorUsdt: number;
  hardMinReserveFloorUsdt: number;
  effectiveReserveFloorUsdt: number;
  deployableUsdt: number;
  reserveHeadroomUsdt: number;
}

export interface ScalingSnapshot extends ReserveFloorResult {
  tier: ScalingTier;
  marginPerLegUsdt: number;
  leverage: number;
  maxOpenLegs: number;
  maxOrdersPerMinute: number;
  symbolCooldownSec: number;
  hedgeAllowed: boolean;
  minSignalScore: number;
  tickIntervalMs: number;
  perSymbolExposureCap: number;
  dynamicScaling: boolean;
}

const MAINTENANCE_MARGIN_RATE = 0.01;
const SMALL_ACCOUNT_MAX_USDT = 50;

export function positionsFromPending(positions: PendingPosition[]): ReservePositionInput[] {
  return positions.map((position) => ({
    qty: toNumber(position.qty),
    price: toNumber(position.avgOpenPrice),
    margin: toNumber(position.margin),
    leverage: position.leverage > 0 ? position.leverage : 1,
  }));
}

export function operationalCushionUsdt(equityUsdt: number): number {
  if (!(equityUsdt > 0)) return 0;
  let cushion = Math.max(1.5, equityUsdt * 0.08);
  if (equityUsdt >= SMALL_ACCOUNT_MAX_USDT) {
    cushion = Math.min(cushion, 25);
  }
  cushion = Math.min(cushion, Math.max(equityUsdt * 0.25, Math.min(1.5, equityUsdt)));
  return Math.max(cushion, Math.min(1.5, equityUsdt));
}

export function positionSafetyBufferUsdt(
  positions: ReservePositionInput[],
  slBps: number,
  slippageBps: number,
): number {
  return positions.reduce((sum, position) => {
    const notional = Math.max(0, position.qty) * Math.max(0, position.price);
    if (notional <= 0) return sum;
    const leverage = Math.max(position.leverage, 1);
    const liquidationBps = (1 / leverage) * 10_000;
    const protectiveSlBps = Math.min(Math.max(slBps, 0), liquidationBps * 0.4);
    const maintenance = notional * MAINTENANCE_MARGIN_RATE;
    const stopLoss = notional * (protectiveSlBps / 10_000);
    const closeCost = notional * ((TAKER_FEE_BPS + Math.max(slippageBps, 0)) / 10_000);
    return sum + maintenance + stopLoss + closeCost;
  }, 0);
}

export function computeReserveFloor(input: ReserveFloorInput): ReserveFloorResult {
  const userReserveFloorUsdt =
    typeof input.userReserveFloorUsdt === "number" &&
    Number.isFinite(input.userReserveFloorUsdt) &&
    input.userReserveFloorUsdt >= 0
      ? input.userReserveFloorUsdt
      : 0;
  const equityUsdt = Math.max(0, input.equityUsdt);
  const availableUsdt = Number.isFinite(input.availableUsdt) ? Math.max(0, input.availableUsdt) : 0;
  const cushion = operationalCushionUsdt(equityUsdt);
  const positionBuffer = positionSafetyBufferUsdt(input.positions, input.slBps, input.slippageBps);
  let hardMinReserveFloorUsdt = cushion + positionBuffer;

  if (equityUsdt > 0) {
    hardMinReserveFloorUsdt = Math.max(hardMinReserveFloorUsdt, Math.min(1.5, equityUsdt));
    hardMinReserveFloorUsdt = Math.min(hardMinReserveFloorUsdt, equityUsdt);
    if (input.positions.length === 0 && equityUsdt <= SMALL_ACCOUNT_MAX_USDT) {
      const smallAccountCap = Math.max(Math.min(1.5, equityUsdt), equityUsdt * 0.2);
      hardMinReserveFloorUsdt = Math.min(hardMinReserveFloorUsdt, smallAccountCap);
    }
  } else {
    hardMinReserveFloorUsdt = 0;
  }

  const effectiveReserveFloorUsdt = Math.max(userReserveFloorUsdt, hardMinReserveFloorUsdt);
  const reserveHeadroomUsdt = availableUsdt - effectiveReserveFloorUsdt;
  return {
    userReserveFloorUsdt,
    hardMinReserveFloorUsdt,
    effectiveReserveFloorUsdt,
    deployableUsdt: Math.max(0, availableUsdt - effectiveReserveFloorUsdt),
    reserveHeadroomUsdt,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function lerp(start: number, end: number, t: number): number {
  return start + (end - start) * clamp(t, 0, 1);
}

export function classifyTier(deployableUsdt: number): ScalingTier {
  if (!(deployableUsdt > 0)) return "INSUFFICIENT";
  if (deployableUsdt < 15) return "MICRO";
  if (deployableUsdt < 75) return "SMALL";
  if (deployableUsdt < 300) return "MEDIUM";
  return "LARGE";
}

export function minExchangeMarginUsdt(market: Pick<AnalyzedMarket, "minTradeVolume" | "markPrice">, leverage: number): number {
  const qty = toNumber(market.minTradeVolume);
  if (qty <= 0 || market.markPrice <= 0 || leverage <= 0) return Number.POSITIVE_INFINITY;
  return (qty * market.markPrice) / leverage;
}

export function marketFitsCapital(input: {
  market: Pick<AnalyzedMarket, "minTradeVolume" | "markPrice">;
  leverage: number;
  deployableUsdt: number;
  maxMarginPerTradeUsdt: number;
  legs?: number;
}): boolean {
  const legs = input.legs ?? 1;
  const minMargin = minExchangeMarginUsdt(input.market, input.leverage) * legs;
  return (
    Number.isFinite(minMargin) &&
    minMargin <= input.deployableUsdt + 1e-9 &&
    minMargin / legs <= input.maxMarginPerTradeUsdt + 1e-9
  );
}

export function expectedNetProfitUsdt(input: {
  qty: number;
  price: number;
  tpBps: number;
  config: Pick<AutotradeConfig, "preferMaker" | "slippageBps" | "minNetProfitBps">;
}): number {
  const fees = feePlan(input.config);
  const netBps = netProfitBps(input.tpBps, fees);
  return (Math.max(0, input.qty) * Math.max(0, input.price) * netBps) / 10_000;
}

export function computeScaling(input: {
  policy: RiskPolicy;
  config: AutotradeConfig;
  equityUsdt: number;
  availableUsdt: number;
  openMarginUsdt: number;
  positions: ReservePositionInput[];
  slBps?: number;
}): ScalingSnapshot {
  const leverageCap = Math.min(input.policy.maxLeverage, AUTOTRADE_HARD_MAX_LEVERAGE, input.config.leverage || 3);
  const slBps = input.slBps ?? (1 / Math.max(leverageCap, 1)) * 10_000 * 0.4;
  const floor = computeReserveFloor({
    userReserveFloorUsdt:
      typeof input.policy.minUnallocatedReserveUsdt === "number" &&
      Number.isFinite(input.policy.minUnallocatedReserveUsdt) &&
      input.policy.minUnallocatedReserveUsdt >= 0
        ? input.policy.minUnallocatedReserveUsdt
        : 0,
    equityUsdt: input.equityUsdt,
    availableUsdt: input.availableUsdt,
    openMarginUsdt: input.openMarginUsdt,
    leverage: leverageCap,
    slBps,
    slippageBps: input.config.slippageBps,
    positions: input.positions,
  });
  const tier = classifyTier(floor.deployableUsdt);
  const maxMargin = input.policy.maxMarginPerTradeUsdt;
  const remainingTotal = Math.max(0, input.policy.maxTotalOpenMarginUsdt - input.openMarginUsdt);

  let marginPerLegUsdt = input.config.marginPerLegUsdt;
  let leverage = Math.min(input.config.leverage, input.policy.maxLeverage, AUTOTRADE_HARD_MAX_LEVERAGE);
  let maxOpenLegs = input.config.maxOpenLegs;
  let maxOrdersPerMinute = input.config.maxOrdersPerMinute;
  let symbolCooldownSec = input.config.symbolCooldownSec;
  let hedgeAllowed = input.config.hedgeModeEnabled;
  let minSignalScore = 14;
  let tickIntervalMs = input.config.tickIntervalMs;
  let perSymbolExposureCap = 2;

  if (input.config.dynamicScaling) {
    if (tier === "INSUFFICIENT") {
      marginPerLegUsdt = 0;
      leverage = Math.min(2, input.policy.maxLeverage, AUTOTRADE_HARD_MAX_LEVERAGE);
      maxOpenLegs = 1;
      maxOrdersPerMinute = 1;
      symbolCooldownSec = Math.max(input.config.symbolCooldownSec, 120);
      hedgeAllowed = false;
      minSignalScore = 22;
      tickIntervalMs = Math.max(input.config.tickIntervalMs, 30_000);
      perSymbolExposureCap = 1;
    } else if (tier === "MICRO") {
      leverage = Math.min(2, input.policy.maxLeverage, AUTOTRADE_HARD_MAX_LEVERAGE);
      marginPerLegUsdt = clamp(Math.min(floor.deployableUsdt, maxMargin), 0, maxMargin);
      const hedgeFits = input.config.hedgeModeEnabled && floor.deployableUsdt >= 2 * Math.max(marginPerLegUsdt * 0.5, 1);
      maxOpenLegs = hedgeFits ? 2 : 1;
      maxOrdersPerMinute = 2;
      symbolCooldownSec = Math.max(input.config.symbolCooldownSec, 120);
      hedgeAllowed = hedgeFits;
      minSignalScore = 20;
      tickIntervalMs = Math.max(input.config.tickIntervalMs, 30_000);
      perSymbolExposureCap = 1;
    } else if (tier === "SMALL") {
      const t = (floor.deployableUsdt - 15) / 60;
      leverage = Math.min(floor.deployableUsdt < 40 ? 2 : 3, input.policy.maxLeverage, AUTOTRADE_HARD_MAX_LEVERAGE);
      marginPerLegUsdt = clamp(floor.deployableUsdt * 0.08, 0, maxMargin);
      maxOpenLegs = Math.round(lerp(2, 4, t));
      maxOrdersPerMinute = floor.deployableUsdt < 40 ? 3 : 4;
      symbolCooldownSec = Math.max(input.config.symbolCooldownSec, 75);
      hedgeAllowed = input.config.hedgeModeEnabled && floor.deployableUsdt >= 2 * marginPerLegUsdt;
      minSignalScore = 16;
      tickIntervalMs = Math.max(input.config.tickIntervalMs, 20_000);
      perSymbolExposureCap = 1;
    } else if (tier === "MEDIUM") {
      const t = (floor.deployableUsdt - 75) / 225;
      leverage = Math.min(floor.deployableUsdt < 180 ? 3 : 4, input.policy.maxLeverage, AUTOTRADE_HARD_MAX_LEVERAGE);
      marginPerLegUsdt = clamp(floor.deployableUsdt * 0.06, 0, maxMargin);
      maxOpenLegs = Math.round(lerp(4, 6, t));
      maxOrdersPerMinute = 5;
      symbolCooldownSec = Math.max(input.config.symbolCooldownSec, 60);
      hedgeAllowed = input.config.hedgeModeEnabled;
      minSignalScore = 14;
      tickIntervalMs = input.config.tickIntervalMs;
      perSymbolExposureCap = 2;
    } else {
      leverage = Math.min(Math.max(input.config.leverage, 3), input.policy.maxLeverage, AUTOTRADE_HARD_MAX_LEVERAGE);
      marginPerLegUsdt = clamp(floor.deployableUsdt * 0.05, 0, Math.min(maxMargin, remainingTotal || maxMargin));
      maxOpenLegs = floor.deployableUsdt >= 600 ? 8 : floor.deployableUsdt >= 450 ? 7 : 6;
      maxOrdersPerMinute = 6;
      symbolCooldownSec = Math.max(input.config.symbolCooldownSec, 60);
      hedgeAllowed = input.config.hedgeModeEnabled;
      minSignalScore = 14;
      tickIntervalMs = input.config.tickIntervalMs;
      perSymbolExposureCap = 1;
    }
  }

  maxOpenLegs = clamp(maxOpenLegs, 1, 8);
  maxOrdersPerMinute = clamp(maxOrdersPerMinute, 1, 12);
  leverage = clamp(Math.round(leverage), 1, Math.min(input.policy.maxLeverage, AUTOTRADE_HARD_MAX_LEVERAGE));

  return {
    ...floor,
    tier,
    marginPerLegUsdt,
    leverage,
    maxOpenLegs,
    maxOrdersPerMinute,
    symbolCooldownSec,
    hedgeAllowed,
    minSignalScore,
    tickIntervalMs,
    perSymbolExposureCap,
    dynamicScaling: input.config.dynamicScaling,
  };
}

export function applyScalingToConfig(config: AutotradeConfig, scaling: ScalingSnapshot): AutotradeConfig {
  if (!config.dynamicScaling) {
    return {
      ...config,
      hedgeModeEnabled: config.hedgeModeEnabled && scaling.hedgeAllowed,
    };
  }
  return {
    ...config,
    marginPerLegUsdt: Math.max(scaling.marginPerLegUsdt, 0.0001),
    leverage: scaling.leverage,
    maxOpenLegs: scaling.maxOpenLegs,
    maxOrdersPerMinute: scaling.maxOrdersPerMinute,
    symbolCooldownSec: scaling.symbolCooldownSec,
    hedgeModeEnabled: config.hedgeModeEnabled && scaling.hedgeAllowed,
    tickIntervalMs: scaling.tickIntervalMs,
  };
}
