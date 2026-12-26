import { z } from "zod";

export const HARD_MAX_LEVERAGE = 10;
export const DEFAULT_MAX_LEVERAGE = 5;

export const marginModeSchema = z.enum(["ISOLATED", "CROSS"]);
export const positionModeSchema = z.enum(["ONE_WAY", "HEDGE"]);

export const riskPolicySchema = z.object({
  dryRun: z.boolean().default(true),
  preauthorizedTrading: z.boolean().default(false),
  maxLeverage: z.number().int().min(1).max(HARD_MAX_LEVERAGE).default(DEFAULT_MAX_LEVERAGE),
  preferredMarginMode: marginModeSchema.default("ISOLATED"),
  positionMode: positionModeSchema.default("HEDGE"),
  minUnallocatedReserveUsdt: z.number().nonnegative().default(100),
  maxMarginPerTradeUsdt: z.number().positive().default(100),
  maxTotalOpenMarginUsdt: z.number().positive().default(280),
  maxDailyLossUsdt: z.number().positive().default(25),
  dailyLossTimezone: z.enum(["America/Toronto", "UTC"]).default("America/Toronto"),
  requireStopLoss: z.boolean().default(true),
  allowedSymbols: z.array(z.string().min(1)).optional(),
  blockedSymbols: z.array(z.string().min(1)).optional(),
});

export type RiskPolicy = z.infer<typeof riskPolicySchema>;
export type PolicyMarginMode = z.infer<typeof marginModeSchema>;
export type PolicyPositionMode = z.infer<typeof positionModeSchema>;

export const DEFAULT_RISK_POLICY: RiskPolicy = riskPolicySchema.parse({});

export const riskPolicyPatchSchema = z.object({
  dryRun: z.boolean().optional(),
  preauthorizedTrading: z.boolean().optional(),
  maxLeverage: z.number().int().min(1).max(HARD_MAX_LEVERAGE).optional(),
  preferredMarginMode: marginModeSchema.optional(),
  positionMode: positionModeSchema.optional(),
  minUnallocatedReserveUsdt: z.number().nonnegative().optional(),
  maxMarginPerTradeUsdt: z.number().positive().optional(),
  maxTotalOpenMarginUsdt: z.number().positive().optional(),
  maxDailyLossUsdt: z.number().positive().optional(),
  dailyLossTimezone: z.enum(["America/Toronto", "UTC"]).optional(),
  requireStopLoss: z.boolean().optional(),
  allowedSymbols: z.array(z.string().min(1)).optional(),
  blockedSymbols: z.array(z.string().min(1)).optional(),
});
export type RiskPolicyPatch = z.infer<typeof riskPolicyPatchSchema>;

export function isPersistedNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function readReserveFloorUsdt(value: unknown): number {
  return isPersistedNonNegativeNumber(value) ? value : 0;
}

export function parseRiskPolicyPatch(input: unknown): RiskPolicyPatch {
  const parsed = riskPolicyPatchSchema.parse(input ?? {});
  if (!input || typeof input !== "object") return {};
  const source = input as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined && value !== undefined) {
      patch[key] = value;
    }
  }
  return patch as RiskPolicyPatch;
}

export function mergeRiskPolicy(current: RiskPolicy, input: unknown): RiskPolicy {
  const patch = parseRiskPolicyPatch(input);
  const merged = riskPolicySchema.parse({ ...current, ...patch });
  if (Object.prototype.hasOwnProperty.call(patch, "minUnallocatedReserveUsdt")) {
    merged.minUnallocatedReserveUsdt = readReserveFloorUsdt(patch.minUnallocatedReserveUsdt);
  } else if (isPersistedNonNegativeNumber(current.minUnallocatedReserveUsdt)) {
    merged.minUnallocatedReserveUsdt = current.minUnallocatedReserveUsdt;
  }
  return merged;
}

export function normalizeSymbol(symbol: string): string {
  return symbol.trim().toUpperCase();
}

export function normalizeSymbolList(symbols: string[] | undefined): string[] | undefined {
  if (!symbols) return undefined;
  return [...new Set(symbols.map(normalizeSymbol).filter(Boolean))];
}

/** Bitunix margin-mode enum uses ISOLATION rather than ISOLATED. */
export function toBitunixMarginMode(mode: PolicyMarginMode): "ISOLATION" | "CROSS" {
  return mode === "CROSS" ? "CROSS" : "ISOLATION";
}

export function fromBitunixMarginMode(mode: string | undefined): PolicyMarginMode {
  if (!mode) return "ISOLATED";
  const upper = mode.toUpperCase();
  if (upper === "CROSS") return "CROSS";
  return "ISOLATED";
}
