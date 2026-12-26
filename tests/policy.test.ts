import assert from "node:assert/strict";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  evaluateHedgePairMargin,
  evaluateLeverage,
  evaluateOpenRisk,
  evaluateStopLoss,
} from "../src/policy/guards.js";
import { DEFAULT_RISK_POLICY, parseRiskPolicyPatch } from "../src/policy/schema.js";
import { FilePolicyStore } from "../src/policy/file-store.js";
import { KvPolicyStore, MemoryPolicyStore, parseStoredPolicy } from "../src/policy/store.js";
import { computeReserveFloor } from "../src/autotrade/scaling.js";
import { maxStopDistanceBps } from "../src/risk/guardrails.js";

const baseOpen = {
  policy: DEFAULT_RISK_POLICY,
  source: "interactive" as const,
  symbol: "SOLUSDT",
  intent: "OPEN" as const,
  leverage: 5,
  marginRequiredUsdt: 40,
  availableUsdt: 500,
  openMarginUsdt: 40,
  dailyPnlUsdt: -3,
  slPrice: 130,
  entryPrice: 140,
  positionSide: "LONG" as const,
};

describe("risk policy defaults and persistence", () => {
  it("uses safe defaults", () => {
    assert.equal(DEFAULT_RISK_POLICY.dryRun, true);
    assert.equal(DEFAULT_RISK_POLICY.preauthorizedTrading, false);
    assert.equal(DEFAULT_RISK_POLICY.maxLeverage, 5);
    assert.equal(DEFAULT_RISK_POLICY.preferredMarginMode, "ISOLATED");
    assert.equal(DEFAULT_RISK_POLICY.minUnallocatedReserveUsdt, 100);
    assert.equal(DEFAULT_RISK_POLICY.maxMarginPerTradeUsdt, 100);
    assert.equal(DEFAULT_RISK_POLICY.maxTotalOpenMarginUsdt, 280);
    assert.equal(DEFAULT_RISK_POLICY.maxDailyLossUsdt, 25);
    assert.equal(DEFAULT_RISK_POLICY.requireStopLoss, true);
  });

  it("persists policy JSON with mode 0600", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bitunix-policy-"));
    const path = join(dir, "nested", "policy.json");
    const store = new FilePolicyStore(path);
    await store.update({ dryRun: false, maxLeverage: 4 });
    const loaded = await store.load();
    assert.equal(loaded.dryRun, false);
    assert.equal(loaded.maxLeverage, 4);
    const info = await stat(path);
    assert.equal(info.mode & 0o777, 0o600);
  });

  it("falls back to in-memory defaults and persists through a KV-like binding", async () => {
    const memory = new MemoryPolicyStore();
    assert.equal((await memory.load()).dryRun, true);

    const kvData = new Map<string, string>();
    const kv = {
      async get(key: string) {
        return kvData.get(key) ?? null;
      },
      async put(key: string, value: string) {
        kvData.set(key, value);
      },
    };
    const store = new KvPolicyStore(kv);
    await store.update({ dryRun: false, maxLeverage: 3 });
    const loaded = await store.load();
    assert.equal(loaded.dryRun, false);
    assert.equal(loaded.maxLeverage, 3);
  });

  it("persists minUnallocatedReserveUsdt 0 and uses the automatic hard minimum floor", async () => {
    const store = new MemoryPolicyStore();
    await store.update({ minUnallocatedReserveUsdt: 0, dryRun: false, preauthorizedTrading: true });
    const loaded = await store.load();
    assert.equal(loaded.minUnallocatedReserveUsdt, 0);

    const kvData = new Map<string, string>();
    const kv = {
      async get(key: string) {
        return kvData.get(key) ?? null;
      },
      async put(key: string, value: string) {
        kvData.set(key, value);
      },
    };
    const kvStore = new KvPolicyStore(kv);
    await kvStore.save(loaded);
    const roundTrip = await kvStore.load();
    assert.equal(roundTrip.minUnallocatedReserveUsdt, 0);
    assert.equal(parseStoredPolicy({ ...roundTrip, minUnallocatedReserveUsdt: 0 }).minUnallocatedReserveUsdt, 0);

    const floor = computeReserveFloor({
      userReserveFloorUsdt: roundTrip.minUnallocatedReserveUsdt,
      equityUsdt: 30,
      availableUsdt: 30,
      openMarginUsdt: 0,
      leverage: 3,
      slBps: maxStopDistanceBps(3),
      slippageBps: 3,
      positions: [],
    });
    assert.equal(floor.userReserveFloorUsdt, 0);
    assert.ok(floor.hardMinReserveFloorUsdt > 0);
    assert.equal(floor.effectiveReserveFloorUsdt, floor.hardMinReserveFloorUsdt);
    assert.notEqual(floor.effectiveReserveFloorUsdt, 100);
  });

  it("merges partial risk policy updates without resetting omitted persisted fields", async () => {
    assert.deepEqual(parseRiskPolicyPatch({}), {});
    const store = new MemoryPolicyStore();
    await store.update({
      dryRun: false,
      preauthorizedTrading: true,
      minUnallocatedReserveUsdt: 0,
      maxLeverage: 4,
    });
    const updated = await store.update({ maxDailyLossUsdt: 12 });
    assert.equal(updated.dryRun, false);
    assert.equal(updated.preauthorizedTrading, true);
    assert.equal(updated.minUnallocatedReserveUsdt, 0);
    assert.equal(updated.maxLeverage, 4);
    assert.equal(updated.maxDailyLossUsdt, 12);
  });
});

