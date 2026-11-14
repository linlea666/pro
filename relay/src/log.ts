// JSON-line logging to stdout (journald keeps it). Never pass secrets in fields.

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
let min: number = ORDER[(process.env.RELAY_LOG_LEVEL as Level) || "info"] ?? ORDER.info;

export function setLogLevel(level: Level): void {
  min = ORDER[level];
}

export function log(level: Level, msg: string, fields: Record<string, unknown> = {}): void {
  if (ORDER[level] < min) return;
  process.stdout.write(JSON.stringify({ t: new Date().toISOString(), level, msg, ...fields }) + "\n");
}

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
