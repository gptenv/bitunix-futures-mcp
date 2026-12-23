import { MAKER_FEE_BPS, TAKER_FEE_BPS, type AutotradeConfig } from "./config.js";

export interface FeePlan {
  entryFeeBps: number;
  exitFeeBps: number;
  roundTripFeeBps: number;
  slippageBps: number;
  minNetProfitBps: number;
  minTakeProfitBps: number;
}

export function feePlan(config: Pick<AutotradeConfig, "preferMaker" | "slippageBps" | "minNetProfitBps">): FeePlan {
  const entryFeeBps = config.preferMaker ? MAKER_FEE_BPS : TAKER_FEE_BPS;
  const exitFeeBps = TAKER_FEE_BPS;
  const roundTripFeeBps = entryFeeBps + exitFeeBps;
  return {
    entryFeeBps,
    exitFeeBps,
    roundTripFeeBps,
    slippageBps: config.slippageBps,
    minNetProfitBps: config.minNetProfitBps,
    minTakeProfitBps: roundTripFeeBps + config.slippageBps + config.minNetProfitBps,
  };
}

export function takeProfitPrice(entry: number, side: "LONG" | "SHORT", tpBps: number): number {
  const move = entry * (tpBps / 10_000);
  return side === "LONG" ? entry + move : entry - move;
}

export function stopLossPrice(entry: number, side: "LONG" | "SHORT", slBps: number): number {
  const move = entry * (slBps / 10_000);
  return side === "LONG" ? entry - move : entry + move;
}

export function netProfitBps(tpBps: number, plan: FeePlan): number {
  return tpBps - plan.roundTripFeeBps - plan.slippageBps;
}
