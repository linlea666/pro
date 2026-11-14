// Environment configuration (see README). Everything has a default except the shared secret.

export type Config = {
  host: string;
  port: number;
  secret: Buffer;
  allowIps: string[];
  trustProxy: boolean;
  dbPath: string;
  maxRps: number;
  tlsCert: string;
  tlsKey: string;
  upstreamBase: string;
  markUrl: string;
};

export function parseListen(s: string): { host: string; port: number } {
  const m = /^\[?([^\]]*?)\]?:(\d{1,5})$/.exec(s.trim());
  if (!m) throw new Error(`RELAY_LISTEN 格式应为 host:port，收到 ${s}`);
  const port = Number(m[2]);
  if (port < 1 || port > 65535) throw new Error(`RELAY_LISTEN 端口无效：${s}`);
  return { host: m[1] || "0.0.0.0", port };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const { host, port } = parseListen(env.RELAY_LISTEN || "127.0.0.1:7600");
  const secret = Buffer.from(env.RELAY_SECRET || "", "utf8");
  if (secret.length < 32) throw new Error("RELAY_SECRET 至少 32 字节（例如 openssl rand -hex 32）");
  const maxRps = Number(env.RELAY_MAX_RPS || 3);
  if (!(maxRps > 0 && maxRps <= 20)) throw new Error("RELAY_MAX_RPS 应在 0–20 之间");
  const tlsCert = env.RELAY_TLS_CERT || "";
  const tlsKey = env.RELAY_TLS_KEY || "";
  if (!!tlsCert !== !!tlsKey) throw new Error("RELAY_TLS_CERT 和 RELAY_TLS_KEY 要一起设置");
  return {
    host,
    port,
    secret,
    allowIps: (env.RELAY_ALLOW_IPS || "").split(",").map((s) => s.trim()).filter(Boolean),
    trustProxy: env.RELAY_TRUST_PROXY === "1",
    dbPath: env.RELAY_DB || "./relay.db",
    maxRps,
    tlsCert,
    tlsKey,
    upstreamBase: env.RELAY_UPSTREAM || "https://api-v2.cryptostrategyget.com",
    markUrl: env.RELAY_MARK_URL || "https://fapi.binance.com/fapi/v1/premiumIndex",
  };
}
