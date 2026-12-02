let sink: ((line: string) => void) | null = null;

export type LogLevel = "info" | "warn" | "error";
export type LogListener = (level: LogLevel, msg: string, fields: Record<string, unknown>) => void;

const listeners = new Set<LogListener>();

/**
 * Tells fn about every line logged, after the line is written. For the operator's alerts (core/operator-alerts.ts).
 * A listener must only note what it saw: it runs inside whatever logged. What it throws is dropped. Returns the way
 * to stop listening.
 */
export function onLog(fn: LogListener): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** Tests capture log lines with this. Pass null to go back to normal logging. */
export function captureLogs(fn: ((line: string) => void) | null): void {
  sink = fn;
}

export function log(level: LogLevel, msg: string, fields: Record<string, unknown> = {}): void {
  // Callers pass IDs, names and statuses only, never instructions, results, reasons, details or tokens.
  const line = JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields });
  if (sink) sink(line);
  else if (process.env.NODE_ENV !== "test") console.log(line);
  for (const listener of listeners) {
    try {
      listener(level, msg, fields);
    } catch {
      // Logging never fails whatever logged.
    }
  }
}

/** Returns value truncated to max characters, or null when it isn't a string. For logging caller-controlled text. */
export function clip(value: unknown, max = 100): string | null {
  return typeof value === "string" ? value.slice(0, max) : null;
}

/** The error's class name, for logs. Never the message, which can carry caller text. */
export function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}
