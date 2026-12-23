export type QueryValue = string | number | boolean;

const encoder = new TextEncoder();

function bytesToHex(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let hex = "";
  for (const byte of view) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/** SHA-256 hex digest using Web Crypto so the Worker bundle stays runtime-native. */
export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return bytesToHex(digest);
}

/** Official Node demo uses 16 random bytes encoded as 32 hex characters. */
export function createNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export function createTimestamp(nowMs: number = Date.now()): string {
  return String(nowMs);
}

/**
 * Bitunix signs query parameters as sorted `key + value` concatenations with no
 * separators. Example: `{ uid: 200, id: 1 }` -> `id1uid200`.
 */
export function serializeQueryParams(
  params: Record<string, QueryValue | undefined | null> | undefined,
): string {
  if (!params) return "";
  return Object.keys(params)
    .filter((key) => params[key] !== undefined && params[key] !== null)
    .sort()
    .map((key) => `${key}${String(params[key])}`)
    .join("");
}

/**
 * Compact JSON with no insignificant whitespace. The signed body must match the
 * bytes that are actually sent.
 */
export function compactJson(value: unknown): string {
  if (value === undefined || value === null) return "";
  return JSON.stringify(value);
}

export interface SignInput {
  nonce: string;
  timestamp: string;
  apiKey: string;
  secretKey: string;
  queryParams?: string;
  body?: string;
}

export interface SignResult {
  digest: string;
  sign: string;
}

/**
 * Double SHA-256:
 *   digest = SHA256(nonce + timestamp + apiKey + queryParams + body)
 *   sign   = SHA256(digest + secretKey)
 */
export async function signRequest(input: SignInput): Promise<SignResult> {
  const digestInput =
    input.nonce +
    input.timestamp +
    input.apiKey +
    (input.queryParams ?? "") +
    (input.body ?? "");
  const digest = await sha256Hex(digestInput);
  const sign = await sha256Hex(digest + input.secretKey);
  return { digest, sign };
}

export async function buildAuthHeaders(options: {
  apiKey: string;
  secretKey: string;
  query?: Record<string, QueryValue | undefined | null>;
  body?: unknown;
  nonce?: string;
  timestamp?: string;
}): Promise<Record<string, string>> {
  const nonce = options.nonce ?? createNonce();
  const timestamp = options.timestamp ?? createTimestamp();
  const queryParams = serializeQueryParams(options.query);
  const body = options.body === undefined ? "" : compactJson(options.body);
  const { sign } = await signRequest({
    nonce,
    timestamp,
    apiKey: options.apiKey,
    secretKey: options.secretKey,
    queryParams,
    body,
  });

  return {
    "api-key": options.apiKey,
    nonce,
    timestamp,
    sign,
    language: "en-US",
    "Content-Type": "application/json",
  };
}
