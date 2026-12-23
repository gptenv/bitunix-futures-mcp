export interface BitunixEnvelope<T> {
  code: number;
  data: T;
  msg: string;
}

export interface TradingPair {
  symbol: string;
  base: string;
  quote: string;
  minTradeVolume: string;
  minBuyPriceOffset?: string;
  maxSellPriceOffset?: string;
  maxLimitOrderVolume?: string;
  maxMarketOrderVolume?: string;
  basePrecision: number;
  quotePrecision: number;
  maxLeverage: number;
  minLeverage: number;
  defaultLeverage: number;
  defaultMarginMode?: string | number;
  priceProtectScope?: string;
  symbolStatus: string;
  isApiSupported: boolean;
  maxFundingRate?: string;
  minFundingRate?: string;
  launchTime?: string | number | null;
  delistTime?: string | number | null;
}

export interface Ticker {
  symbol: string;
  markPrice: string;
  lastPrice: string;
  open: string;
  last: string;
  quoteVol: string;
  baseVol: string;
  high: string;
  low: string;
}

export interface DepthLevel {
  price: number;
  qty: number;
}

export interface OrderBook {
  asks: DepthLevel[];
  bids: DepthLevel[];
}

export interface Kline {
  open: number;
  high: number;
  low: number;
  close: number;
  quoteVol: number;
  baseVol: number;
  time: number;
}

export interface FundingRate {
  symbol: string;
  markPrice: string;
  lastPrice: string;
  indexPrice: string;
  fundingRate: string;
  nextFundingTime: string | number;
  fundingInterval: number;
  maxFundingRate?: string;
  minFundingRate?: string;
}

export interface FuturesAccount {
  marginCoin: string;
  available: string;
  frozen: string;
  margin: string;
  transfer: string;
  positionMode: "ONE_WAY" | "HEDGE" | string;
  crossUnrealizedPNL: string;
  isolationUnrealizedPNL: string;
  bonus: string;
}

export interface PendingPosition {
  positionId: string;
  symbol: string;
  qty: string;
  entryValue?: string;
  side: "LONG" | "SHORT" | string;
  marginMode: string;
  positionMode: string;
  leverage: number;
  fee?: string;
  funding?: string;
  realizedPNL?: string;
  margin: string;
  unrealizedPNL: string;
  liqPrice: string;
  marginRate?: string;
  avgOpenPrice: string;
  ctime?: number;
  mtime?: number;
}

export interface FuturesOrder {
  orderId: string;
  symbol: string;
  qty: string;
  tradeQty?: string;
  positionMode?: string;
  marginMode?: string;
  leverage?: number;
  price?: string;
  side: string;
  orderType?: string;
  type?: string;
  effect?: string;
  clientId?: string;
  reduceOnly?: boolean;
  status?: string;
  fee?: string;
  realizedPNL?: string;
  tpPrice?: string;
  slPrice?: string;
  ctime?: number;
  mtime?: number;
}

export interface OrderListResponse {
  orderList: FuturesOrder[];
  total: number;
}

export interface PlaceOrderRequest {
  symbol: string;
  qty: string;
  price?: string;
  side: "BUY" | "SELL";
  tradeSide: "OPEN" | "CLOSE";
  positionId?: string;
  orderType: "LIMIT" | "MARKET";
  effect?: "IOC" | "FOK" | "GTC" | "POST_ONLY";
  clientId?: string;
  reduceOnly?: boolean;
  tpPrice?: string;
  tpStopType?: "MARK_PRICE" | "LAST_PRICE";
  tpOrderType?: "LIMIT" | "MARKET";
  tpOrderPrice?: string;
  slPrice?: string;
  slStopType?: "MARK_PRICE" | "LAST_PRICE";
  slOrderType?: "LIMIT" | "MARKET";
  slOrderPrice?: string;
}

export interface PlaceOrderResult {
  orderId: string;
  clientId?: string;
}

export interface LeverageMarginMode {
  symbol: string;
  marginCoin: string;
  leverage: number;
  marginMode: string;
}

export type DepthLimit = "1" | "5" | "15" | "50" | "max";
export type KlineInterval = "15m" | "1h" | "4h" | string;
