import {
  DEFAULT_RISK_POLICY,
  isPersistedNonNegativeNumber,
  mergeRiskPolicy,
  normalizeSymbolList,
  readReserveFloorUsdt,
  riskPolicySchema,
  type RiskPolicy,
  type RiskPolicyPatch,
} from "./schema.js";

export interface PolicyStore {
  readonly location: string;
  load(): Promise<RiskPolicy>;
  save(policy: RiskPolicy): Promise<RiskPolicy>;
  update(patch: RiskPolicyPatch): Promise<RiskPolicy>;
}

export interface PolicyKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export const POLICY_KV_KEY = "risk-policy";

export function normalizePolicy(policy: RiskPolicy): RiskPolicy {
  return {
    ...policy,
    allowedSymbols: normalizeSymbolList(policy.allowedSymbols),
    blockedSymbols: normalizeSymbolList(policy.blockedSymbols),
  };
}

export function parseStoredPolicy(raw: unknown): RiskPolicy {
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const parsed = normalizePolicy(riskPolicySchema.parse({ ...DEFAULT_RISK_POLICY, ...source }));
  if (Object.prototype.hasOwnProperty.call(source, "minUnallocatedReserveUsdt")) {
    parsed.minUnallocatedReserveUsdt = readReserveFloorUsdt(source.minUnallocatedReserveUsdt);
  } else if (!isPersistedNonNegativeNumber(parsed.minUnallocatedReserveUsdt)) {
    parsed.minUnallocatedReserveUsdt = DEFAULT_RISK_POLICY.minUnallocatedReserveUsdt;
  }
  return parsed;
}

abstract class BasePolicyStore implements PolicyStore {
  abstract readonly location: string;
  abstract load(): Promise<RiskPolicy>;
  abstract save(policy: RiskPolicy): Promise<RiskPolicy>;

  async update(patch: RiskPolicyPatch): Promise<RiskPolicy> {
    const current = await this.load();
    return this.save(normalizePolicy(mergeRiskPolicy(current, patch)));
  }
}

export class MemoryPolicyStore extends BasePolicyStore {
  readonly location: string;
  private policy: RiskPolicy;

  constructor(initial: RiskPolicy = DEFAULT_RISK_POLICY, location = "memory") {
    super();
    this.location = location;
    this.policy = normalizePolicy(riskPolicySchema.parse(initial));
  }

  async load(): Promise<RiskPolicy> {
    return { ...this.policy };
  }

  async save(policy: RiskPolicy): Promise<RiskPolicy> {
    this.policy = normalizePolicy(riskPolicySchema.parse(policy));
    return { ...this.policy };
  }
}

export class KvPolicyStore extends BasePolicyStore {
  readonly location = "kv:POLICY_KV";

  constructor(private readonly kv: PolicyKv) {
    super();
  }

  async load(): Promise<RiskPolicy> {
    const raw = await this.kv.get(POLICY_KV_KEY);
    if (!raw) return { ...DEFAULT_RISK_POLICY };
    return parseStoredPolicy(JSON.parse(raw) as unknown);
  }

  async save(policy: RiskPolicy): Promise<RiskPolicy> {
    const normalized = normalizePolicy(riskPolicySchema.parse(policy));
    await this.kv.put(POLICY_KV_KEY, JSON.stringify(normalized));
    return normalized;
  }
}

export function createPolicyStore(kv: PolicyKv | undefined): PolicyStore {
  if (kv) return new KvPolicyStore(kv);
  return new MemoryPolicyStore(DEFAULT_RISK_POLICY, "memory:unbound-POLICY_KV");
}
