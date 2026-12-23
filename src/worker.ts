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

/**
 * Cron-driven autotrade driver. Cloudflare Workers cannot keep an in-process
 * timer loop alive between requests, so a scheduled trigger runs one tick
 * whenever the persisted engine state is RUNNING. A STOPPED engine is a no-op.
 */
export async function handleScheduledTick(env: RuntimeEnv): Promise<{ ran: boolean; reason?: string }> {
  const runtime = createRuntime(env);
  const status = (await runtime.autotrade.status()) as { engineStatus?: string };
  if (status.engineStatus !== "RUNNING") {
    return { ran: false, reason: "autotrade engine is STOPPED" };
  }
  await runtime.autotrade.tick();
  return { ran: true };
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
