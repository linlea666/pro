// Global upstream rate limit (≤ RELAY_MAX_RPS) with a priority queue: lower number goes first, FIFO within a level.

export const PRI = { preview: 0, hot: 1, normal: 2, cold: 3, history: 4, catalog: 5 } as const;
export type Priority = (typeof PRI)[keyof typeof PRI];

type Waiter = { pri: number; seq: number; resolve: () => void };

export class Limiter {
  private gapMs: number;
  private nextFree = 0;
  private seq = 0;
  private queue: Waiter[] = [];
  private timer: NodeJS.Timeout | null = null;
  private now: () => number;

  constructor(rps: number, now: () => number = Date.now) {
    this.gapMs = 1000 / rps;
    this.now = now;
  }

  acquire(pri: number): Promise<void> {
    return new Promise((resolve) => {
      this.queue.push({ pri, seq: this.seq++, resolve });
      this.queue.sort((a, b) => a.pri - b.pri || a.seq - b.seq);
      this.pump();
    });
  }

  get waiting(): number {
    return this.queue.length;
  }

  private pump(): void {
    if (this.timer) return;
    const t = this.now();
    if (!this.queue.length) return;
    if (t >= this.nextFree) {
      this.nextFree = Math.max(t, this.nextFree) + this.gapMs;
      this.queue.shift()!.resolve();
      if (this.queue.length) this.pump();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pump();
    }, this.nextFree - t);
  }
}
