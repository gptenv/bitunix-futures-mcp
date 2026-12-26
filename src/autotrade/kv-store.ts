import {
  DEFAULT_AUTOTRADE_CONFIG,
  autotradeConfigSchema,
  parseAutotradeConfigPatch,
  parseAutotradeConfig,
  type AutotradeConfig,
  type AutotradeConfigPatch,
  type AutotradeEvent,
  type AutotradeTrigger,
} from "./config.js";
import {
  EMPTY_EXTRA_SCALP_STATE,
  type ExtraScalpState,
} from "./extra-scalp.js";
import { EMPTY_VOLATILE_TREND_STATE, type VolatileTrendState } from "./volatile-trend.js";
import {
  MemoryAutotradeStore,
  normalizeExtraScalpState,
  normalizeVolatileTrendState,
  type AutotradeLockName,
  type AutotradeLockResult,
  type AutotradeStore,
  type PolicyKvLike,
} from "./store.js";

export const AUTOTRADE_KV_CONFIG_KEY = "autotrade:config";
export const AUTOTRADE_KV_TRIGGERS_KEY = "autotrade:triggers";
export const AUTOTRADE_KV_EVENTS_KEY = "autotrade:events";
export const AUTOTRADE_KV_RUNTIME_KEY = "autotrade:runtime";
export const AUTOTRADE_KV_BOOT_KEY = "autotrade:boot";
export const AUTOTRADE_KV_EXTRA_SCALP_KEY = "autotrade:extra-scalp";
export const AUTOTRADE_KV_VOLATILE_TREND_KEY = "autotrade:volatile-trend";
export const AUTOTRADE_KV_LOCK_PREFIX = "autotrade:lock:";

const MAX_EVENTS = 200;

