import { z } from "zod";

export const AUTOTRADE_HARD_MAX_LEVERAGE = 5;
export const MAKER_FEE_BPS = 2;
export const TAKER_FEE_BPS = 6;

export const autotradeConfigSchema = z.object({
  engineStatus: z.enum(["STOPPED", "RUNNING"]).default("STOPPED"),
  dryRun: z.boolean().default(true),
  marginPerLegUsdt: z.number().positive().max(25).default(3),
  leverage: z.number().int().min(1).max(AUTOTRADE_HARD_MAX_LEVERAGE).default(3),
  minNetProfitBps: z.number().nonnegative().default(8),
  slippageBps: z.number().nonnegative().default(3),
  preferMaker: z.boolean().default(true),
  tickIntervalMs: z.number().int().min(5000).default(15000),
  maxOrdersPerMinute: z.number().int().min(1).max(12).default(6),
  symbolCooldownSec: z.number().int().min(0).default(60),
  maxOpenLegs: z.number().int().min(1).max(8).default(4),
  hedgeModeEnabled: z.boolean().default(true),
  autoArmTriggers: z.boolean().default(true),
  dailyLossTimezone: z.enum(["America/Toronto", "UTC"]).default("America/Toronto"),
  symbols: z.array(z.string().min(1)).default([]),
  altcoinOnly: z.boolean().default(true),
  dynamicScaling: z.boolean().default(true),
  extraScalpEnabled: z.boolean().default(true),
  extraScalpMonitorIntervalSec: z.number().int().min(10).max(300).default(30),
  extraScalpMinNetProfitUsdt: z.number().nonnegative().default(0.1),
  extraScalpMaxPositions: z.number().int().min(0).max(8).default(0),
  extraScalpMarginPerOrderUsdt: z.number().nonnegative().default(0),
  extraScalpMaxLeverage: z.number().int().min(1).max(AUTOTRADE_HARD_MAX_LEVERAGE).default(3),
  volatileTrendEnabled: z.boolean().default(true),
  volatileTrendMinVolume24hUsdt: z.number().nonnegative().default(300_000),
  volatileTrendTpPnlUsdt: z.number().positive().default(0.05),
  volatileTrendSlPnlUsdt: z.number().positive().default(0.001),
  volatileTrendMaxPositions: z.number().int().min(0).max(8).default(0),
  volatileTrendMarginPerOrderUsdt: z.number().nonnegative().default(0),
  volatileTrendMaxLeverage: z.number().int().min(1).max(AUTOTRADE_HARD_MAX_LEVERAGE).default(3),
  manuallyStopped: z.boolean().default(false),
});

export type AutotradeConfig = z.infer<typeof autotradeConfigSchema>;
export const DEFAULT_AUTOTRADE_CONFIG: AutotradeConfig = autotradeConfigSchema.parse({});

export const autotradeConfigPatchSchema = z.object({
  dryRun: z.boolean().optional(),
  marginPerLegUsdt: z.number().positive().max(25).optional(),
  leverage: z.number().int().min(1).max(AUTOTRADE_HARD_MAX_LEVERAGE).optional(),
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
  symbols: z.array(z.string().min(1)).optional(),
  altcoinOnly: z.boolean().optional(),
  dynamicScaling: z.boolean().optional(),
  extraScalpEnabled: z.boolean().optional(),
  extraScalpMonitorIntervalSec: z.number().int().min(10).max(300).optional(),
  extraScalpMinNetProfitUsdt: z.number().nonnegative().optional(),
  extraScalpMaxPositions: z.number().int().min(0).max(8).optional(),
  extraScalpMarginPerOrderUsdt: z.number().nonnegative().optional(),
  extraScalpMaxLeverage: z.number().int().min(1).max(AUTOTRADE_HARD_MAX_LEVERAGE).optional(),
  volatileTrendEnabled: z.boolean().optional(),
  volatileTrendMinVolume24hUsdt: z.number().nonnegative().optional(),
  volatileTrendTpPnlUsdt: z.number().positive().optional(),
  volatileTrendSlPnlUsdt: z.number().positive().optional(),
  volatileTrendMaxPositions: z.number().int().min(0).max(8).optional(),
  volatileTrendMarginPerOrderUsdt: z.number().nonnegative().optional(),
  volatileTrendMaxLeverage: z.number().int().min(1).max(AUTOTRADE_HARD_MAX_LEVERAGE).optional(),
});
export type AutotradeConfigPatch = z.infer<typeof autotradeConfigPatchSchema>;

export function parseAutotradeConfigPatch(input: unknown): AutotradeConfigPatch {
  const parsed = autotradeConfigPatchSchema.parse(input ?? {});
  if (!input || typeof input !== "object") return {};
  const source = input as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined && value !== undefined) {
      patch[key] = value;
    }
  }
  return patch as AutotradeConfigPatch;
}

export const triggerTypeSchema = z.enum([
  "PRICE_ABOVE",
  "PRICE_BELOW",
  "IMBALANCE_SPIKE",
  "SPREAD_TIGHT",
  "VOLATILITY_BREAKOUT",
  "PNL_TAKE_PROFIT",
  "DRAWDOWN_HEDGE",
  "RESERVE_FLOOR_BREACH",
]);
export type TriggerType = z.infer<typeof triggerTypeSchema>;

export interface AutotradeTrigger {
  id: string;
  type: TriggerType;
  symbol?: string;
  status: "ACTIVE" | "FIRED" | "CANCELLED" | "DISARMED";
  threshold: number;
  side?: "LONG" | "SHORT" | "HEDGE";
  note: string;
  createdAt: number;
  firedAt?: number;
}

export interface AutotradeEvent {
  id: string;
  at: number;
  kind: string;
  message: string;
  detail?: Record<string, unknown>;
}

export function parseAutotradeConfig(raw: unknown): AutotradeConfig {
  const base = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return autotradeConfigSchema.parse({ ...DEFAULT_AUTOTRADE_CONFIG, ...base });
}
