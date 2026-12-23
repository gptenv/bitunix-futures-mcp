import { homedir } from "node:os";
import { join } from "node:path";

export interface AppConfig {
  apiKey: string | undefined;
  apiSecret: string | undefined;
  baseUrl: string;
  policyPath: string;
}

function readEnv(name: string): string | undefined {
  const value = process.env[name];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function defaultPolicyPath(): string {
  return join(homedir(), ".config", "bitunix-mcp", "policy.json");
}

export function loadConfig(): AppConfig {
  return {
    apiKey: readEnv("BITUNIX_API_KEY"),
    apiSecret: readEnv("BITUNIX_API_SECRET"),
    baseUrl: (readEnv("BITUNIX_BASE_URL") ?? "https://fapi.bitunix.com").replace(/\/+$/, ""),
    policyPath: readEnv("BITUNIX_POLICY_PATH") ?? defaultPolicyPath(),
  };
}
