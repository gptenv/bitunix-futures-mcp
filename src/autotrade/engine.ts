import type { BitunixClient } from "../bitunix/client.js";
import type { PendingPosition } from "../bitunix/types.js";
import type { PolicyStore } from "../policy/store.js";
import { TradingEngine } from "../trading/engine.js";
import { toNumber } from "../util/numbers.js";
import { estimateInitialMargin } from "../policy/guards.js";
import { evaluateAutotradeEntry } from "../risk/guardrails.js";
import { analyzeMarkets, type AnalyzedMarket } from "./analyzer.js";
import {
  type AutotradeConfig,
  type AutotradeConfigPatch,
  type AutotradeEvent,
  type AutotradeTrigger,
} from "./config.js";
import {
  candidateFitsExtraScalp,
  computeExtraScalpPlan,
  extraScalpStopPrice,
  liveMarkForTracked,
  normalizePositionSide,
  rankExtraScalpCandidates,
  resolveTakerFeeRate,
  selectIndividualExtraScalpCloses,
  type ExtraScalpMark,
  type ExtraScalpPlan,
  type ExtraScalpPosition,
  type ExtraScalpState,
} from "./extra-scalp.js";
import {
  applyScalingToConfig,
  computeScaling,
  positionsFromPending,
  type ScalingSnapshot,
} from "./scaling.js";
import type { AutotradeStore } from "./store.js";
import { buildLeg, planStrategy, sizeLegQty, type StrategyPlan } from "./strategy.js";
import { armTriggersFromAnalysis, triggerFired } from "./triggers.js";
import {
  candidateFitsVolatileTrend,
  classifyVolatileTrendClose,
  computeVolatileTrendPlan,
  computeVolatileTrendTriggers,
  dryRunVolatileTrendHit,
  liveVolatileTrendMark,
  occupiedSymbolSet,
  rankVolatileTrendCandidates,
  VOLATILE_TREND_MONITOR_INTERVAL_SEC,
  type VolatileTrendPlan,
  type VolatileTrendPosition,
  type VolatileTrendState,
} from "./volatile-trend.js";

const ENTRY_TRIGGER_TYPES = new Set([
  "PRICE_ABOVE",
  "PRICE_BELOW",
  "IMBALANCE_SPIKE",
  "SPREAD_TIGHT",
  "VOLATILITY_BREAKOUT",
]);

export interface AutotradeDeps {
  client: BitunixClient;
  policies: PolicyStore;
  engine: TradingEngine;
  store: AutotradeStore;
  now?: () => number;
}

export interface TickTrace {
  at: number;
  dryRun: boolean;
  engineStatus: AutotradeConfig["engineStatus"];
  universe: number;
  markets: AnalyzedMarket[];
  armed: AutotradeTrigger[];
  fired: AutotradeTrigger[];
  plan: StrategyPlan;
  actions: Array<Record<string, unknown>>;
  skipped: string[];
  scaling: ScalingSnapshot;
}

