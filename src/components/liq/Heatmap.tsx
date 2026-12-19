"use client";

import { useEffect, useRef, useState } from "react";
import type { HeatMap } from "@/lib/liq/engine";
import { priceText, usdText } from "@/lib/liq/view";

const H = 360;
const LEFT = 64;
const BOTTOM = 22;

/** 低 → 高：深紫 → 青 → 黄（和常见的清算热力图一样，越亮越多） */
function color(x: number): string {
  const stops = [
    [30, 20, 60],
    [40, 90, 160],
    [30, 170, 160],
    [250, 220, 60],
  ];
  const f = Math.max(0, Math.min(1, x)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(f));
  const t = f - i;
  const c = stops[i].map((v, k) => Math.round(v + (stops[i + 1][k] - v) * t));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

const bj = (sec: number) => new Date((sec + 8 * 3600) * 1000).toISOString().slice(5, 13).replace("T", " ") + "时";

/** 清算热力图：横轴时间（每小时一列），纵轴价格，颜色 = 那一档堆着多少强平 */
export function Heatmap({ heat, prices, price }: { heat: HeatMap; prices: { t: number; c: number }[]; price: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(800);
  const [tip, setTip] = useState<string | null>(null);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(Math.max(320, el.clientWidth)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const n = heat.cells[0]?.length ?? 0;
  const cols = heat.cells.length;
  const plotW = w - LEFT;
  const plotH = H - BOTTOM;
  const hi = heat.lo + n * heat.step;
  const y = (p: number) => plotH - ((p - heat.lo) / (hi - heat.lo)) * plotH;

  useEffect(() => {
    const cv = ref.current;
    if (!cv || !n || !cols) return;
    const dpr = window.devicePixelRatio || 1;
    cv.width = w * dpr;
    cv.height = H * dpr;
    const g = cv.getContext("2d");
    if (!g) return;
    g.scale(dpr, dpr);
    g.clearRect(0, 0, w, H);
    // 用 98 分位做上限，免得一两个极大的格子把其他都压暗
    const all = heat.cells.flat().filter((v) => v > 0).sort((a, b) => a - b);
    const cap = all.length ? all[Math.floor(all.length * 0.98)] || all[all.length - 1] : 1;
    const cw = plotW / cols;
    const ch = plotH / n;
    g.fillStyle = color(0);
    g.fillRect(LEFT, 0, plotW, plotH);
    for (let i = 0; i < cols; i++)
      for (let k = 0; k < n; k++) {
        const v = heat.cells[i][k];
        if (!(v > 0)) continue;
        g.fillStyle = color(Math.sqrt(v / cap));
        g.fillRect(LEFT + i * cw, plotH - (k + 1) * ch, Math.ceil(cw), Math.ceil(ch));
      }
    // 每小时收盘价
    const byT = new Map(prices.map((p) => [p.t, p.c]));
    g.strokeStyle = "rgba(255,255,255,0.9)";
    g.lineWidth = 1.5;
    g.beginPath();
    let started = false;
    heat.times.forEach((t, i) => {
      const c = byT.get(t);
      if (c == null) return;
      const px = LEFT + (i + 0.5) * cw;
      if (!started) g.moveTo(px, y(c));
      else g.lineTo(px, y(c));
      started = true;
    });
    g.stroke();
    // 现价
    g.setLineDash([4, 4]);
    g.strokeStyle = "rgba(255,255,255,0.6)";
    g.beginPath();
    g.moveTo(LEFT, y(price));
    g.lineTo(w, y(price));
    g.stroke();
    g.setLineDash([]);
    // 坐标
    const css = getComputedStyle(cv);
    g.fillStyle = css.getPropertyValue("--ink-3") || "#888";
    g.font = "11px ui-monospace, monospace";
    g.textAlign = "right";
    g.textBaseline = "middle";
    // 整数刻度：约 6 条
    const raw = (hi - heat.lo) / 6;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const tick = (raw / mag < 2 ? 2 : raw / mag < 5 ? 5 : 10) * mag;
    for (let p = Math.ceil(heat.lo / tick) * tick; p <= hi; p += tick) g.fillText(priceText(p), LEFT - 6, Math.min(plotH - 6, Math.max(6, y(p))));
    g.textAlign = "center";
    g.textBaseline = "top";
    const every = Math.max(1, Math.round(cols / 6));
    for (let i = 0; i < cols; i += every) g.fillText(bj(heat.times[i]), LEFT + (i + 0.5) * cw, plotH + 5);
  }, [w, heat, prices, price, n, cols, plotW, plotH, hi]);

  const onMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - r.left - LEFT;
    const yy = e.clientY - r.top;
    if (x < 0 || yy > plotH || !cols || !n) return setTip(null);
    const i = Math.min(cols - 1, Math.floor((x / plotW) * cols));
    const k = Math.min(n - 1, Math.floor(((plotH - yy) / plotH) * n));
    const p = heat.lo + k * heat.step;
    setTip(`${bj(heat.times[i])} · ${priceText(p)}–${priceText(p + heat.step)}：约 ${usdText(heat.cells[i][k])} 美元`);
  };

  return (
    <div ref={box} className="w-full">
      <canvas ref={ref} style={{ width: w, height: H }} onMouseMove={onMove} onMouseLeave={() => setTip(null)} />
      <div className="mt-1 h-4 text-[12px] text-ink-3">{tip ?? "把鼠标移到图上看每一格的金额"}</div>
    </div>
  );
}
