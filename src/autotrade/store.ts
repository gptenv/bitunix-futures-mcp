import {
  DEFAULT_AUTOTRADE_CONFIG,
  parseAutotradeConfig,
  type AutotradeConfig,
  type AutotradeConfigPatch,
  type AutotradeEvent,
  type AutotradeTrigger,
  autotradeConfigPatchSchema,
  autotradeConfigSchema,
} from "./config.js";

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

export class MemoryAutotradeStore implements AutotradeStore {
  readonly location: string;
  private config: AutotradeConfig;
  private triggers: AutotradeTrigger[] = [];
  private events: AutotradeEvent[] = [];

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
    const parsed = autotradeConfigPatchSchema.parse(patch);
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
}
