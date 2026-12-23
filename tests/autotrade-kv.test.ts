import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AutotradeEngine, ensureProcessSafeBoot, resetAutotradeEngineForTests } from "../src/autotrade/engine.js";
import {
  AUTOTRADE_KV_CONFIG_KEY,
  KvAutotradeStore,
  createAutotradeStore,
} from "../src/autotrade/kv-store.js";
import { MemoryAutotradeStore, type AutotradeStore } from "../src/autotrade/store.js";
import { createTestEngine, SAMPLE_PAIR } from "./helpers.js";

async function makeEngine(store: AutotradeStore) {
  resetAutotradeEngineForTests();
  const runtime = await createTestEngine({
    policy: { dryRun: true, preauthorizedTrading: true },
    handler: (req) => {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/account") && !url.pathname.includes("change_")) {
        return [
          {
            marginCoin: "USDT",
            available: "500",
            frozen: "0",
            margin: "0",
            transfer: "500",
            positionMode: "HEDGE",
            crossUnrealizedPNL: "0",
            isolationUnrealizedPNL: "0",
            bonus: "0",
          },
        ];
      }
      if (url.pathname.endsWith("/trading_pairs")) return [SAMPLE_PAIR];
      if (url.pathname.endsWith("/tickers")) {
        return [
          {
            symbol: "SOLUSDT",
            markPrice: "140.00",
            lastPrice: "140.00",
            open: "138.00",
            last: "140.00",
            quoteVol: "25000000",
            baseVol: "180000",
            high: "145",
            low: "135",
          },
        ];
      }
      if (url.pathname.endsWith("/depth")) {
        return { asks: [["140.02", "8"]], bids: [["139.98", "30"]] };
      }
      if (url.pathname.endsWith("/get_pending_positions")) return [];
      if (url.pathname.endsWith("/funding_rate/batch")) return [];
      if (url.pathname.endsWith("/kline")) return [];
      return undefined;
    },
  });
  const autotrade = new AutotradeEngine({
    client: runtime.client,
    policies: runtime.store,
    engine: runtime.engine,
    store,
  });
  return { ...runtime, autotrade };
}
import worker, { handleScheduledTick } from "../src/worker.js";

