import {
  DEFAULT_AUTOTRADE_CONFIG,
  parseAutotradeConfig,
  type AutotradeConfig,
  type AutotradeConfigPatch,
  type AutotradeEvent,
  type AutotradeTrigger,
  autotradeConfigSchema,
  parseAutotradeConfigPatch,
} from "./config.js";
import {
  EMPTY_EXTRA_SCALP_STATE,
  type ExtraScalpState,
} from "./extra-scalp.js";
import { EMPTY_VOLATILE_TREND_STATE, type VolatileTrendState } from "./volatile-trend.js";

export type AutotradeLockName = "tick" | "extraScalp" | "volatileTrend";

export interface AutotradeLockResult {
  acquired: boolean;
  reclaimed: boolean;
  heldAt?: number;
}

export interface PolicyKvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface AutotradeStore {
  readonly location: string;
  loadConfig(): Promise<AutotradeConfig>;
  saveConfig(config: AutotradeConfig): Promise<AutotradeConfig>;
  updateConfig(patch: AutotradeConfigPatch): Promise<AutotradeConfig>;
  listTriggers(): Promise<AutotradeTrigger[]>;
  saveTrigger(trigger: AutotradeTrigger): Promise<AutotradeTrigger>;
  replaceTriggers(triggers: AutotradeTrigger[]): Promise<void>;
  appendEvent(event: AutotradeEvent): Promise<void>;
  listEvents(limit?: number): Promise<AutotradeEvent[]>;
  loadExtraScalpState(): Promise<ExtraScalpState>;
  saveExtraScalpState(state: ExtraScalpState): Promise<ExtraScalpState>;
  loadVolatileTrendState(): Promise<VolatileTrendState>;
  saveVolatileTrendState(state: VolatileTrendState): Promise<VolatileTrendState>;
  tryAcquireLock(name: AutotradeLockName, nowMs: number, ttlMs: number): Promise<AutotradeLockResult>;
  releaseLock(name: AutotradeLockName): Promise<void>;
  /**
   * Optional persisted runtime counters (order timestamps and symbol cooldowns).
   * Lets stateless Worker isolates and cron ticks share rate-limit state.
   */
  loadRuntimeState?(): Promise<unknown>;
  saveRuntimeState?(state: unknown): Promise<void>;
  /**
   * Optional persisted safe-boot marker. Returns true exactly once per store
   * lifetime (e.g. the first request after the autotrade state is created),
   * so stateless isolates do not reset a running engine on every cold start.
   */
  claimSafeBoot?(): Promise<boolean>;
}

export function normalizeExtraScalpState(state: Partial<ExtraScalpState> | undefined): ExtraScalpState {
  return {
    positions: Array.isArray(state?.positions) ? state.positions.map((position) => ({ ...position })) : [],
    closesCount: Number(state?.closesCount ?? 0),
    realizedNetProfitUsdt: Number(state?.realizedNetProfitUsdt ?? 0),
    lastMonitorAt: Number(state?.lastMonitorAt ?? 0),
    lastSkipReason: typeof state?.lastSkipReason === "string" ? state.lastSkipReason : "",
    lastCycleSummary: typeof state?.lastCycleSummary === "string" ? state.lastCycleSummary : "",
  };
}

export function normalizeVolatileTrendState(state: Partial<VolatileTrendState> | undefined): VolatileTrendState {
  return {
    positions: Array.isArray(state?.positions) ? state.positions.map((position) => ({ ...position })) : [],
    closesCount: Number(state?.closesCount ?? 0),
    tpClosesCount: Number(state?.tpClosesCount ?? 0),
    slClosesCount: Number(state?.slClosesCount ?? 0),
    realizedPnlUsdt: Number(state?.realizedPnlUsdt ?? 0),
    lastMonitorAt: Number(state?.lastMonitorAt ?? 0),
    lastSkipReason: typeof state?.lastSkipReason === "string" ? state.lastSkipReason : "",
    lastCycleSummary: typeof state?.lastCycleSummary === "string" ? state.lastCycleSummary : "",
  };
}

export class MemoryAutotradeStore implements AutotradeStore {
  readonly location: string;
  private config: AutotradeConfig;
  private triggers: AutotradeTrigger[] = [];
  private events: AutotradeEvent[] = [];
  private extraScalp: ExtraScalpState = { ...EMPTY_EXTRA_SCALP_STATE, positions: [] };
  private volatileTrend: VolatileTrendState = { ...EMPTY_VOLATILE_TREND_STATE, positions: [] };
  private locks = new Map<AutotradeLockName, number>();

  constructor(initial: AutotradeConfig = DEFAULT_AUTOTRADE_CONFIG, location = "memory:autotrade") {
    this.location = location;
    this.config = parseAutotradeConfig(initial);
  }

  async loadConfig(): Promise<AutotradeConfig> {
    return { ...this.config, symbols: [...this.config.symbols] };
  }

  async saveConfig(config: AutotradeConfig): Promise<AutotradeConfig> {
    this.config = autotradeConfigSchema.parse(config);
    return this.loadConfig();
  }

  async updateConfig(patch: AutotradeConfigPatch): Promise<AutotradeConfig> {
    const parsed = parseAutotradeConfigPatch(patch);
    return this.saveConfig(autotradeConfigSchema.parse({ ...this.config, ...parsed }));
  }

  async listTriggers(): Promise<AutotradeTrigger[]> {
    return this.triggers.map((trigger) => ({ ...trigger }));
  }

  async saveTrigger(trigger: AutotradeTrigger): Promise<AutotradeTrigger> {
    const index = this.triggers.findIndex((row) => row.id === trigger.id);
    if (index >= 0) this.triggers[index] = { ...trigger };
    else this.triggers.push({ ...trigger });
    return { ...trigger };
  }

  async replaceTriggers(triggers: AutotradeTrigger[]): Promise<void> {
    this.triggers = triggers.map((trigger) => ({ ...trigger }));
  }

  async appendEvent(event: AutotradeEvent): Promise<void> {
    this.events.unshift({ ...event });
    this.events = this.events.slice(0, 200);
  }

  async listEvents(limit = 30): Promise<AutotradeEvent[]> {
    return this.events.slice(0, limit).map((event) => ({ ...event }));
  }

  async loadExtraScalpState(): Promise<ExtraScalpState> {
    return normalizeExtraScalpState(this.extraScalp);
  }

  async saveExtraScalpState(state: ExtraScalpState): Promise<ExtraScalpState> {
    this.extraScalp = normalizeExtraScalpState(state);
    return this.loadExtraScalpState();
  }

  async loadVolatileTrendState(): Promise<VolatileTrendState> {
    return normalizeVolatileTrendState(this.volatileTrend);
  }

  async saveVolatileTrendState(state: VolatileTrendState): Promise<VolatileTrendState> {
    this.volatileTrend = normalizeVolatileTrendState(state);
    return this.loadVolatileTrendState();
  }

  async tryAcquireLock(name: AutotradeLockName, nowMs: number, ttlMs: number): Promise<AutotradeLockResult> {
    const heldAt = this.locks.get(name);
    if (heldAt !== undefined && nowMs - heldAt < ttlMs) {
      return { acquired: false, reclaimed: false, heldAt };
    }
    const reclaimed = heldAt !== undefined;
    this.locks.set(name, nowMs);
    return { acquired: true, reclaimed, heldAt };
  }

  async releaseLock(name: AutotradeLockName): Promise<void> {
    this.locks.delete(name);
  }
}
