import type { AutotradeEngine } from "./autotrade/engine.js";
import { getAutotradeEngine } from "./autotrade/engine.js";
import { createAutotradeStore } from "./autotrade/kv-store.js";
import type { AutotradeStore } from "./autotrade/store.js";
import { BitunixClient, type FetchLike } from "./bitunix/client.js";
import { createMcpServer } from "./mcp/server.js";
import { createPolicyStore, type PolicyKv, type PolicyStore } from "./policy/store.js";
import { TradingEngine } from "./trading/engine.js";

export interface RuntimeEnv {
  BITUNIX_API_KEY?: string;
  BITUNIX_API_SECRET?: string;
  BITUNIX_BASE_URL?: string;
  MCP_AUTH_TOKEN?: string;
  POLICY_KV?: PolicyKv;
}

export interface Runtime {
  client: BitunixClient;
  policies: PolicyStore;
  engine: TradingEngine;
  secrets: string[];
  autotrade: AutotradeEngine;
  autotradeStore: AutotradeStore;
  createServer: () => ReturnType<typeof createMcpServer>;
}

export function createRuntime(
  env: RuntimeEnv,
  fetchImpl?: FetchLike,
  autotradeOverride?: AutotradeStore,
): Runtime {
  const secrets = [env.BITUNIX_API_KEY, env.BITUNIX_API_SECRET, env.MCP_AUTH_TOKEN].filter(
    (value): value is string => Boolean(value),
  );
  const client = new BitunixClient({
    baseUrl: (env.BITUNIX_BASE_URL ?? "https://fapi.bitunix.com").replace(/\/+$/, ""),
    apiKey: env.BITUNIX_API_KEY,
    apiSecret: env.BITUNIX_API_SECRET,
    fetchImpl,
  });
  const policies = createPolicyStore(env.POLICY_KV);
  const engine = new TradingEngine(client, policies);
  const autotradeStore = autotradeOverride ?? createAutotradeStore(env.POLICY_KV);
  const autotrade = getAutotradeEngine({ client, policies, engine, store: autotradeStore });
  return {
    client,
    policies,
    engine,
    secrets,
    autotrade,
    autotradeStore,
    createServer: () =>
      createMcpServer({
        client,
        policies,
        engine,
        secrets,
        autotrade,
      }),
  };
}
