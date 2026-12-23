export function redactSecrets(input: string, extraSecrets: readonly string[] = []): string {
  let output = input;
  for (const secret of extraSecrets) {
    if (!secret) continue;
    output = output.split(secret).join("[REDACTED]");
  }
  return output;
}

export function logInfo(message: string, secrets: readonly string[] = []): void {
  const line = redactSecrets(message, secrets);
  if (typeof process !== "undefined" && process.stderr) {
    process.stderr.write(`${line}\n`);
    return;
  }
  console.error(line);
}

export function logError(message: string, error?: unknown, secrets: readonly string[] = []): void {
  const detail =
    error instanceof Error
      ? `${error.name}: ${error.message}`
      : error !== undefined
        ? String(error)
        : "";
  const line = detail ? `${message} ${detail}` : message;
  logInfo(line, secrets);
}
