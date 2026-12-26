import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { authorizeBearer, timingSafeEqualString } from "../src/auth.js";
import { handleWorkerRequest } from "../src/worker.js";

const env = {
  BITUNIX_API_KEY: "test-key",
  BITUNIX_API_SECRET: "test-secret",
  MCP_AUTH_TOKEN: "unit-test-token",
  BITUNIX_BASE_URL: "https://fapi.bitunix.com",
};

describe("worker auth and routing", () => {
  it("compares bearer tokens in constant time", async () => {
    assert.equal(await timingSafeEqualString("abc", "abc"), true);
    assert.equal(await timingSafeEqualString("abc", "abd"), false);
    assert.equal(await timingSafeEqualString("short", "much-longer-token"), false);
  });

  it("serves an unauthenticated health check", async () => {
    const response = await handleWorkerRequest(new Request("https://example.test/health"), env);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { ok: boolean; transport: string };
    assert.equal(body.ok, true);
    assert.equal(body.transport, "streamable-http");
  });

  it("rejects /mcp without a valid bearer token", async () => {
    const missing = await handleWorkerRequest(new Request("https://example.test/mcp", { method: "POST" }), env);
    assert.equal(missing.status, 401);

    const wrong = await handleWorkerRequest(
      new Request("https://example.test/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer wrong-token" },
      }),
      env,
    );
    assert.equal(wrong.status, 401);
  });

  it("returns 503 when MCP_AUTH_TOKEN is unset", async () => {
    const response = await handleWorkerRequest(
      new Request("https://example.test/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer anything" },
      }),
      { ...env, MCP_AUTH_TOKEN: undefined },
    );
    assert.equal(response.status, 503);
  });

  it("accepts a matching bearer token helper", async () => {
    const request = new Request("https://example.test/mcp", {
      headers: { Authorization: "Bearer unit-test-token" },
    });
    assert.equal(await authorizeBearer(request, env.MCP_AUTH_TOKEN), true);
  });

  it("handles an authenticated MCP initialize request", async () => {
    const response = await handleWorkerRequest(
      new Request("https://example.test/mcp", {
        method: "POST",
        headers: {
          Authorization: "Bearer unit-test-token",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "worker-test", version: "1.0.0" },
          },
        }),
      }),
      env,
    );
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /bitunix-futures-mcp/);
    assert.doesNotMatch(text, /test-secret/);
  });
});

describe("worker MCP auth failure rate limit", () => {
  it("returns 429 after 20 failed bearer checks from the same client within a minute", async () => {
    const { resetMcpAuthRateLimitForTests } = await import("../src/worker.js");
    resetMcpAuthRateLimitForTests();
    const bad = () =>
      handleWorkerRequest(
        new Request("https://example.test/mcp", {
          method: "POST",
          headers: { Authorization: "Bearer wrong-token", "cf-connecting-ip": "203.0.113.9" },
        }),
        env,
      );
    for (let i = 0; i < 20; i += 1) {
      assert.equal((await bad()).status, 401);
    }
    assert.equal((await bad()).status, 429);
    const other = await handleWorkerRequest(
      new Request("https://example.test/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer wrong-token", "cf-connecting-ip": "203.0.113.10" },
      }),
      env,
    );
    assert.equal(other.status, 401);
    const health = await handleWorkerRequest(new Request("https://example.test/health"), env);
    assert.equal(health.status, 200);
    resetMcpAuthRateLimitForTests();
  });
});
