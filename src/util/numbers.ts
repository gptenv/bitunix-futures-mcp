export function toNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function toOptionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = toNumber(value, Number.NaN);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function formatFixed(value: number, digits: number): string {
  return roundTo(value, digits).toFixed(digits);
}

export function bps(numerator: number, denominator: number): number {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
    return 0;
  }
  return (numerator / denominator) * 10_000;
}

export function startOfUtcDayMs(nowMs: number = Date.now()): number {
  const date = new Date(nowMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function zonedParts(nowMs: number, timeZone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(nowMs));
  const read = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value ?? "0");
  return {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour: read("hour"),
    minute: read("minute"),
    second: read("second"),
  };
}

/** UTC instant of local midnight for `timeZone` on the zoned calendar day containing `nowMs`. */
export function startOfZonedDayMs(nowMs: number = Date.now(), timeZone = "UTC"): number {
  if (timeZone === "UTC") return startOfUtcDayMs(nowMs);
  const local = zonedParts(nowMs, timeZone);
  let guess = Date.UTC(local.year, local.month - 1, local.day, 0, 0, 0);
  for (let i = 0; i < 4; i += 1) {
    const seen = zonedParts(guess, timeZone);
    const seenAsUtc = Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute, seen.second);
    const offset = seenAsUtc - guess;
    const next = Date.UTC(local.year, local.month - 1, local.day, 0, 0, 0) - offset;
    if (next === guess) break;
    guess = next;
  }
  return guess;
}
