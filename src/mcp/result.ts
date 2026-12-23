import { redactSecrets } from "../logger.js";

export function jsonResult(data: unknown, isError = false, secrets: readonly string[] = []) {
  const text = redactSecrets(JSON.stringify(data, null, 2), secrets);
  return {
    content: [{ type: "text" as const, text }],
    isError,
  };
}

export function errorResult(error: unknown, secrets: readonly string[] = []) {
  if (error instanceof Error) {
    return jsonResult({ error: error.message, name: error.name }, true, secrets);
  }
  return jsonResult({ error: String(error) }, true, secrets);
}