function fakeKv(seed: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(seed));
  return {
    data,
    get: async (key: string) => data.get(key) ?? null,
    put: async (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

describe("KV-backed autotrade store", () => {
  it("persists config, triggers, events, and runtime counters in POLICY_KV", async () => {
    const kv = fakeKv();
    const store = new KvAutotradeStore(kv);
    assert.equal(store.location, "kv:POLICY_KV:autotrade");
    const initial = await store.loadConfig();
    assert.equal(initial.engineStatus, "STOPPED");
    assert.equal(initial.dryRun, true);

    const updated = await store.updateConfig({ minNetProfitBps: 11, symbols: ["SOLUSDT"] });
    assert.equal(updated.minNetProfitBps, 11);
    const reloaded = await new KvAutotradeStore(kv).loadConfig();
    assert.deepEqual(reloaded.symbols, ["SOLUSDT"]);

    const trigger = {
      id: "manual:PRICE_ABOVE:1",
      type: "PRICE_ABOVE" as const,
      status: "ACTIVE" as const,
      threshold: 150,
      note: "test",
      createdAt: 1,
    };
    await store.saveTrigger(trigger);
    await store.saveTrigger({ ...trigger, status: "CANCELLED" });
    assert.equal((await store.listTriggers())[0]?.status, "CANCELLED");
    await store.replaceTriggers([trigger]);
    assert.equal((await store.listTriggers()).length, 1);

    for (let i = 0; i < 3; i += 1) {
      await store.appendEvent({ id: `e${i}`, at: i, kind: "test", message: `event ${i}` });
    }
    const events = await store.listEvents(2);
    assert.deepEqual(events.map((e) => e.id), ["e2", "e1"]);

    assert.equal(await store.loadRuntimeState(), undefined);
    await store.saveRuntimeState({ orderTimes: [5], cooldowns: { SOLUSDT: 5 } });
    assert.deepEqual(await store.loadRuntimeState(), { orderTimes: [5], cooldowns: { SOLUSDT: 5 } });

    assert.equal(await store.claimSafeBoot(), true);
    assert.equal(await new KvAutotradeStore(kv).claimSafeBoot(), false);
  });

  it("falls back to defaults on corrupt KV JSON and uses memory when KV is unbound", async () => {
    const kv = fakeKv({ [AUTOTRADE_KV_CONFIG_KEY]: "{not json" });
    const store = new KvAutotradeStore(kv);
    assert.equal((await store.loadConfig()).engineStatus, "STOPPED");
    assert.ok(createAutotradeStore(undefined) instanceof MemoryAutotradeStore);
    assert.ok(createAutotradeStore(fakeKv()) instanceof KvAutotradeStore);
  });

  it("claims the persisted safe boot only once so later isolates keep a running engine", async () => {
    const kv = fakeKv();
    const store = new KvAutotradeStore(kv);
    await store.saveConfig({ ...(await store.loadConfig()), engineStatus: "RUNNING" });
    resetAutotradeEngineForTests();
    const first = await ensureProcessSafeBoot(store);
    assert.equal(first.engineStatus, "STOPPED");
    assert.equal(first.dryRun, true);

    await store.saveConfig({ ...(await store.loadConfig()), engineStatus: "RUNNING" });
    resetAutotradeEngineForTests();
    const later = await ensureProcessSafeBoot(new KvAutotradeStore(kv));
    assert.equal(later.engineStatus, "RUNNING");
    resetAutotradeEngineForTests();
  });

  it("restores persisted order counters and tolerates malformed runtime state", async () => {
    const kv = fakeKv();
    const store = new KvAutotradeStore(kv);
    await store.saveRuntimeState({ orderTimes: "bad", cooldowns: { SOLUSDT: "x", ETHUSDT: 1 } });
    const { autotrade } = await makeEngine(store);
    const tick = await autotrade.tick();
    assert.equal(tick.dryRun, true);
    const state = (await store.loadRuntimeState()) as { orderTimes: number[]; cooldowns: Record<string, number> };
    assert.ok(Array.isArray(state.orderTimes));
    assert.equal(state.cooldowns.ETHUSDT, 1);
  });
});

describe("scheduled autotrade cron handler", () => {
  it("does nothing while the engine is STOPPED and ticks when RUNNING", async () => {
    resetAutotradeEngineForTests();
    const kv = fakeKv();
    const env = {
      BITUNIX_API_KEY: "test-key",
      BITUNIX_API_SECRET: "test-secret",
      MCP_AUTH_TOKEN: "unit-test-token",
      BITUNIX_BASE_URL: "https://fapi.bitunix.com",
      POLICY_KV: kv,
    };
    const stopped = await handleScheduledTick(env);
    assert.equal(stopped.ran, false);

    const store = new KvAutotradeStore(kv);
    await store.claimSafeBoot();
    await store.saveConfig({ ...(await store.loadConfig()), engineStatus: "RUNNING", dryRun: true });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      let data: unknown = [];
      if (url.pathname.endsWith("/account") && !url.pathname.includes("change_")) {
        data = [
          {
            marginCoin: "USDT",
            available: "500",
            frozen: "0",
            margin: "0",
            transfer: "500",
            positionMode: "HEDGE",
            crossUnrealizedPNL: "0",
            isolationUnrealizedPNL: "0",
            bonus: "0",
          },
        ];
      } else if (url.pathname.endsWith("/get_history_orders") || url.pathname.endsWith("/get_pending_orders")) {
        data = { orderList: [], total: 0 };
      }
      return new Response(JSON.stringify({ code: 0, data, msg: "ok" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    const running = await handleScheduledTick(env);
      assert.equal(running.ran, true);
    const events = await store.listEvents(10);
    assert.ok(events.some((event) => event.kind === "tick"));

    let waited: Promise<unknown> | undefined;
    const ctx = {
      waitUntil: (p: Promise<unknown>) => {
        waited = p;
      },
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext;
    try {
      await worker.scheduled({} as ScheduledController, env as unknown as Env, ctx);
    assert.ok(waited);
    await waited;
    } finally {
      globalThis.fetch = originalFetch;
    }
    resetAutotradeEngineForTests();
  });
});