async function readJson<T>(kv: PolicyKvLike, key: string): Promise<T | undefined> {
  const raw = await kv.get(key);
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

/**
 * Autotrade persistence backed by the Worker's POLICY_KV namespace.
 * Replaces the Postgres store used by the Grok Build deployment so the
 * Cloudflare Worker keeps config, triggers, and events across isolates.
 */
export class KvAutotradeStore implements AutotradeStore {
  readonly location = "kv:POLICY_KV:autotrade";

  constructor(private readonly kv: PolicyKvLike) {}

  async loadConfig(): Promise<AutotradeConfig> {
    const raw = await readJson<unknown>(this.kv, AUTOTRADE_KV_CONFIG_KEY);
    if (raw === undefined) return parseAutotradeConfig(DEFAULT_AUTOTRADE_CONFIG);
    return parseAutotradeConfig(raw);
  }

  async saveConfig(config: AutotradeConfig): Promise<AutotradeConfig> {
    const parsed = autotradeConfigSchema.parse(config);
    await this.kv.put(AUTOTRADE_KV_CONFIG_KEY, JSON.stringify(parsed));
    return this.loadConfig();
  }

  async updateConfig(patch: AutotradeConfigPatch): Promise<AutotradeConfig> {
    const parsed = parseAutotradeConfigPatch(patch);
    const current = await this.loadConfig();
    return this.saveConfig(autotradeConfigSchema.parse({ ...current, ...parsed }));
  }

  async listTriggers(): Promise<AutotradeTrigger[]> {
    const raw = await readJson<AutotradeTrigger[]>(this.kv, AUTOTRADE_KV_TRIGGERS_KEY);
    return Array.isArray(raw) ? raw.map((trigger) => ({ ...trigger })) : [];
  }

  async saveTrigger(trigger: AutotradeTrigger): Promise<AutotradeTrigger> {
    const triggers = await this.listTriggers();
    const index = triggers.findIndex((row) => row.id === trigger.id);
    if (index >= 0) triggers[index] = { ...trigger };
    else triggers.push({ ...trigger });
    await this.kv.put(AUTOTRADE_KV_TRIGGERS_KEY, JSON.stringify(triggers));
    return { ...trigger };
  }

  async replaceTriggers(triggers: AutotradeTrigger[]): Promise<void> {
    await this.kv.put(AUTOTRADE_KV_TRIGGERS_KEY, JSON.stringify(triggers.map((trigger) => ({ ...trigger }))));
  }

  async appendEvent(event: AutotradeEvent): Promise<void> {
    const events = await this.readEvents();
    events.unshift({ ...event });
    await this.kv.put(AUTOTRADE_KV_EVENTS_KEY, JSON.stringify(events.slice(0, MAX_EVENTS)));
  }

  async listEvents(limit = 30): Promise<AutotradeEvent[]> {
    return (await this.readEvents()).slice(0, limit).map((event) => ({ ...event }));
  }

  private async readEvents(): Promise<AutotradeEvent[]> {
    const raw = await readJson<AutotradeEvent[]>(this.kv, AUTOTRADE_KV_EVENTS_KEY);
    return Array.isArray(raw) ? raw : [];
  }

  async loadExtraScalpState(): Promise<ExtraScalpState> {
    const raw = await readJson<Partial<ExtraScalpState>>(this.kv, AUTOTRADE_KV_EXTRA_SCALP_KEY);
    if (!raw || typeof raw !== "object") return normalizeExtraScalpState(EMPTY_EXTRA_SCALP_STATE);
    return normalizeExtraScalpState(raw);
  }

  async saveExtraScalpState(state: ExtraScalpState): Promise<ExtraScalpState> {
    await this.kv.put(AUTOTRADE_KV_EXTRA_SCALP_KEY, JSON.stringify(normalizeExtraScalpState(state)));
    return this.loadExtraScalpState();
  }

  async loadVolatileTrendState(): Promise<VolatileTrendState> {
    const raw = await readJson<Partial<VolatileTrendState>>(this.kv, AUTOTRADE_KV_VOLATILE_TREND_KEY);
    if (!raw || typeof raw !== "object") return normalizeVolatileTrendState(EMPTY_VOLATILE_TREND_STATE);
    return normalizeVolatileTrendState(raw);
  }

  async saveVolatileTrendState(state: VolatileTrendState): Promise<VolatileTrendState> {
    await this.kv.put(AUTOTRADE_KV_VOLATILE_TREND_KEY, JSON.stringify(normalizeVolatileTrendState(state)));
    return this.loadVolatileTrendState();
  }

  /**
   * Best-effort cross-isolate lock stored in POLICY_KV. A lock older than ttlMs
   * (45 seconds in the engine) is reclaimed so a hung request cannot wedge a loop.
   * KV is eventually consistent, so the in-memory lock in the engine remains the
   * primary guard within one isolate.
   */
  async tryAcquireLock(name: AutotradeLockName, nowMs: number, ttlMs: number): Promise<AutotradeLockResult> {
    const key = `${AUTOTRADE_KV_LOCK_PREFIX}${name}`;
    const raw = await this.kv.get(key);
    const parsed = raw ? Number(raw) : Number.NaN;
    const heldAt = Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
    if (heldAt !== undefined && nowMs - heldAt < ttlMs) {
      return { acquired: false, reclaimed: false, heldAt };
    }
    await this.kv.put(key, String(nowMs));
    return { acquired: true, reclaimed: heldAt !== undefined, heldAt };
  }

  async releaseLock(name: AutotradeLockName): Promise<void> {
    await this.kv.put(`${AUTOTRADE_KV_LOCK_PREFIX}${name}`, "");
  }

  async loadRuntimeState(): Promise<unknown> {
    return readJson<unknown>(this.kv, AUTOTRADE_KV_RUNTIME_KEY);
  }

  async saveRuntimeState(state: unknown): Promise<void> {
    await this.kv.put(AUTOTRADE_KV_RUNTIME_KEY, JSON.stringify(state));
  }

  async claimSafeBoot(): Promise<boolean> {
    const seen = await this.kv.get(AUTOTRADE_KV_BOOT_KEY);
    if (seen) return false;
    await this.kv.put(AUTOTRADE_KV_BOOT_KEY, new Date().toISOString());
    return true;
  }
}

const fallbackMemory = new MemoryAutotradeStore(undefined, "memory:unbound-POLICY_KV:autotrade");

export function createAutotradeStore(kv: PolicyKvLike | undefined): AutotradeStore {
  if (kv) return new KvAutotradeStore(kv);
  return fallbackMemory;
}
