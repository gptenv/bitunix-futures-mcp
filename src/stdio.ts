#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AutotradeEngine } from "./autotrade/engine.js";
import { MemoryAutotradeStore } from "./autotrade/store.js";
import { BitunixClient } from "./bitunix/client.js";
import { loadConfig } from "./config.js";
import { logError, logInfo } from "./logger.js";
import { createMcpServer } from "./mcp/server.js";
import { FilePolicyStore } from "./policy/file-store.js";
import { TradingEngine } from "./trading/engine.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const secrets = [config.apiKey, config.apiSecret].filter((value): value is string => Boolean(value));
  const client = new BitunixClient({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    apiSecret: config.apiSecret,
  });
  const policies = new FilePolicyStore(config.policyPath);
  const engine = new TradingEngine(client, policies);
  const autotrade = new AutotradeEngine({
    client,
    policies,
    engine,
    store: new MemoryAutotradeStore(),
  });
  const server = createMcpServer({ client, policies, engine, secrets, autotrade });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logInfo("Bitunix futures MCP server running on stdio", secrets);
}

main().catch((error) => {
  logError("Fatal MCP server error", error);
  process.exitCode = 1;
});
