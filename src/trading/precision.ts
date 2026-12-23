export class PrecisionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrecisionError";
  }
}

function splitDecimal(raw: string): { sign: 1 | -1; whole: string; frac: string } {
  const trimmed = raw.trim();
  if (!/^[-+]?\d+(\.\d+)?$/.test(trimmed) && !/^[-+]?\.\d+$/.test(trimmed)) {
    throw new PrecisionError(`Invalid decimal value: ${raw}`);
  }
  const sign: 1 | -1 = trimmed.startsWith("-") ? -1 : 1;
  const unsigned = trimmed.replace(/^[-+]/, "");
  const [wholeRaw, fracRaw = ""] = unsigned.split(".");
  const wholePart = wholeRaw ?? "0";
  const whole = wholePart === "" ? "0" : wholePart.replace(/^0+(?=\d)/, "");
  return { sign, whole, frac: fracRaw };
}

function padFrac(frac: string, precision: number): string {
  if (frac.length >= precision) return frac;
  return frac + "0".repeat(precision - frac.length);
}

function stripTrailingZeros(value: string): string {
  if (!value.includes(".")) return value;
  return value.replace(/\.?0+$/, "") || "0";
}

/**
 * Round a decimal string/number to `precision` places.
 * Quantity uses `down` so the order never exceeds the requested size after truncation.
 */
export function roundDecimal(
  value: string | number,
  precision: number,
  mode: "down" | "nearest" = "nearest",
): string {
  if (!Number.isInteger(precision) || precision < 0) {
    throw new PrecisionError(`Precision must be a non-negative integer, got ${precision}`);
  }

  const asString = typeof value === "number" ? value.toString() : value;
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new PrecisionError(`Invalid numeric value: ${value}`);
  }

  // Expand scientific notation through a high-precision fixed conversion.
  const normalized =
    typeof value === "number" || /e/i.test(asString)
      ? Number(value).toFixed(Math.min(precision + 8, 18))
      : asString;

  const { sign, whole, frac } = splitDecimal(normalized);
  if (precision === 0) {
    const nextDigit = frac[0] ? Number(frac[0]) : 0;
    let wholeNum = BigInt(whole);
    if (mode === "nearest" && nextDigit >= 5) wholeNum += 1n;
    const result = `${sign < 0 ? "-" : ""}${wholeNum.toString()}`;
    return result;
  }

  const padded = padFrac(frac, precision + 1);
  const kept = padded.slice(0, precision);
  const remainder = padded.slice(precision);
  let scaled = BigInt(whole + kept);

  if (mode === "nearest") {
    const firstRemainder = remainder[0] ? Number(remainder[0]) : 0;
    if (firstRemainder >= 5) scaled += 1n;
  }

  const scaledStr = scaled.toString().padStart(precision + 1, "0");
  const outWhole = scaledStr.slice(0, -precision) || "0";
  const outFrac = scaledStr.slice(-precision);
  const combined = `${sign < 0 && scaled !== 0n ? "-" : ""}${outWhole}.${outFrac}`;
  return stripTrailingZeros(combined);
}

export function compareDecimal(a: string | number, b: string | number): number {
  const left = Number(a);
  const right = Number(b);
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function assertMinTradeVolume(qty: string, minTradeVolume: string): void {
  if (compareDecimal(qty, minTradeVolume) < 0) {
    throw new PrecisionError(
      `Quantity ${qty} is below minTradeVolume ${minTradeVolume}`,
    );
  }
}

export function assertMaxTradeVolume(
  qty: string,
  orderType: "LIMIT" | "MARKET",
  limits: { maxLimitOrderVolume?: string; maxMarketOrderVolume?: string },
): void {
  const maxRaw = orderType === "LIMIT" ? limits.maxLimitOrderVolume : limits.maxMarketOrderVolume;
  if (!maxRaw) return;
  const maxNum = Number(maxRaw);
  if (!Number.isFinite(maxNum) || maxNum <= 0) return;
  if (compareDecimal(qty, maxRaw) > 0) {
    throw new PrecisionError(
      `Quantity ${qty} exceeds ${orderType} max order volume ${maxRaw}`,
    );
  }
}

export function decimalsOf(precision: number): number {
  return Math.max(0, precision);
}
