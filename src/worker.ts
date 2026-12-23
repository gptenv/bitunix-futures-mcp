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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleWorkerRequest(request, env);
  },
} satisfies ExportedHandler<Env>;