describe("risk guardrails", () => {
  it("rejects leverage above policy max and hard ceiling", () => {
    assert.equal(evaluateLeverage(DEFAULT_RISK_POLICY, 5).ok, true);
    assert.equal(evaluateLeverage(DEFAULT_RISK_POLICY, 6).ok, false);
    assert.equal(evaluateLeverage({ ...DEFAULT_RISK_POLICY, maxLeverage: 10 }, 11).ok, false);
  });

  it("enforces the unallocated reserve floor", () => {
    const ok = evaluateOpenRisk({ ...baseOpen, availableUsdt: 150, marginRequiredUsdt: 40 });
    const blocked = evaluateOpenRisk({ ...baseOpen, availableUsdt: 130, marginRequiredUsdt: 40 });
    assert.equal(ok.ok, true);
    assert.equal(blocked.ok, false);
    assert.match(blocked.reasons.join(" "), /reserve floor/);
  });

  it("requires a stop-loss on the correct side of entry", () => {
    const missing = evaluateStopLoss({
      policy: DEFAULT_RISK_POLICY,
      intent: "OPEN",
      entryPrice: 140,
      positionSide: "LONG",
    });
    const wrongSide = evaluateStopLoss({
      policy: DEFAULT_RISK_POLICY,
      intent: "OPEN",
      slPrice: 150,
      entryPrice: 140,
      positionSide: "LONG",
    });
    const valid = evaluateStopLoss({
      policy: DEFAULT_RISK_POLICY,
      intent: "OPEN",
      slPrice: 130,
      entryPrice: 140,
      positionSide: "LONG",
    });
    assert.equal(missing.ok, false);
    assert.equal(wrongSide.ok, false);
    assert.equal(valid.ok, true);
  });

  it("trips the daily loss circuit breaker for opens but not conceptually for closes", () => {
    const tripped = evaluateOpenRisk({ ...baseOpen, dailyPnlUsdt: -25 });
    const close = evaluateOpenRisk({ ...baseOpen, intent: "CLOSE", dailyPnlUsdt: -80, slPrice: undefined });
    assert.equal(tripped.ok, false);
    assert.match(tripped.reasons.join(" "), /circuit breaker/);
    assert.equal(close.ok, true);
  });

  it("requires preauthorization for automated opens", () => {
    const blocked = evaluateOpenRisk({ ...baseOpen, source: "automated" });
    const allowed = evaluateOpenRisk({
      ...baseOpen,
      source: "automated",
      policy: { ...DEFAULT_RISK_POLICY, preauthorizedTrading: true },
    });
    assert.equal(blocked.ok, false);
    assert.equal(allowed.ok, true);
  });

  it("validates combined hedge-pair margin against reserve and total caps", () => {
    const ok = evaluateHedgePairMargin({
      policy: DEFAULT_RISK_POLICY,
      longMarginUsdt: 40,
      shortMarginUsdt: 40,
      availableUsdt: 200,
      openMarginUsdt: 40,
    });
    const reserve = evaluateHedgePairMargin({
      policy: DEFAULT_RISK_POLICY,
      longMarginUsdt: 40,
      shortMarginUsdt: 40,
      availableUsdt: 170,
      openMarginUsdt: 40,
    });
    const total = evaluateHedgePairMargin({
      policy: DEFAULT_RISK_POLICY,
      longMarginUsdt: 90,
      shortMarginUsdt: 90,
      availableUsdt: 1000,
      openMarginUsdt: 120,
    });
    assert.equal(ok.ok, true);
    assert.equal(reserve.ok, false);
    assert.equal(total.ok, false);
  });
});
