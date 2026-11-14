// Request signatures (protocol §3.2): X-Relay-Signature: t=<unix seconds>,v1=hex(HMAC-SHA256(secret, t + "." + body)).
import crypto from "node:crypto";

export const MAX_SKEW_SEC = 300;

export function signBody(secret: Buffer | string, t: number, body: Buffer | string): string {
  return crypto.createHmac("sha256", secret).update(`${t}.`).update(body).digest("hex");
}

export function signatureHeader(secret: Buffer | string, t: number, body: Buffer | string): string {
  return `t=${t},v1=${signBody(secret, t, body)}`;
}

export function verifySignature(secret: Buffer, body: Buffer, header: string | undefined, nowSec: number): boolean {
  if (!header) return false;
  const parts = new Map<string, string>();
  for (const p of header.split(",")) {
    const i = p.indexOf("=");
    if (i > 0) parts.set(p.slice(0, i).trim(), p.slice(i + 1).trim());
  }
  const t = parts.get("t") || "";
  const sig = parts.get("v1") || "";
  if (!/^\d{1,12}$/.test(t) || Math.abs(nowSec - Number(t)) > MAX_SKEW_SEC) return false;
  if (!/^[0-9a-f]{64}$/i.test(sig)) return false;
  const want = Buffer.from(signBody(secret, Number(t), body), "hex");
  return crypto.timingSafeEqual(want, Buffer.from(sig.toLowerCase(), "hex"));
}