function eventId(nowMs: number): string {
  return `evt_${nowMs.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export class AutotradeEngine {
  private loopTimer: ReturnType<typeof setTimeout> | undefined;
  private extraScalpTimer: ReturnType<typeof setTimeout> | undefined;
  private volatileTrendTimer: ReturnType<typeof setTimeout> | undefined;
  private ticking = false;
  private monitoringExtraScalps = false;
  private monitoringVolatileTrend = false;
  private tickLockAt = 0;
  private extraScalpLockAt = 0;
  private volatileTrendLockAt = 0;
  private generation = runtimeCache.bitunixAutotradeGeneration ?? 0;
  private orderTimes: number[] = [];
  private cooldowns = new Map<string, number>();
  private bootstrapped = false;

  constructor(private deps: AutotradeDeps) {}

  replaceDeps(deps: AutotradeDeps): void {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  async bootstrapSafeState(): Promise<AutotradeConfig> {
    let config = await this.deps.store.loadConfig();
    let firstBoot = !runtimeCache.bitunixAutotradeBooted;
    if (firstBoot && this.deps.store.claimSafeBoot) {
      // Persist the one-time boot marker in POLICY_KV so later Worker isolates
      // do not treat every cold start as a process boot and stop a running engine.
      firstBoot = await this.deps.store.claimSafeBoot();
    }
    runtimeCache.bitunixAutotradeBooted = true;

    if (firstBoot || config.manuallyStopped || config.engineStatus !== "RUNNING") {
      this.clearLoop();
      if (config.engineStatus !== "STOPPED" || config.dryRun !== true) {
        config = await this.deps.store.saveConfig({
          ...config,
          engineStatus: "STOPPED",
          dryRun: true,
        });
      }
      if (firstBoot) {
        await this.deps.policies.update({ dryRun: true });
      }
      if (!this.bootstrapped) {
        this.bootstrapped = true;
        await this.log("startup", "Process start left autotrade stopped until bitunix_autotrade_start");
      }
      return config;
    }

    // Cloudflare adaptation: status/cron calls must not start in-process timer
    // loops or immediate cycles. Workers cannot keep timers alive between
    // requests, so the scheduled cron handler drives ticks and both monitors.
    config = await this.deps.store.loadConfig();
    if (!this.bootstrapped) {
      this.bootstrapped = true;
    }
    return this.deps.store.loadConfig();
  }

  private async ensureTimers(config: AutotradeConfig): Promise<void> {
    if (this.generation !== (runtimeCache.bitunixAutotradeGeneration ?? 0)) return;
    let intervalMs = config.tickIntervalMs;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const policy = await this.deps.policies.load();
      const risk = await Promise.race([
        this.deps.engine.accountRiskSnapshot(policy),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("account snapshot timeout")), 4000);
        }),
      ]);
      const scaling = computeScaling({
        policy,
        config,
        equityUsdt: risk.equityUsdt,
        availableUsdt: Number.isFinite(risk.availableUsdt) ? risk.availableUsdt : 0,
        openMarginUsdt: risk.openMarginUsdt,
        positions: positionsFromPending(risk.positions),
      });
      intervalMs = scaling.tickIntervalMs;
    } catch {
      intervalMs = config.tickIntervalMs;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    if (this.generation !== (runtimeCache.bitunixAutotradeGeneration ?? 0)) return;
    this.armLoop(intervalMs);
    this.armExtraScalpLoop(config.extraScalpMonitorIntervalSec * 1000);
    this.armVolatileTrendLoop(VOLATILE_TREND_MONITOR_INTERVAL_SEC * 1000);
  }

  private kickImmediateCycles(): void {
    const generation = this.generation;
    setTimeout(() => {
      if (generation !== (runtimeCache.bitunixAutotradeGeneration ?? 0)) return;
      void this.tick().catch(() => undefined);
      void this.monitorExtraScalps().catch(() => undefined);
      void this.monitorVolatileTrend().catch(() => undefined);
    }, 0);
  }

  async status(): Promise<Record<string, unknown>> {
    const config = await this.bootstrapSafeState();
    const policy = await this.deps.policies.load();
    const triggers = (await this.deps.store.listTriggers()).filter((trigger) => trigger.status === "ACTIVE");
    const events = await this.deps.store.listEvents(20);
    let positions: unknown[] = [];
    let riskPositions: PendingPosition[] = [];
    let reserveHeadroom: number | undefined;
    let realized = 0;
    let unrealized = 0;
    let equityUsdt = 0;
    let openMarginUsdt = 0;
    let scaling = computeScaling({
      policy,
      config,
      equityUsdt: 0,
      availableUsdt: 0,
      openMarginUsdt: 0,
      positions: [],
    });
    if (this.deps.client.hasCredentials()) {
      try {
        const snapshot = await this.deps.engine.getPositionsSnapshot();
        positions = Array.isArray(snapshot.positions) ? snapshot.positions : [];
        const risk = await this.deps.engine.accountRiskSnapshot(policy);
        riskPositions = risk.positions;
        equityUsdt = risk.equityUsdt;
        openMarginUsdt = risk.openMarginUsdt;
        scaling = computeScaling({
          policy,
          config,
          equityUsdt: risk.equityUsdt,
          availableUsdt: risk.availableUsdt,
          openMarginUsdt: risk.openMarginUsdt,
          positions: positionsFromPending(risk.positions),
        });
        reserveHeadroom = scaling.reserveHeadroomUsdt;
        realized = risk.realizedPnlUsdt;
        unrealized = risk.unrealizedPnlUsdt;
      } catch {
        positions = [];
      }
    }
    const extraScalp = await this.extraScalpStatus(config, policy, scaling, riskPositions, equityUsdt, openMarginUsdt);
    const volatileTrend = await this.volatileTrendStatus(
      config,
      policy,
      scaling,
      riskPositions,
      equityUsdt,
      openMarginUsdt,
    );
    return {
      engineStatus: config.engineStatus,
      mode: config.dryRun ? "dry_run" : "live",
      config,
      scaling,
      extraScalp,
      volatileTrend,
      activeTriggers: triggers,
      openPositions: positions,
      reserveHeadroomUsdt: reserveHeadroom,
      sessionPnl: { realized, unrealized },
      ordersInLastMinute: this.ordersInLastMinute(),
      recentEvents: events,
    };
  }

  async publicState(): Promise<{
    engineStatus: "STOPPED" | "RUNNING";
    mode: "dry_run" | "live";
    activeTriggerCount: number;
  }> {
    const config = await this.bootstrapSafeState();
    const triggers = await this.deps.store.listTriggers();
    return {
      engineStatus: config.engineStatus,
      mode: config.dryRun ? "dry_run" : "live",
      activeTriggerCount: triggers.filter((trigger) => trigger.status === "ACTIVE").length,
    };
  }

  async configure(
    patch: AutotradeConfigPatch & { minUnallocatedReserveUsdt?: number },
  ): Promise<AutotradeConfig & { minUnallocatedReserveUsdt: number }> {
    await this.bootstrapSafeState();
    if (patch.dryRun === false) {
      throw new Error("Live autotrade can only be armed with bitunix_autotrade_start and confirmLive=true");
    }
    const { minUnallocatedReserveUsdt, ...configPatch } = patch;
    if (configPatch.symbols) {
      configPatch.symbols = [
        ...new Set(configPatch.symbols.map((symbol) => symbol.trim().toUpperCase()).filter(Boolean)),
      ];
    }
    const next = await this.deps.store.updateConfig(configPatch);
    if (patch.dailyLossTimezone) {
      await this.deps.policies.update({ dailyLossTimezone: patch.dailyLossTimezone });
    }
    if (minUnallocatedReserveUsdt !== undefined) {
      await this.deps.policies.update({ minUnallocatedReserveUsdt });
    }
    const policy = await this.deps.policies.load();
    await this.log("configure", "Autotrade config updated", { patch });
    return { ...next, minUnallocatedReserveUsdt: policy.minUnallocatedReserveUsdt };
  }

  async start(input: { mode: "dry_run" | "live"; confirmLive?: boolean }): Promise<Record<string, unknown>> {
    if (input.mode === "live" && input.confirmLive !== true) {
      throw new Error("Live autotrade requires confirmLive=true");
    }
    const dryRun = input.mode !== "live";
    const config = await this.deps.store.loadConfig();
    const running = await this.deps.store.saveConfig({
      ...config,
      engineStatus: "RUNNING",
      dryRun,
      manuallyStopped: false,
    });
    if (!dryRun) {
      await this.deps.policies.update({ dryRun: false, preauthorizedTrading: true, preferredMarginMode: "ISOLATED" });
    }
    runtimeCache.bitunixAutotradeBooted = true;
    if (this.deps.store.claimSafeBoot) await this.deps.store.claimSafeBoot();
    this.bootstrapped = true;
    await this.ensureTimers(running);
    this.kickImmediateCycles();
    await this.log("start", `Autotrade started in ${dryRun ? "dry_run" : "live"} mode`);
    return { engineStatus: running.engineStatus, mode: dryRun ? "dry_run" : "live", config: running };
  }

  async stop(input: { cancelOpenOrders?: boolean; closePositions?: boolean } = {}): Promise<Record<string, unknown>> {
    this.clearLoop();
    const config = await this.deps.store.loadConfig();
    const actions: Array<Record<string, unknown>> = [];
    if (input.cancelOpenOrders && this.deps.client.hasCredentials()) {
      const pending = await this.deps.client.getPendingOrders({ limit: 50 });
      for (const order of pending.orderList) {
        actions.push({
          ...(await this.deps.engine.cancelOrder({
            symbol: order.symbol,
            orderId: order.orderId,
            source: "interactive",
          })),
        });
      }
    }
    if (input.closePositions && this.deps.client.hasCredentials()) {
      const positions = await this.deps.client.getPendingPositions();
      for (const position of positions) {
        actions.push({
          ...(await this.deps.engine.closePosition({ positionId: position.positionId, source: "interactive" })),
        });
      }
    }
    const triggers = await this.deps.store.listTriggers();
    await this.deps.store.replaceTriggers(
      triggers.map((trigger) =>
        trigger.status === "ACTIVE" ? { ...trigger, status: "DISARMED" as const } : trigger,
      ),
    );
    const stopped = await this.deps.store.saveConfig({
      ...config,
      engineStatus: "STOPPED",
      dryRun: true,
      manuallyStopped: true,
    });
    await this.deps.policies.update({ dryRun: true });
    await this.log("stop", "Emergency kill switch stopped autotrade and disarmed triggers");
    return { engineStatus: stopped.engineStatus, mode: "dry_run", actions };
  }

  async manageTriggers(input: {
    action: "list" | "create" | "cancel" | "clear_all";
    trigger?: Partial<AutotradeTrigger> & { type: AutotradeTrigger["type"]; threshold: number };
    id?: string;
  }): Promise<Record<string, unknown>> {
    await this.bootstrapSafeState();
    if (input.action === "list") {
      return { triggers: await this.deps.store.listTriggers() };
    }
    if (input.action === "clear_all") {
      await this.deps.store.replaceTriggers([]);
      await this.log("triggers", "Cleared all autotrade triggers");
      return { triggers: [] };
    }
    if (input.action === "cancel") {
      if (!input.id) throw new Error("cancel requires trigger id");
      const triggers = await this.deps.store.listTriggers();
      const match = triggers.find((trigger) => trigger.id === input.id);
      if (!match) throw new Error(`Unknown trigger ${input.id}`);
      const cancelled = { ...match, status: "CANCELLED" as const };
      await this.deps.store.saveTrigger(cancelled);
      return { trigger: cancelled };
    }
    if (!input.trigger) throw new Error("create requires trigger");
    const created: AutotradeTrigger = {
      id: input.trigger.id ?? `manual:${input.trigger.type}:${this.now()}`,
      type: input.trigger.type,
      symbol: input.trigger.symbol,
      status: "ACTIVE",
      threshold: input.trigger.threshold,
      side: input.trigger.side,
      note: input.trigger.note ?? `Manual ${input.trigger.type} trigger`,
      createdAt: this.now(),
    };
    await this.deps.store.saveTrigger(created);
    return { trigger: created };
  }

  async tick(): Promise<TickTrace> {
    const lock = await this.acquireEngineLock("tick");
    if (!lock.acquired) {
      return {
        at: this.now(),
        dryRun: true,
        engineStatus: "STOPPED",
        universe: 0,
        markets: [],
        armed: [],
        fired: [],
        plan: { kind: "NONE", legs: [], reasons: ["Tick already in progress"] },
        actions: [],
        skipped: ["non-overlapping tick guard"],
        scaling: computeScaling({
          policy: await this.deps.policies.load(),
          config: await this.deps.store.loadConfig(),
          equityUsdt: 0,
          availableUsdt: 0,
          openMarginUsdt: 0,
          positions: [],
        }),
      };
    }
    try {
      return await this.runTick();
    } finally {
      await this.releaseEngineLock("tick");
    }
  }

  private lockMemory(name: "tick" | "extraScalp" | "volatileTrend"): { busy: boolean; heldAt: number } {
    if (name === "tick") return { busy: this.ticking, heldAt: this.tickLockAt };
    if (name === "extraScalp") return { busy: this.monitoringExtraScalps, heldAt: this.extraScalpLockAt };
    return { busy: this.monitoringVolatileTrend, heldAt: this.volatileTrendLockAt };
  }

  private setLockMemory(name: "tick" | "extraScalp" | "volatileTrend", busy: boolean, heldAt: number): void {
    if (name === "tick") {
      this.ticking = busy;
      this.tickLockAt = heldAt;
      return;
    }
    if (name === "extraScalp") {
      this.monitoringExtraScalps = busy;
      this.extraScalpLockAt = heldAt;
      return;
    }
    this.monitoringVolatileTrend = busy;
    this.volatileTrendLockAt = heldAt;
  }

  private async acquireEngineLock(name: "tick" | "extraScalp" | "volatileTrend"): Promise<{ acquired: boolean }> {
    const nowMs = this.now();
    const ttlMs = 45_000;
    const memory = this.lockMemory(name);
    if (memory.busy && memory.heldAt > 0 && nowMs - memory.heldAt < ttlMs) {
      return { acquired: false };
    }
    if (memory.busy && memory.heldAt > 0 && nowMs - memory.heldAt >= ttlMs) {
      await this.log("lock", `Reclaimed stale ${name} lock after ${nowMs - memory.heldAt}ms`);
    }
    const stored = await this.deps.store.tryAcquireLock(name, nowMs, ttlMs);
    if (!stored.acquired) return { acquired: false };
    if (stored.reclaimed) {
      await this.log("lock", `Reclaimed stale persisted ${name} lock`);
    }
    this.setLockMemory(name, true, nowMs);
    return { acquired: true };
  }

  private async releaseEngineLock(name: "tick" | "extraScalp" | "volatileTrend"): Promise<void> {
    this.setLockMemory(name, false, 0);
    await this.deps.store.releaseLock(name);
  }

  private async runTick(): Promise<TickTrace> {
    await this.restoreRuntimeState();
    try {
      return await this.runTickInner();
    } finally {
      await this.persistRuntimeState();
    }
  }

  private async restoreRuntimeState(): Promise<void> {
    const store = this.deps.store;
    if (!store.loadRuntimeState) return;
    try {
      const raw = (await store.loadRuntimeState()) as
        | { orderTimes?: unknown; cooldowns?: unknown }
        | undefined;
      if (!raw || typeof raw !== "object") return;
      if (Array.isArray(raw.orderTimes)) {
        this.orderTimes = raw.orderTimes.filter((v): v is number => typeof v === "number");
      }
      if (raw.cooldowns && typeof raw.cooldowns === "object") {
        this.cooldowns = new Map(
          Object.entries(raw.cooldowns as Record<string, unknown>).filter(
            (entry): entry is [string, number] => typeof entry[1] === "number",
          ),
        );
      }
    } catch {
      // Runtime counters are best-effort; fall back to in-memory state.
    }
  }

  private async persistRuntimeState(): Promise<void> {
    const store = this.deps.store;
    if (!store.saveRuntimeState) return;
    try {
      this.ordersInLastMinute();
      await store.saveRuntimeState({
        orderTimes: [...this.orderTimes],
        cooldowns: Object.fromEntries(this.cooldowns),
      });
    } catch {
      // Ignore persistence failures; guardrails still apply within this isolate.
    }
  }

  private async runTickInner(): Promise<TickTrace> {
    const storedConfig = await this.bootstrapSafeState();
    const policy = await this.deps.policies.load();
    const risk = await this.deps.engine.accountRiskSnapshot(policy);
    const positions = risk.positions.length > 0 ? risk.positions : this.deps.client.hasCredentials() ? await this.safePositions() : [];
    const scaling = computeScaling({
      policy,
      config: storedConfig,
      equityUsdt: risk.equityUsdt,
      availableUsdt: Number.isFinite(risk.availableUsdt) ? risk.availableUsdt : 0,
      openMarginUsdt: risk.openMarginUsdt,
      positions: positionsFromPending(positions),
    });
    const config = applyScalingToConfig(storedConfig, scaling);
    const leverage = scaling.leverage;
    const analysis = await analyzeMarkets(this.deps.client, config, scaling, policy.maxMarginPerTradeUsdt);
    const reserveHeadroom = scaling.reserveHeadroomUsdt;
    const nowMs = this.now();

    let triggers = await this.deps.store.listTriggers();
    const extraScalpState = await this.deps.store.loadExtraScalpState();
    const extraScalpIds = new Set(extraScalpState.positions.map((row) => row.positionId));
    const volatileTrendState = await this.deps.store.loadVolatileTrendState();
    const volatileTrendIds = new Set(volatileTrendState.positions.map((row) => row.positionId));
    const volatileTrendSymbols = occupiedSymbolSet(volatileTrendState.positions);
    if (config.autoArmTriggers) {
      const armed = armTriggersFromAnalysis(
        analysis.markets,
        positions,
        config,
        reserveHeadroom,
        nowMs,
        scaling.effectiveReserveFloorUsdt,
        extraScalpIds,
        volatileTrendIds,
      );
      const manual = triggers.filter((trigger) => trigger.id.startsWith("manual:") && trigger.status === "ACTIVE");
      triggers = [...manual, ...armed];
      await this.deps.store.replaceTriggers(triggers);
    }

    const fired: AutotradeTrigger[] = [];
    for (const trigger of triggers) {
      if (triggerFired(trigger, analysis.markets, positions, reserveHeadroom)) {
        const next = { ...trigger, status: "FIRED" as const, firedAt: nowMs };
        await this.deps.store.saveTrigger(next);
        fired.push(next);
      }
    }

    let plan = planStrategy(analysis.markets, config, leverage, scaling, {
      maxMarginPerTradeUsdt: policy.maxMarginPerTradeUsdt,
      openSymbols: [
        ...positions.map((position) => position.symbol),
        ...volatileTrendState.positions.map((position) => position.symbol),
      ],
    });
    if (plan.symbol && volatileTrendSymbols.has(plan.symbol.toUpperCase())) {
      plan = { kind: "NONE", legs: [], reasons: [`${plan.symbol} is reserved for the volatile-trend layer`] };
    }
    if (plan.kind === "NONE") {
      const entry = fired.find(
        (trigger) =>
          ENTRY_TRIGGER_TYPES.has(trigger.type) && (trigger.side === "LONG" || trigger.side === "SHORT") && trigger.symbol,
      );
      const market = entry?.symbol
        ? analysis.markets.find((row) => row.symbol.toUpperCase() === entry.symbol?.toUpperCase())
        : undefined;
      if (
        entry &&
        market &&
        (entry.side === "LONG" || entry.side === "SHORT") &&
        !market.rejectReason &&
        !volatileTrendSymbols.has(market.symbol.toUpperCase())
      ) {
        plan = {
          kind: entry.side,
          symbol: market.symbol,
          legs: [buildLeg({ market, side: entry.side, config, leverage })],
          reasons: [`Fired ${entry.type} trigger on ${market.symbol}`],
        };
      }
    }
    const actions: Array<Record<string, unknown>> = [];
    const skipped: string[] = [];
    const liveArmed =
      config.engineStatus === "RUNNING" &&
      !config.dryRun &&
      !policy.dryRun &&
      this.deps.client.hasCredentials();
    const dryRun = !liveArmed;

    if (fired.some((trigger) => trigger.type === "RESERVE_FLOOR_BREACH")) {
      skipped.push("Reserve floor breach: new entries blocked");
    } else if (plan.kind !== "NONE") {
      const result = await this.executePlan(plan, config, policy, positions.length, dryRun, leverage, scaling);
      actions.push(...result.actions);
      skipped.push(...result.skipped);
    }

    for (const trigger of fired) {
      if (trigger.type === "PNL_TAKE_PROFIT" && trigger.symbol) {
        const position = positions.find((row) => trigger.id.includes(row.positionId));
        if (!position) continue;
        if (extraScalpIds.has(position.positionId)) {
          skipped.push(
            `extra scalp ${position.symbol} ${position.positionId} is closed only by the 30s net-profit monitor`,
          );
          continue;
        }
        if (volatileTrendIds.has(position.positionId)) {
          skipped.push(
            `volatile-trend ${position.symbol} ${position.positionId} is closed only by exchange TP/SL`,
          );
          continue;
        }
        actions.push(await this.closeOrSimulate(position, dryRun));
      }
      if (
        trigger.type === "DRAWDOWN_HEDGE" &&
        config.hedgeModeEnabled &&
        trigger.symbol &&
        (trigger.side === "LONG" || trigger.side === "SHORT")
      ) {
        if (trigger.symbol && volatileTrendSymbols.has(trigger.symbol.toUpperCase())) {
          skipped.push(`DRAWDOWN_HEDGE skipped; ${trigger.symbol} is reserved for the volatile-trend layer`);
          continue;
        }
        const alreadyHedged = positions.some(
          (row) => row.symbol === trigger.symbol && row.side === trigger.side,
        );
        if (alreadyHedged) {
          skipped.push(`DRAWDOWN_HEDGE skipped; ${trigger.symbol} ${trigger.side} counter-leg already open`);
          continue;
        }
        const market = analysis.markets.find((row) => row.symbol === trigger.symbol);
        if (market && !market.rejectReason) {
          const hedgePlan: StrategyPlan = {
            kind: trigger.side,
            symbol: market.symbol,
            legs: [buildLeg({ market, side: trigger.side, config, leverage })],
            reasons: [`DRAWDOWN_HEDGE counter-leg ${trigger.side} on ${market.symbol}`],
          };
          const result = await this.executePlan(
            hedgePlan,
            config,
            policy,
            positions.length + actions.length,
            dryRun,
            leverage,
            scaling,
          );
          actions.push(...result.actions);
          skipped.push(...result.skipped);
        }
      }
    }

    const trace: TickTrace = {
      at: nowMs,
      dryRun,
      engineStatus: config.engineStatus,
      universe: analysis.universe,
      markets: analysis.markets,
      armed: triggers,
      fired,
      plan,
      actions,
      skipped,
      scaling,
    };
    await this.log("tick", `Tick planned ${plan.kind}`, { fired: fired.length, dryRun });
    return trace;
  }

  private async executePlan(
    plan: StrategyPlan,
    config: AutotradeConfig,
    policy: Awaited<ReturnType<PolicyStore["load"]>>,
    openLegs: number,
    dryRun: boolean,
    leverage: number,
    scaling: ScalingSnapshot,
  ): Promise<{ actions: Array<Record<string, unknown>>; skipped: string[] }> {
    const actions: Array<Record<string, unknown>> = [];
    const skipped: string[] = [];
    const risk = await this.deps.engine.accountRiskSnapshot(policy);
    let availableUsdt = risk.availableUsdt;

    for (const leg of plan.legs) {
      const guard = evaluateAutotradeEntry({
        policy: { ...policy, preferredMarginMode: "ISOLATED" },
        config,
        leverage,
        marginRequiredUsdt: leg.marginUsdt,
        availableUsdt,
        openLegs: openLegs + actions.length,
        dailyPnlUsdt: risk.dailyPnlUsdt,
        entryPrice: leg.entryPrice,
        slPrice: toNumber(leg.slPrice),
        side: leg.side,
        ordersInLastMinute: this.ordersInLastMinute(),
        symbolCoolingDown: this.isCoolingDown(leg.symbol, config.symbolCooldownSec),
        equityUsdt: risk.equityUsdt,
        openMarginUsdt: risk.openMarginUsdt,
        positions: positionsFromPending(risk.positions),
        effectiveReserveFloorUsdt: scaling.effectiveReserveFloorUsdt,
      });
      if (!guard.ok) {
        skipped.push(...guard.reasons);
        continue;
      }

      const order = {
        symbol: leg.symbol,
        qty: leg.qty,
        side: leg.side === "LONG" ? ("BUY" as const) : ("SELL" as const),
        tradeSide: "OPEN" as const,
        orderType: leg.orderType,
        price: leg.price,
        tpPrice: leg.tpPrice,
        slPrice: leg.slPrice,
        leverage,
        effect: leg.effect,
        source: "automated" as const,
      };

      if (dryRun) {
        actions.push({ dryRun: true, executed: false, payload: order, reasons: plan.reasons });
        this.noteOrder(leg.symbol);
        availableUsdt -= leg.marginUsdt;
        continue;
      }

      await this.deps.engine.setLeverageAndMarginMode({
        symbol: leg.symbol,
        leverage,
        marginMode: "ISOLATED",
        positionMode: "HEDGE",
        source: "automated",
      });
      actions.push({ ...(await this.deps.engine.placeOrder(order)) });
      this.noteOrder(leg.symbol);
      availableUsdt -= leg.marginUsdt;
    }
    return { actions, skipped };
  }

  private async closeOrSimulate(position: PendingPosition, dryRun: boolean): Promise<Record<string, unknown>> {
    if (dryRun) {
      return { dryRun: true, executed: false, action: "close", positionId: position.positionId };
    }
    return this.deps.engine.closePosition({ positionId: position.positionId, source: "automated" }) as unknown as Record<
      string,
      unknown
    >;
  }

  private async safePositions(): Promise<PendingPosition[]> {
    try {
      return await this.deps.client.getPendingPositions();
    } catch {
      return [];
    }
  }

  private ordersInLastMinute(): number {
    const cutoff = this.now() - 60_000;
    this.orderTimes = this.orderTimes.filter((stamp) => stamp >= cutoff);
    return this.orderTimes.length;
  }

  private noteOrder(symbol: string): void {
    this.orderTimes.push(this.now());
    this.cooldowns.set(symbol.toUpperCase(), this.now());
  }

  private isCoolingDown(symbol: string, cooldownSec: number): boolean {
    const last = this.cooldowns.get(symbol.toUpperCase());
    if (last === undefined) return false;
    return this.now() - last < cooldownSec * 1000;
  }

  private armLoop(intervalMs: number): void {
    this.clearLoop();
    const schedule = (nextIntervalMs: number) => {
      this.loopTimer = setTimeout(() => {
        void this.tick()
          .catch(() => undefined)
          .finally(() => {
            void this.deps.store.loadConfig().then(async (config) => {
              if (config.engineStatus !== "RUNNING") return;
              const policy = await this.deps.policies.load();
              const risk = await this.deps.engine.accountRiskSnapshot(policy);
              const scaling = computeScaling({
                policy,
                config,
                equityUsdt: risk.equityUsdt,
                availableUsdt: Number.isFinite(risk.availableUsdt) ? risk.availableUsdt : 0,
                openMarginUsdt: risk.openMarginUsdt,
                positions: positionsFromPending(risk.positions),
              });
              schedule(scaling.tickIntervalMs);
            });
          });
      }, nextIntervalMs);
    };
    schedule(intervalMs);
  }

  stopLoop(): void {
    this.clearLoop();
  }

  private clearLoop(): void {
    if (this.loopTimer) clearTimeout(this.loopTimer);
    this.loopTimer = undefined;
    if (this.extraScalpTimer) clearTimeout(this.extraScalpTimer);
    this.extraScalpTimer = undefined;
    if (this.volatileTrendTimer) clearTimeout(this.volatileTrendTimer);
    this.volatileTrendTimer = undefined;
  }

  private armVolatileTrendLoop(intervalMs: number): void {
    if (this.volatileTrendTimer) clearTimeout(this.volatileTrendTimer);
    const schedule = (nextIntervalMs: number) => {
      this.volatileTrendTimer = setTimeout(() => {
        void this.monitorVolatileTrend()
          .catch(() => undefined)
          .finally(() => {
            void this.deps.store.loadConfig().then((config) => {
              if (config.engineStatus !== "RUNNING" || !config.volatileTrendEnabled) return;
              schedule(VOLATILE_TREND_MONITOR_INTERVAL_SEC * 1000);
            });
          });
      }, nextIntervalMs);
    };
    schedule(intervalMs);
  }

  private armExtraScalpLoop(intervalMs: number): void {
    if (this.extraScalpTimer) clearTimeout(this.extraScalpTimer);
    const schedule = (nextIntervalMs: number) => {
      this.extraScalpTimer = setTimeout(() => {
        void this.monitorExtraScalps()
          .catch(() => undefined)
          .finally(() => {
            void this.deps.store.loadConfig().then((config) => {
              if (config.engineStatus !== "RUNNING" || !config.extraScalpEnabled) return;
              schedule(config.extraScalpMonitorIntervalSec * 1000);
            });
          });
      }, nextIntervalMs);
    };
    schedule(intervalMs);
  }

  async monitorExtraScalps(): Promise<Record<string, unknown>> {
    const lock = await this.acquireEngineLock("extraScalp");
    if (!lock.acquired) {
      return { skipped: ["non-overlapping extra scalp monitor"] };
    }
    await this.restoreRuntimeState();
    try {
      return await this.runExtraScalpMonitor();
    } finally {
      await this.persistRuntimeState();
      await this.releaseEngineLock("extraScalp");
    }
  }

  private async extraScalpStatus(
    config: AutotradeConfig,
    policy: Awaited<ReturnType<PolicyStore["load"]>>,
    scaling: ScalingSnapshot,
    livePositions: PendingPosition[],
    equityUsdt: number,
    openMarginUsdt: number,
  ): Promise<Record<string, unknown>> {
    const state = await this.deps.store.loadExtraScalpState();
    const plan = computeExtraScalpPlan({ config, policy, scaling, equityUsdt, openMarginUsdt });
    const marks = await this.markTrackedExtraPositions(state.positions, livePositions);
    return {
      config: {
        extraScalpEnabled: config.extraScalpEnabled,
        extraScalpMonitorIntervalSec: config.extraScalpMonitorIntervalSec,
        extraScalpMinNetProfitUsdt: config.extraScalpMinNetProfitUsdt,
        extraScalpMaxPositions: config.extraScalpMaxPositions,
        extraScalpMarginPerOrderUsdt: config.extraScalpMarginPerOrderUsdt,
        extraScalpMaxLeverage: config.extraScalpMaxLeverage,
      },
      safeTargetPositions: plan.safeTargetPositions,
      marginPerOrderUsdt: plan.marginPerOrderUsdt,
      leverage: plan.leverage,
      positions: marks,
      lastMonitorAt: state.lastMonitorAt,
      lastSkipReason: state.lastSkipReason,
      lastCycleSummary: state.lastCycleSummary,
      closesCount: state.closesCount,
      realizedNetProfitUsdt: state.realizedNetProfitUsdt,
    };
  }

  private async markTrackedExtraPositions(
    tracked: ExtraScalpPosition[],
    livePositions: PendingPosition[],
  ): Promise<Array<ExtraScalpMark & { positionId: string; clientId: string; marginUsdt: number; openedAt: number }>> {
    const symbols = [...new Set(tracked.map((row) => row.symbol))];
    const tickers = symbols.length > 0 ? await this.deps.client.getTickers(symbols).catch(() => []) : [];
    const markBySymbol = new Map(tickers.map((ticker) => [ticker.symbol.toUpperCase(), toNumber(ticker.markPrice)]));
    return tracked.map((row) => {
      const live = livePositions.find((position) => position.positionId === row.positionId);
      const mark = liveMarkForTracked(row, row.simulated ? undefined : live, markBySymbol.get(row.symbol.toUpperCase()) ?? row.entryPrice);
      return {
        ...mark,
        positionId: row.positionId,
        clientId: row.clientId,
        marginUsdt: row.marginUsdt,
        openedAt: row.openedAt,
      };
    });
  }

  private async runExtraScalpMonitor(): Promise<Record<string, unknown>> {
    const config = await this.bootstrapSafeState();
    const policy = await this.deps.policies.load();
    const state = await this.deps.store.loadExtraScalpState();
    const nowMs = this.now();
    if (!config.extraScalpEnabled) {
      state.lastMonitorAt = nowMs;
      state.lastSkipReason = "extra scalp monitor disabled";
      state.lastCycleSummary = "skipped: extra scalp monitor disabled";
      await this.deps.store.saveExtraScalpState(state);
      await this.log("extra_scalp_skip", state.lastCycleSummary);
      return { enabled: false, closed: [], opened: [], lastMonitorAt: nowMs, lastSkipReason: state.lastSkipReason };
    }

    const risk = await this.deps.engine.accountRiskSnapshot(policy);
    const livePositions = risk.positions.length > 0 ? risk.positions : this.deps.client.hasCredentials() ? await this.safePositions() : [];
    const scaling = computeScaling({
      policy,
      config,
      equityUsdt: risk.equityUsdt,
      availableUsdt: Number.isFinite(risk.availableUsdt) ? risk.availableUsdt : 0,
      openMarginUsdt: risk.openMarginUsdt,
      positions: positionsFromPending(livePositions),
    });
    const plan = computeExtraScalpPlan({
      config,
      policy,
      scaling,
      equityUsdt: risk.equityUsdt,
      openMarginUsdt: risk.openMarginUsdt,
    });
    const liveArmed =
      config.engineStatus === "RUNNING" && !config.dryRun && !policy.dryRun && this.deps.client.hasCredentials();
    const dryRun = !liveArmed;

    if (!dryRun) {
      state.positions = state.positions.filter((tracked) =>
        livePositions.some((position) => position.positionId === tracked.positionId),
      );
    }

    const marks = await this.markTrackedExtraPositions(state.positions, livePositions);
    const due = selectIndividualExtraScalpCloses(marks, config.extraScalpMinNetProfitUsdt);
    const closed: Array<Record<string, unknown>> = [];
    const opened: Array<Record<string, unknown>> = [];
    const skipped: string[] = [];

    for (const mark of due) {
      const tracked = state.positions.find((row) => row.positionId === mark.positionId);
      if (!tracked) continue;
      const closeResult = await this.closeTrackedExtraPosition(tracked, dryRun);
      if (closeResult.closed) {
        state.positions = state.positions.filter((row) => row.positionId !== tracked.positionId);
        state.closesCount += 1;
        state.realizedNetProfitUsdt += mark.estimatedNetProfitUsdt;
        closed.push({
          positionId: tracked.positionId,
          symbol: tracked.symbol,
          side: tracked.side,
          estimatedNetProfitUsdt: mark.estimatedNetProfitUsdt,
          dryRun,
        });
        await this.log("extra_scalp_close", `Closed extra scalp ${tracked.symbol} ${tracked.side}`, {
          positionId: tracked.positionId,
          estimatedNetProfitUsdt: mark.estimatedNetProfitUsdt,
        });
        const replacement = await this.openOneExtraScalp({
          config,
          policy,
          scaling,
          plan,
          state,
          livePositions,
          dryRun,
          reason: `replacement for ${tracked.positionId}`,
        });
        if (replacement.opened) opened.push(replacement.opened);
        skipped.push(...replacement.skipped);
      } else if (closeResult.reason) {
        skipped.push(closeResult.reason);
      }
    }

    while (state.positions.length < plan.safeTargetPositions) {
      const fill = await this.openOneExtraScalp({
        config,
        policy,
        scaling,
        plan,
        state,
        livePositions,
        dryRun,
        reason: "maintain safe extra scalp target",
      });
      skipped.push(...fill.skipped);
      if (!fill.opened) break;
      opened.push(fill.opened);
    }

    state.lastMonitorAt = nowMs;
    state.lastSkipReason = skipped[skipped.length - 1] ?? "";
    state.lastCycleSummary = `opened ${opened.length}, closed ${closed.length}, tracked ${state.positions.length}/${plan.safeTargetPositions}${
      state.lastSkipReason ? `; skip: ${state.lastSkipReason}` : ""
    }`;
    await this.deps.store.saveExtraScalpState(state);
    await this.log("extra_scalp_cycle", state.lastCycleSummary, {
      opened: opened.length,
      closed: closed.length,
      skipped,
    });
    return {
      enabled: true,
      dryRun,
      safeTargetPositions: plan.safeTargetPositions,
      closed,
      opened,
      skipped,
      lastMonitorAt: nowMs,
      lastSkipReason: state.lastSkipReason,
      lastCycleSummary: state.lastCycleSummary,
      closesCount: state.closesCount,
      realizedNetProfitUsdt: state.realizedNetProfitUsdt,
      positions: state.positions,
    };
  }

  private async closeTrackedExtraPosition(
    tracked: ExtraScalpPosition,
    dryRun: boolean,
  ): Promise<{ closed: boolean; reason?: string }> {
    if (dryRun || tracked.simulated) {
      return { closed: true };
    }
    try {
      await this.deps.engine.closePosition({ positionId: tracked.positionId, source: "automated" });
      return { closed: true };
    } catch (error) {
      return { closed: false, reason: error instanceof Error ? error.message : "extra scalp close failed" };
    }
  }

  private async openOneExtraScalp(input: {
    config: AutotradeConfig;
    policy: Awaited<ReturnType<PolicyStore["load"]>>;
    scaling: ScalingSnapshot;
    plan: ExtraScalpPlan;
    state: ExtraScalpState;
    livePositions: PendingPosition[];
    dryRun: boolean;
    reason: string;
  }): Promise<{ opened?: Record<string, unknown>; skipped: string[] }> {
    const skipped: string[] = [];
    if (input.plan.safeTargetPositions <= 0 || input.plan.marginPerOrderUsdt <= 0) {
      return { skipped: ["extra scalp target is zero"] };
    }
    if (input.state.positions.length >= input.plan.safeTargetPositions && input.reason.startsWith("maintain")) {
      return { skipped };
    }

    const analysis = await analyzeMarkets(
      this.deps.client,
      input.config,
      { ...input.scaling, leverage: input.plan.leverage },
      input.policy.maxMarginPerTradeUsdt,
      { anyMarket: true, analyzeLimit: 24, ignoreConfiguredSymbols: true, skipCapitalReject: true },
    );
    const volatileTrendState = await this.deps.store.loadVolatileTrendState();
    const occupied = [
      ...input.livePositions.map((position) => ({
        symbol: position.symbol,
        side: normalizePositionSide(position.side),
      })),
      ...input.state.positions.map((position) => ({ symbol: position.symbol, side: position.side })),
      ...volatileTrendState.positions.flatMap((position) => [
        { symbol: position.symbol, side: "LONG" },
        { symbol: position.symbol, side: "SHORT" },
      ]),
    ];
    const ranked = rankExtraScalpCandidates(analysis.markets, occupied);
    const risk = await this.deps.engine.accountRiskSnapshot(input.policy);
    let availableUsdt = Number.isFinite(risk.availableUsdt) ? risk.availableUsdt : 0;
    let openMarginUsdt = risk.openMarginUsdt;

    for (const candidate of ranked) {
      if (
        !candidateFitsExtraScalp({
          market: candidate.market,
          leverage: input.plan.leverage,
          marginPerOrderUsdt: input.plan.marginPerOrderUsdt,
          deployableUsdt: input.scaling.deployableUsdt,
          maxMarginPerTradeUsdt: input.policy.maxMarginPerTradeUsdt,
        })
      ) {
        skipped.push(`${candidate.market.symbol} minTradeVolume exceeds safe extra scalp margin`);
        continue;
      }
      if (this.isCoolingDown(candidate.market.symbol, input.config.symbolCooldownSec)) {
        skipped.push(`${candidate.market.symbol} cooldown is active`);
        continue;
      }
      const qty = sizeLegQty({
        marginPerLegUsdt: input.plan.marginPerOrderUsdt,
        leverage: input.plan.leverage,
        price: candidate.market.markPrice,
        minTradeVolume: candidate.market.minTradeVolume,
        basePrecision: candidate.market.basePrecision,
      });
      const marginUsdt = estimateInitialMargin(toNumber(qty), candidate.market.markPrice, input.plan.leverage);
      if (marginUsdt > input.scaling.deployableUsdt + 1e-9) {
        skipped.push(`${candidate.market.symbol} sized margin exceeds deployable extra scalp capital`);
        continue;
      }
      if (availableUsdt - marginUsdt + 1e-9 < input.scaling.effectiveReserveFloorUsdt) {
        skipped.push(`${candidate.market.symbol} would breach the reserve floor`);
        continue;
      }
      if (openMarginUsdt + marginUsdt > risk.equityUsdt * 0.55 + 1e-9) {
        skipped.push("extra scalp would exceed 55% portfolio margin utilization");
        continue;
      }
      const slPrice = extraScalpStopPrice({
        side: candidate.side,
        entryPrice: candidate.market.markPrice,
        leverage: input.plan.leverage,
        quotePrecision: candidate.market.quotePrecision,
      });
      const guard = evaluateAutotradeEntry({
        policy: { ...input.policy, preferredMarginMode: "ISOLATED" },
        config: {
          ...input.config,
          maxOpenLegs: Math.max(input.config.maxOpenLegs, input.plan.safeTargetPositions + input.livePositions.length),
          maxOrdersPerMinute: input.scaling.maxOrdersPerMinute,
        },
        leverage: input.plan.leverage,
        marginRequiredUsdt: marginUsdt,
        availableUsdt,
        openLegs: input.livePositions.length + input.state.positions.filter((row) => row.simulated).length,
        dailyPnlUsdt: risk.dailyPnlUsdt,
        entryPrice: candidate.market.markPrice,
        slPrice: toNumber(slPrice),
        side: candidate.side,
        ordersInLastMinute: this.ordersInLastMinute(),
        symbolCoolingDown: false,
        equityUsdt: risk.equityUsdt,
        openMarginUsdt,
        positions: positionsFromPending(risk.positions),
        effectiveReserveFloorUsdt: input.scaling.effectiveReserveFloorUsdt,
      });
      if (!guard.ok) {
        skipped.push(...guard.reasons);
        continue;
      }

      const clientId = `xscalp_${this.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const order = {
        symbol: candidate.market.symbol,
        qty,
        side: candidate.side === "LONG" ? ("BUY" as const) : ("SELL" as const),
        tradeSide: "OPEN" as const,
        orderType: "MARKET" as const,
        slPrice,
        leverage: input.plan.leverage,
        clientId,
        source: "automated" as const,
      };

      if (input.dryRun) {
        const tracked: ExtraScalpPosition = {
          positionId: `sim_${clientId}`,
          clientId,
          symbol: candidate.market.symbol,
          side: candidate.side,
          entryPrice: candidate.market.markPrice,
          qty: toNumber(qty),
          marginUsdt,
          openedAt: this.now(),
          feeRate: resolveTakerFeeRate({}),
          simulated: true,
        };
        input.state.positions.push(tracked);
        this.noteOrder(candidate.market.symbol);
        await this.log("extra_scalp_open", `Simulated extra scalp ${tracked.symbol} ${tracked.side}`, {
          reason: input.reason,
          clientId,
        });
        return {
          opened: { dryRun: true, executed: false, payload: order, position: tracked, reason: input.reason },
          skipped,
        };
      }

      await this.deps.engine.setLeverageAndMarginMode({
        symbol: candidate.market.symbol,
        leverage: input.plan.leverage,
        marginMode: "ISOLATED",
        positionMode: "HEDGE",
        source: "automated",
      });
      const knownIds = new Set(input.livePositions.map((position) => position.positionId));
      await this.deps.engine.placeOrder(order);
      this.noteOrder(candidate.market.symbol);
      const refreshed = await this.safePositions();
      const match = refreshed.find(
        (position) =>
          !knownIds.has(position.positionId) &&
          position.symbol.toUpperCase() === candidate.market.symbol.toUpperCase() &&
          normalizePositionSide(position.side) === candidate.side,
      );
      if (!match) {
        skipped.push(`opened ${candidate.market.symbol} but could not match a new positionId`);
        return { skipped };
      }
      const tracked: ExtraScalpPosition = {
        positionId: match.positionId,
        clientId,
        symbol: match.symbol,
        side: candidate.side,
        entryPrice: toNumber(match.avgOpenPrice, candidate.market.markPrice),
        qty: toNumber(match.qty, toNumber(qty)),
        marginUsdt: toNumber(match.margin, marginUsdt),
        openedAt: this.now(),
        feeRate: resolveTakerFeeRate({}),
      };
      input.state.positions.push(tracked);
      input.livePositions.push(match);
      availableUsdt -= marginUsdt;
      openMarginUsdt += marginUsdt;
      await this.log("extra_scalp_open", `Opened extra scalp ${tracked.symbol} ${tracked.side}`, {
        reason: input.reason,
        positionId: tracked.positionId,
      });
      return { opened: { dryRun: false, executed: true, position: tracked, reason: input.reason }, skipped };
    }

    if (ranked.length === 0) skipped.push("no extra scalp candidate avoided duplicate symbol+side stacking");
    return { skipped };
  }

  async monitorVolatileTrend(): Promise<Record<string, unknown>> {
    const lock = await this.acquireEngineLock("volatileTrend");
    if (!lock.acquired) {
      return { skipped: ["non-overlapping volatile trend monitor"] };
    }
    await this.restoreRuntimeState();
    try {
      return await this.runVolatileTrendMonitor();
    } finally {
      await this.persistRuntimeState();
      await this.releaseEngineLock("volatileTrend");
    }
  }

  private async volatileTrendStatus(
    config: AutotradeConfig,
    policy: Awaited<ReturnType<PolicyStore["load"]>>,
    scaling: ScalingSnapshot,
    livePositions: PendingPosition[],
    equityUsdt: number,
    openMarginUsdt: number,
  ): Promise<Record<string, unknown>> {
    const state = await this.deps.store.loadVolatileTrendState();
    const plan = computeVolatileTrendPlan({ config, policy, scaling, equityUsdt, openMarginUsdt });
    const marks = await this.markTrackedVolatileTrendPositions(state.positions, livePositions);
    return {
      config: {
        volatileTrendEnabled: config.volatileTrendEnabled,
        volatileTrendMinVolume24hUsdt: config.volatileTrendMinVolume24hUsdt,
        volatileTrendTpPnlUsdt: config.volatileTrendTpPnlUsdt,
        volatileTrendSlPnlUsdt: config.volatileTrendSlPnlUsdt,
        volatileTrendMaxPositions: config.volatileTrendMaxPositions,
        volatileTrendMarginPerOrderUsdt: config.volatileTrendMarginPerOrderUsdt,
        volatileTrendMaxLeverage: config.volatileTrendMaxLeverage,
      },
      safeTargetPositions: plan.safeTargetPositions,
      marginPerOrderUsdt: plan.marginPerOrderUsdt,
      leverage: plan.leverage,
      positions: marks,
      lastMonitorAt: state.lastMonitorAt,
      closesCount: state.closesCount,
      tpClosesCount: state.tpClosesCount,
      slClosesCount: state.slClosesCount,
      realizedPnlUsdt: state.realizedPnlUsdt,
      lastSkipReason: state.lastSkipReason,
      lastCycleSummary: state.lastCycleSummary,
    };
  }

  private async markTrackedVolatileTrendPositions(
    tracked: VolatileTrendPosition[],
    livePositions: PendingPosition[],
  ): Promise<Array<Record<string, unknown>>> {
    const symbols = [...new Set(tracked.map((row) => row.symbol))];
    const tickers = symbols.length > 0 ? await this.deps.client.getTickers(symbols).catch(() => []) : [];
    const markBySymbol = new Map(tickers.map((ticker) => [ticker.symbol.toUpperCase(), toNumber(ticker.markPrice)]));
    return tracked.map((row) => {
      const live = livePositions.find((position) => position.positionId === row.positionId);
      const mark = liveVolatileTrendMark(
        row,
        row.simulated ? undefined : live,
        markBySymbol.get(row.symbol.toUpperCase()) ?? row.entryPrice,
      );
      return {
        ...mark,
        positionId: row.positionId,
        clientId: row.clientId,
        marginUsdt: row.marginUsdt,
        openedAt: row.openedAt,
        targetSlPnlUsdt: row.targetSlPnlUsdt,
        effectiveSlPnlUsdt: row.effectiveSlPnlUsdt,
      };
    });
  }

  private async runVolatileTrendMonitor(): Promise<Record<string, unknown>> {
    const config = await this.bootstrapSafeState();
    const policy = await this.deps.policies.load();
    const state = await this.deps.store.loadVolatileTrendState();
    const nowMs = this.now();
    if (!config.volatileTrendEnabled) {
      state.lastMonitorAt = nowMs;
      state.lastSkipReason = "volatile trend monitor disabled";
      state.lastCycleSummary = "skipped: volatile trend monitor disabled";
      await this.deps.store.saveVolatileTrendState(state);
      await this.log("volatile_trend_skip", state.lastCycleSummary);
      return { enabled: false, closed: [], opened: [], lastMonitorAt: nowMs, lastSkipReason: state.lastSkipReason };
    }

    const risk = await this.deps.engine.accountRiskSnapshot(policy);
    const livePositions =
      risk.positions.length > 0 ? risk.positions : this.deps.client.hasCredentials() ? await this.safePositions() : [];
    const scaling = computeScaling({
      policy,
      config,
      equityUsdt: risk.equityUsdt,
      availableUsdt: Number.isFinite(risk.availableUsdt) ? risk.availableUsdt : 0,
      openMarginUsdt: risk.openMarginUsdt,
      positions: positionsFromPending(livePositions),
    });
    const plan = computeVolatileTrendPlan({
      config,
      policy,
      scaling,
      equityUsdt: risk.equityUsdt,
      openMarginUsdt: risk.openMarginUsdt,
    });
    const liveArmed =
      config.engineStatus === "RUNNING" && !config.dryRun && !policy.dryRun && this.deps.client.hasCredentials();
    const dryRun = !liveArmed;
    const closed: Array<Record<string, unknown>> = [];
    const opened: Array<Record<string, unknown>> = [];
    const skipped: string[] = [];

    const symbols = [...new Set(state.positions.map((row) => row.symbol))];
    const tickers = symbols.length > 0 ? await this.deps.client.getTickers(symbols).catch(() => []) : [];
    const markBySymbol = new Map(tickers.map((ticker) => [ticker.symbol.toUpperCase(), toNumber(ticker.markPrice)]));

    const remaining: VolatileTrendPosition[] = [];
    for (const tracked of state.positions) {
      const live = livePositions.find((position) => position.positionId === tracked.positionId);
      const markPrice = markBySymbol.get(tracked.symbol.toUpperCase()) ?? tracked.lastMarkPrice ?? tracked.entryPrice;
      const mark = liveVolatileTrendMark(tracked, tracked.simulated ? undefined : live, markPrice);
      tracked.lastMarkPrice = mark.markPrice;
      tracked.lastUnrealizedPnlUsdt = mark.unrealizedPnlUsdt;

      const dryHit = tracked.simulated || dryRun ? dryRunVolatileTrendHit({
        side: tracked.side,
        markPrice: mark.markPrice,
        tpPrice: tracked.tpPrice,
        slPrice: tracked.slPrice,
      }) : undefined;
      const gone = !tracked.simulated && !dryRun && !live;
      if (!dryHit && !gone) {
        remaining.push(tracked);
        continue;
      }

      const kind =
        dryHit ??
        classifyVolatileTrendClose({
          side: tracked.side,
          markPrice: mark.markPrice,
          tpPrice: tracked.tpPrice,
          slPrice: tracked.slPrice,
          unrealizedPnlUsdt: tracked.lastUnrealizedPnlUsdt,
        });
      const realized =
        kind === "TP"
          ? tracked.targetTpPnlUsdt
          : tracked.lastUnrealizedPnlUsdt !== undefined
            ? tracked.lastUnrealizedPnlUsdt
            : tracked.effectiveSlPnlUsdt;
      state.closesCount += 1;
      if (kind === "TP") state.tpClosesCount += 1;
      else state.slClosesCount += 1;
      state.realizedPnlUsdt += realized;
      closed.push({
        positionId: tracked.positionId,
        symbol: tracked.symbol,
        side: tracked.side,
        kind,
        realizedPnlUsdt: realized,
        dryRun,
      });
      await this.log("volatile_trend_close", `Volatile-trend ${tracked.symbol} ${tracked.side} closed by ${kind}`, {
        positionId: tracked.positionId,
        kind,
        realizedPnlUsdt: realized,
      });
    }
    state.positions = remaining;

    const extraScalpState = await this.deps.store.loadExtraScalpState();
    while (state.positions.length < plan.safeTargetPositions) {
      const fill = await this.openOneVolatileTrend({
        config,
        policy,
        scaling,
        plan,
        state,
        livePositions,
        extraScalpPositions: extraScalpState.positions,
        dryRun,
        reason: closed.length > 0 ? "replacement after volatile-trend close" : "maintain safe volatile-trend target",
      });
      skipped.push(...fill.skipped);
      if (!fill.opened) break;
      opened.push(fill.opened);
    }

    state.lastMonitorAt = nowMs;
    state.lastSkipReason = skipped[skipped.length - 1] ?? "";
    state.lastCycleSummary = `opened ${opened.length}, closed ${closed.length}, tracked ${state.positions.length}/${plan.safeTargetPositions}${
      state.lastSkipReason ? `; skip: ${state.lastSkipReason}` : ""
    }`;
    await this.deps.store.saveVolatileTrendState(state);
    await this.log("volatile_trend_cycle", state.lastCycleSummary, {
      opened: opened.length,
      closed: closed.length,
      skipped,
    });
    return {
      enabled: true,
      dryRun,
      safeTargetPositions: plan.safeTargetPositions,
      closed,
      opened,
      skipped,
      lastMonitorAt: nowMs,
      lastSkipReason: state.lastSkipReason,
      lastCycleSummary: state.lastCycleSummary,
      closesCount: state.closesCount,
      tpClosesCount: state.tpClosesCount,
      slClosesCount: state.slClosesCount,
      realizedPnlUsdt: state.realizedPnlUsdt,
      positions: state.positions,
    };
  }

  private async openOneVolatileTrend(input: {
    config: AutotradeConfig;
    policy: Awaited<ReturnType<PolicyStore["load"]>>;
    scaling: ScalingSnapshot;
    plan: VolatileTrendPlan;
    state: VolatileTrendState;
    livePositions: PendingPosition[];
    extraScalpPositions: Array<{ symbol: string }>;
    dryRun: boolean;
    reason: string;
  }): Promise<{ opened?: Record<string, unknown>; skipped: string[] }> {
    const skipped: string[] = [];
    if (input.plan.safeTargetPositions <= 0 || input.plan.marginPerOrderUsdt <= 0) {
      return { skipped: ["volatile trend target is zero"] };
    }

    const analysis = await analyzeMarkets(
      this.deps.client,
      input.config,
      { ...input.scaling, leverage: input.plan.leverage },
      input.policy.maxMarginPerTradeUsdt,
      {
        anyMarket: true,
        analyzeLimit: 24,
        ignoreConfiguredSymbols: true,
        skipCapitalReject: true,
        minQuoteVolume24h: input.config.volatileTrendMinVolume24hUsdt,
        allowHighAtr: true,
      },
    );
    const occupied = occupiedSymbolSet([
      ...input.livePositions,
      ...input.state.positions,
      ...input.extraScalpPositions,
    ]);
    const ranked = rankVolatileTrendCandidates(
      analysis.markets,
      occupied,
      input.config.volatileTrendMinVolume24hUsdt,
    );
    const risk = await this.deps.engine.accountRiskSnapshot(input.policy);
    let availableUsdt = Number.isFinite(risk.availableUsdt) ? risk.availableUsdt : 0;
    let openMarginUsdt = risk.openMarginUsdt;

    for (const candidate of ranked) {
      if (occupied.has(candidate.market.symbol.toUpperCase())) {
        skipped.push(`${candidate.market.symbol} is already used by another strategy`);
        continue;
      }
      if (
        !candidateFitsVolatileTrend({
          market: candidate.market,
          leverage: input.plan.leverage,
          marginPerOrderUsdt: input.plan.marginPerOrderUsdt,
          deployableUsdt: input.scaling.deployableUsdt,
          maxMarginPerTradeUsdt: input.policy.maxMarginPerTradeUsdt,
        })
      ) {
        skipped.push(`${candidate.market.symbol} minTradeVolume exceeds safe volatile-trend margin`);
        continue;
      }
      if (this.isCoolingDown(candidate.market.symbol, input.config.symbolCooldownSec)) {
        skipped.push(`${candidate.market.symbol} cooldown is active`);
        continue;
      }
      const qty = sizeLegQty({
        marginPerLegUsdt: input.plan.marginPerOrderUsdt,
        leverage: input.plan.leverage,
        price: candidate.market.markPrice,
        minTradeVolume: candidate.market.minTradeVolume,
        basePrecision: candidate.market.basePrecision,
      });
      const marginUsdt = estimateInitialMargin(toNumber(qty), candidate.market.markPrice, input.plan.leverage);
      if (marginUsdt > input.scaling.deployableUsdt + 1e-9) {
        skipped.push(`${candidate.market.symbol} sized margin exceeds deployable volatile-trend capital`);
        continue;
      }
      if (availableUsdt - marginUsdt + 1e-9 < input.scaling.effectiveReserveFloorUsdt) {
        skipped.push(`${candidate.market.symbol} would breach the reserve floor`);
        continue;
      }
      if (openMarginUsdt + marginUsdt > risk.equityUsdt * 0.55 + 1e-9) {
        skipped.push("volatile trend would exceed 55% portfolio margin utilization");
        continue;
      }
      if (1 / Math.max(input.plan.leverage, 1) + 1e-12 < 0.15) {
        skipped.push("volatile trend leverage would breach the 15% liquidation-distance floor");
        continue;
      }

      const triggers = computeVolatileTrendTriggers({
        side: candidate.side,
        entryPrice: candidate.market.markPrice,
        qty: toNumber(qty),
        tpPnlUsdt: input.config.volatileTrendTpPnlUsdt,
        slPnlUsdt: input.config.volatileTrendSlPnlUsdt,
        quotePrecision: candidate.market.quotePrecision,
      });
      const guard = evaluateAutotradeEntry({
        policy: { ...input.policy, preferredMarginMode: "ISOLATED" },
        config: {
          ...input.config,
          maxOpenLegs: Math.max(input.config.maxOpenLegs, input.plan.safeTargetPositions + input.livePositions.length),
          maxOrdersPerMinute: input.scaling.maxOrdersPerMinute,
        },
        leverage: input.plan.leverage,
        marginRequiredUsdt: marginUsdt,
        availableUsdt,
        openLegs: input.livePositions.length + input.state.positions.filter((row) => row.simulated).length,
        dailyPnlUsdt: risk.dailyPnlUsdt,
        entryPrice: candidate.market.markPrice,
        slPrice: triggers.slPriceNum,
        side: candidate.side,
        ordersInLastMinute: this.ordersInLastMinute(),
        symbolCoolingDown: false,
        equityUsdt: risk.equityUsdt,
        openMarginUsdt,
        positions: positionsFromPending(risk.positions),
        effectiveReserveFloorUsdt: input.scaling.effectiveReserveFloorUsdt,
      });
      if (!guard.ok) {
        skipped.push(...guard.reasons);
        continue;
      }

      const clientId = `vtrend_${this.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const order = {
        symbol: candidate.market.symbol,
        qty,
        side: candidate.side === "LONG" ? ("BUY" as const) : ("SELL" as const),
        tradeSide: "OPEN" as const,
        orderType: "MARKET" as const,
        tpPrice: triggers.tpPrice,
        slPrice: triggers.slPrice,
        leverage: input.plan.leverage,
        clientId,
        source: "automated" as const,
      };

      if (input.dryRun) {
        const tracked: VolatileTrendPosition = {
          positionId: `sim_${clientId}`,
          clientId,
          symbol: candidate.market.symbol,
          side: candidate.side,
          entryPrice: candidate.market.markPrice,
          qty: toNumber(qty),
          marginUsdt,
          openedAt: this.now(),
          tpPrice: triggers.tpPriceNum,
          slPrice: triggers.slPriceNum,
          targetTpPnlUsdt: triggers.targetTpPnlUsdt,
          targetSlPnlUsdt: triggers.targetSlPnlUsdt,
          effectiveSlPnlUsdt: triggers.effectiveSlPnlUsdt,
          lastMarkPrice: candidate.market.markPrice,
          simulated: true,
        };
        input.state.positions.push(tracked);
        occupied.add(tracked.symbol.toUpperCase());
        this.noteOrder(candidate.market.symbol);
        await this.log("volatile_trend_open", `Simulated volatile-trend ${tracked.symbol} ${tracked.side}`, {
          reason: input.reason,
          clientId,
          tpPrice: tracked.tpPrice,
          slPrice: tracked.slPrice,
          targetSlPnlUsdt: tracked.targetSlPnlUsdt,
          effectiveSlPnlUsdt: tracked.effectiveSlPnlUsdt,
        });
        return {
          opened: { dryRun: true, executed: false, payload: order, position: tracked, reason: input.reason },
          skipped,
        };
      }

      await this.deps.engine.setLeverageAndMarginMode({
        symbol: candidate.market.symbol,
        leverage: input.plan.leverage,
        marginMode: "ISOLATED",
        positionMode: "HEDGE",
        source: "automated",
      });
      const knownIds = new Set(input.livePositions.map((position) => position.positionId));
      await this.deps.engine.placeOrder(order);
      this.noteOrder(candidate.market.symbol);
      const refreshed = await this.safePositions();
      const match = refreshed.find(
        (position) =>
          !knownIds.has(position.positionId) &&
          position.symbol.toUpperCase() === candidate.market.symbol.toUpperCase() &&
          normalizePositionSide(position.side) === candidate.side,
      );
      if (!match) {
        skipped.push(`opened ${candidate.market.symbol} but could not match a new positionId`);
        return { skipped };
      }
      const entryPrice = toNumber(match.avgOpenPrice, candidate.market.markPrice);
      const liveQty = toNumber(match.qty, toNumber(qty));
      const liveTriggers = computeVolatileTrendTriggers({
        side: candidate.side,
        entryPrice,
        qty: liveQty,
        tpPnlUsdt: input.config.volatileTrendTpPnlUsdt,
        slPnlUsdt: input.config.volatileTrendSlPnlUsdt,
        quotePrecision: candidate.market.quotePrecision,
      });
      if (liveTriggers.tpPrice !== triggers.tpPrice || liveTriggers.slPrice !== triggers.slPrice) {
        await this.deps.engine.setPositionTpsl({
          symbol: match.symbol,
          positionId: match.positionId,
          tpPrice: liveTriggers.tpPrice,
          slPrice: liveTriggers.slPrice,
          source: "automated",
        }).catch(() => undefined);
      }
      const tracked: VolatileTrendPosition = {
        positionId: match.positionId,
        clientId,
        symbol: match.symbol,
        side: candidate.side,
        entryPrice,
        qty: liveQty,
        marginUsdt: toNumber(match.margin, marginUsdt),
        openedAt: this.now(),
        tpPrice: liveTriggers.tpPriceNum,
        slPrice: liveTriggers.slPriceNum,
        targetTpPnlUsdt: liveTriggers.targetTpPnlUsdt,
        targetSlPnlUsdt: liveTriggers.targetSlPnlUsdt,
        effectiveSlPnlUsdt: liveTriggers.effectiveSlPnlUsdt,
        lastMarkPrice: entryPrice,
      };
      input.state.positions.push(tracked);
      input.livePositions.push(match);
      occupied.add(tracked.symbol.toUpperCase());
      availableUsdt -= marginUsdt;
      openMarginUsdt += marginUsdt;
      await this.log("volatile_trend_open", `Opened volatile-trend ${tracked.symbol} ${tracked.side}`, {
        reason: input.reason,
        positionId: tracked.positionId,
        tpPrice: tracked.tpPrice,
        slPrice: tracked.slPrice,
        targetSlPnlUsdt: tracked.targetSlPnlUsdt,
        effectiveSlPnlUsdt: tracked.effectiveSlPnlUsdt,
      });
      return { opened: { dryRun: false, executed: true, position: tracked, reason: input.reason }, skipped };
    }

    if (ranked.length === 0) skipped.push("no disjoint volatile-trend candidate cleared volume, trend, and occupancy filters");
    return { skipped };
  }

  private async log(kind: string, message: string, detail?: Record<string, unknown>): Promise<void> {
    const event: AutotradeEvent = {
      id: eventId(this.now()),
      at: this.now(),
      kind,
      message,
      detail,
    };
    await this.deps.store.appendEvent(event);
  }
}

const runtimeCache = globalThis as unknown as {
  bitunixAutotrade?: AutotradeEngine;
  bitunixAutotradeSafeBoot?: boolean;
  bitunixAutotradeBooted?: boolean;
  bitunixAutotradeGeneration?: number;
};

export async function ensureProcessSafeBoot(store: AutotradeStore): Promise<AutotradeConfig> {
  const config = await store.loadConfig();
  let firstBoot = !runtimeCache.bitunixAutotradeSafeBoot;
  if (firstBoot && store.claimSafeBoot) {
    firstBoot = await store.claimSafeBoot();
  }
  if (firstBoot) {
    runtimeCache.bitunixAutotradeSafeBoot = true;
    if (config.engineStatus === "RUNNING" || config.dryRun === false) {
      return store.saveConfig({ ...config, engineStatus: "STOPPED", dryRun: true });
    }
  }
  return config;
}

export function getAutotradeEngine(deps: AutotradeDeps): AutotradeEngine {
  if (!runtimeCache.bitunixAutotrade) {
    runtimeCache.bitunixAutotrade = new AutotradeEngine(deps);
  } else {
    runtimeCache.bitunixAutotrade.replaceDeps(deps);
  }
  return runtimeCache.bitunixAutotrade;
}

export function resetAutotradeEngineForTests(): void {
  runtimeCache.bitunixAutotradeGeneration = (runtimeCache.bitunixAutotradeGeneration ?? 0) + 1;
  runtimeCache.bitunixAutotrade?.stopLoop();
  runtimeCache.bitunixAutotrade = undefined;
  runtimeCache.bitunixAutotradeSafeBoot = false;
  runtimeCache.bitunixAutotradeBooted = false;
}
