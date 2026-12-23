import { mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import { dirname } from "node:path";
import { DEFAULT_RISK_POLICY, riskPolicySchema, type RiskPolicy } from "./schema.js";
import { normalizePolicy, parseStoredPolicy, type PolicyStore } from "./store.js";
import { riskPolicyPatchSchema, type RiskPolicyPatch } from "./schema.js";

/** Node-only file persistence for the optional local stdio entrypoint. */
export class FilePolicyStore implements PolicyStore {
  readonly location: string;

  constructor(private readonly path: string) {
    this.location = path;
  }

  get filePath(): string {
    return this.path;
  }

  async load(): Promise<RiskPolicy> {
    try {
      const raw = await readFile(this.path, "utf8");
      return parseStoredPolicy(JSON.parse(raw) as unknown);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return { ...DEFAULT_RISK_POLICY };
      }
      throw error;
    }
  }

  async save(policy: RiskPolicy): Promise<RiskPolicy> {
    const normalized = normalizePolicy(riskPolicySchema.parse(policy));
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    await writeFile(this.path, `${JSON.stringify(normalized, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await chmod(this.path, 0o600);
    return normalized;
  }

  async update(patch: RiskPolicyPatch): Promise<RiskPolicy> {
    const current = await this.load();
    const parsedPatch = riskPolicyPatchSchema.parse(patch);
    return this.save(
      riskPolicySchema.parse({
        ...current,
        ...parsedPatch,
      }),
    );
  }
}
