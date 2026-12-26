import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { authorizeBearer } from "./auth.js";
import { logError } from "./logger.js";
import { createRuntime, type RuntimeEnv } from "./runtime.js";


function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

async function handleMcp(request: Request, env: RuntimeEnv): Promise<Response> {
  const runtime = createRuntime(env);
  const server = runtime.createServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}

export async function handleWorkerRequest(request: Request, env: RuntimeEnv): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === "/health") {
    return json({
      ok: true,
      name: "bitunix-futures-mcp",
      transport: "streamable-http",
    });
  }

  if (url.pathname !== "/mcp") {
    return json({ error: "Not found" }, 404);
  }

  if (!env.MCP_AUTH_TOKEN) {
    return json({ error: "MCP_AUTH_TOKEN is not configured" }, 503);
  }

  const authorized = await authorizeBearer(request, env.MCP_AUTH_TOKEN);
  if (!authorized) {
    return json({ error: "Unauthorized" }, 401);
  }

  try {
    return await handleMcp(request, env);
  } catch (error) {
    logError("MCP request failed", error, [env.BITUNIX_API_SECRET ?? "", env.MCP_AUTH_TOKEN]);
    return json({ error: "Internal server error" }, 500);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Cron-driven autotrade driver. Cloudflare Workers cannot keep an in-process
 * timer loop alive between requests, so a scheduled trigger runs one tick
 * whenever the persisted engine state is RUNNING. A STOPPED engine is a no-op.
 *
 * The extra scalp monitor is also driven here. Cron Triggers fire at most once
 * per minute, so when the configured monitor interval is under a minute the
 * handler runs the monitor, waits one interval, and runs it again, giving the
 * requested ~30 second cadence. Each pass re-reads persisted state and stops
 * early if the engine was stopped in the meantime.
 */
export async function handleScheduledTick(
  env: RuntimeEnv,
  options: { sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ ran: boolean; reason?: string; extraScalpPasses?: number }> {
  const runtime = createRuntime(env);
  const status = (await runtime.autotrade.status()) as {
    engineStatus?: string;
    config?: { extraScalpEnabled?: boolean; extraScalpMonitorIntervalSec?: number };
  };
  if (status.engineStatus !== "RUNNING") {
    return { ran: false, reason: "autotrade engine is STOPPED" };
  }
  await runtime.autotrade.tick();
  let extraScalpPasses = 0;
  const monitorOnce = async (): Promise<boolean> => {
    const config = await runtime.autotradeStore.loadConfig();
    if (config.engineStatus !== "RUNNING" || !config.extraScalpEnabled) return false;
    await runtime.autotrade.monitorExtraScalps();
    extraScalpPasses += 1;
    return true;
  };
  if (await monitorOnce()) {
    const intervalSec = status.config?.extraScalpMonitorIntervalSec ?? 30;
    if (intervalSec < 60) {
      const nodeTest =
        typeof process !== "undefined" && Boolean(process.env?.NODE_TEST_CONTEXT);
      await (options.sleep ?? (nodeTest ? async () => undefined : sleep))(intervalSec * 1000);
      await monitorOnce();
    }
  }
  return { ran: true, extraScalpPasses };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleWorkerRequest(request, env);
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      handleScheduledTick(env).catch((error: unknown) => {
        logError("Scheduled autotrade tick failed", error, [env.BITUNIX_API_SECRET ?? "", env.MCP_AUTH_TOKEN]);
      }),
    );
  },
} satisfies ExportedHandler<Env>;
