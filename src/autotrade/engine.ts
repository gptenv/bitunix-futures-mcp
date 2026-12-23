import type { BitunixClient } from "../bitunix/client.js";
import type { PendingPosition } from "../bitunix/types.js";
import type { PolicyStore } from "../policy/store.js";
import { TradingEngine } from "../trading/engine.js";
import { toNumber } from "../util/numbers.js";
import { evaluateAutotradeEntry } from "../risk/guardrails.js";
import { analyzeMarkets, type AnalyzedMarket } from "./analyzer.js";
import {
  type AutotradeConfig,
  type AutotradeConfigPatch,
  type AutotradeEvent,
  type AutotradeTrigger,
} from "./config.js";
import {
  applyScalingToConfig,
  computeScaling,
  positionsFromPending,
  type ScalingSnapshot,
} from "./scaling.js";
import type { AutotradeStore } from "./store.js";
import { buildLeg, planStrategy, type StrategyPlan } from "./strategy.js";
import { armTriggersFromAnalysis, triggerFired } from "./triggers.js";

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
  private ticking = false;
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
    const config = await ensureProcessSafeBoot(this.deps.store);
    if (!this.bootstrapped) {
      this.bootstrapped = true;
      if (config.engineStatus === "STOPPED" && config.dryRun) {
        await this.log("startup", "Process start forced autotrade STOPPED and dryRun=true");
      }
    }
    return this.deps.store.loadConfig();
  }

  async status(): Promise<Record<string, unknown>> {
    const config = await this.bootstrapSafeState();
    const policy = await this.deps.policies.load();
    const triggers = (await this.deps.store.listTriggers()).filter((trigger) => trigger.status === "ACTIVE");
    const events = await this.deps.store.listEvents(20);
    let positions: unknown[] = [];
    let reserveHeadroom: number | undefined;
    let realized = 0;
    let unrealized = 0;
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
    return {
      engineStatus: config.engineStatus,
      mode: config.dryRun ? "dry_run" : "live",
      config,
      scaling,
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
    await this.bootstrapSafeState();
    if (input.mode === "live" && input.confirmLive !== true) {
      throw new Error("Live autotrade requires confirmLive=true");
    }
    const dryRun = input.mode !== "live";
    const config = await this.deps.store.updateConfig({ dryRun });
    const running = await this.deps.store.saveConfig({ ...config, engineStatus: "RUNNING", dryRun });
    if (!dryRun) {
      await this.deps.policies.update({ dryRun: false, preauthorizedTrading: true, preferredMarginMode: "ISOLATED" });
    }
    const policy = await this.deps.policies.load();
    const risk = await this.deps.engine.accountRiskSnapshot(policy);
    const scaling = computeScaling({
      policy,
      config: running,
      equityUsdt: risk.equityUsdt,
      availableUsdt: Number.isFinite(risk.availableUsdt) ? risk.availableUsdt : 0,
      openMarginUsdt: risk.openMarginUsdt,
      positions: positionsFromPending(risk.positions),
    });
    this.armLoop(scaling.tickIntervalMs);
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
    const stopped = await this.deps.store.saveConfig({ ...config, engineStatus: "STOPPED", dryRun: true });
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
    if (this.ticking) {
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
    this.ticking = true;
    try {
      return await this.runTick();
    } finally {
      this.ticking = false;
    }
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
    if (config.autoArmTriggers) {
      const armed = armTriggersFromAnalysis(
        analysis.markets,
        positions,
        config,
        reserveHeadroom,
        nowMs,
        scaling.effectiveReserveFloorUsdt,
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
      openSymbols: positions.map((position) => position.symbol),
    });
    if (plan.kind === "NONE") {
      const entry = fired.find(
        (trigger) =>
          ENTRY_TRIGGER_TYPES.has(trigger.type) && (trigger.side === "LONG" || trigger.side === "SHORT") && trigger.symbol,
      );
      const market = entry?.symbol
        ? analysis.markets.find((row) => row.symbol.toUpperCase() === entry.symbol?.toUpperCase())
        : undefined;
      if (entry && market && (entry.side === "LONG" || entry.side === "SHORT") && !market.rejectReason) {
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
        const position = positions.find((row) => row.symbol === trigger.symbol);
        if (position) {
          actions.push(await this.closeOrSimulate(position, dryRun));
        }
      }
      if (
        trigger.type === "DRAWDOWN_HEDGE" &&
        config.hedgeModeEnabled &&
        trigger.symbol &&
        (trigger.side === "LONG" || trigger.side === "SHORT")
      ) {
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
  runtimeCache.bitunixAutotrade?.stopLoop();
  runtimeCache.bitunixAutotrade = undefined;
  runtimeCache.bitunixAutotradeSafeBoot = false;
}
