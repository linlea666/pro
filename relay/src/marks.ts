// Binance USDⓈ-M mark prices (§5.2): one unparameterised premiumIndex call returns every contract; refreshed every 10 s.
import { errText, log } from "./log.ts";

export const MARK_REFRESH_MS = 10_000;
/** Older than this and a mark is treated as missing (mark_px / upl = 0). */
export const MARK_STALE_MS = 120_000;

export function parseMarks(data: unknown): Map<string, number> {
  const out = new Map<string, number>();
  if (!Array.isArray(data)) throw new Error("premiumIndex 不是数组");
  for (const r of data) {
    const sym = typeof r?.symbol === "string" ? r.symbol.toUpperCase() : "";
    const px = Number(r?.markPrice);
    if (sym && px > 0) out.set(sym, px);
  }
  return out;
}

export class Marks {
  private map = new Map<string, number>();
  private updatedMs = 0;
  private timer: NodeJS.Timeout | null = null;
  private lastErrLog = 0;
  private url: string;
  private now: () => number;

  constructor(url: string, now: () => number = Date.now) {
    this.url = url;
    this.now = now;
  }

  start(): void {
    const run = async () => {
      await this.refresh();
      if (this.timer !== null) this.timer = setTimeout(run, MARK_REFRESH_MS);
    };
    this.timer = setTimeout(run, 0);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  async refresh(): Promise<void> {
    try {
      const res = await fetch(this.url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.set(parseMarks(await res.json()));
    } catch (e) {
      if (this.now() - this.lastErrLog > 60_000) {
        this.lastErrLog = this.now();
        log("warn", "标记价获取失败", { err: errText(e) });
      }
    }
  }

  set(map: Map<string, number>): void {
    this.map = map;
    this.updatedMs = this.now();
  }

  /** 0 when unknown or stale. */
  get(symbol: string): number {
    if (this.now() - this.updatedMs > MARK_STALE_MS) return 0;
    return this.map.get(symbol) ?? 0;
  }
}
