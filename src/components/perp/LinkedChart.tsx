"use client";
import { useEffect, useRef, useState } from "react";
import {
  createChart,
  createSeriesMarkers,
  CandlestickSeries,
  LineSeries,
  HistogramSeries,
  ColorType,
  type UTCTimestamp,
} from "lightweight-charts";
import type { SeriesPoint } from "@/lib/pmi/page";
import { LABELS } from "@/lib/pmi/rules";
const show = (v: number | null, percent = false) =>
  v == null
    ? "未知"
    : percent
      ? (v * 100).toFixed(1) + "%"
      : v.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
export function LinkedChart({ points }: { points: SeriesPoint[] }) {
  const host = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<number>(-1);
  const index =
      selected < 0 ? points.length - 1 : Math.min(selected, points.length - 1),
    at = points[index];
  useEffect(() => {
    if (!host.current || !points.length) return;
    const css = (n: string) =>
      getComputedStyle(document.documentElement).getPropertyValue(n).trim();
    const chart = createChart(host.current, {
      autoSize: true,
      height: 720,
      layout: {
        background: { type: ColorType.Solid, color: css("--panel") },
        textColor: css("--text-2"),
        panes: { separatorColor: css("--border") },
      },
      grid: {
        vertLines: { color: css("--chart-grid") },
        horzLines: { color: css("--chart-grid") },
      },
      timeScale: { timeVisible: true, borderColor: css("--border") },
      rightPriceScale: { borderColor: css("--border") },
      handleScroll: { vertTouchDrag: false },
    });
    const price = chart.addSeries(
      CandlestickSeries,
      {
        upColor: css("--up"),
        downColor: css("--down"),
        wickUpColor: css("--up"),
        wickDownColor: css("--down"),
        borderVisible: false,
        title: "BTC 永续 USDT",
      },
      0,
    );
    price.setData(
      points.map((p) =>
        p.bar
          ? {
              time: p.t as UTCTimestamp,
              open: p.bar.o,
              high: p.bar.h,
              low: p.bar.l,
              close: p.bar.c,
            }
          : { time: p.t as UTCTimestamp },
      ),
    );
    // Pre-create pane slots: the library clamps a missing pane index to the next slot.
    while (chart.panes().length < 5) chart.addPane(true);
    for (const [key, title, color, pane] of [
      ["all", "全账户多头", "#3987e5", 1],
      ["topAccount", "大户账户多头", "#b18bea", 1],
      ["topPosition", "大户仓位多头", "#d2a740", 1],
      ["oi", "未平仓 BTC", "#51a8b0", 2],
      ["perp", "合约不平衡", "#3987e5", 4],
      ["spot", "现货不平衡", "#b18bea", 4],
    ] as const) {
      const s = chart.addSeries(
        LineSeries,
        {
          color,
          lineWidth: 2,
          ...(pane === 1
            ? {
                autoscaleInfoProvider: () => ({
                  priceRange: { minValue: 0, maxValue: 1 },
                }),
              }
            : {}),
          title,
          priceLineVisible: false,
          priceFormat:
            key === "oi"
              ? { type: "volume" }
              : {
                  type: "custom",
                  formatter: (v: number) => (v * 100).toFixed(1) + "%",
                },
        },
        pane,
      );
      s.setData(
        points.map((p) =>
          p[key] == null
            ? { time: p.t as UTCTimestamp }
            : { time: p.t as UTCTimestamp, value: p[key]! },
        ),
      );
    }
    const fund = chart.addSeries(
      HistogramSeries,
      {
        color: "#d2a740",
        title: "已结算费率",
        priceLineVisible: false,
        priceFormat: {
          type: "custom",
          formatter: (v: number) => (v * 100).toFixed(4) + "%",
        },
      },
      3,
    );
    fund.setData(
      points.map((p) =>
        p.funding == null
          ? { time: p.t as UTCTimestamp }
          : { time: p.t as UTCTimestamp, value: p.funding },
      ),
    );
    createSeriesMarkers(
      price,
      points
        .filter(
          (p, i) =>
            p.price != null &&
            p.state !== "unknown" &&
            p.state !== "S00" &&
            (i === 0 || p.state !== points[i - 1].state),
        )
        .map((p) => ({
          time: p.t as UTCTimestamp,
          position: "aboveBar" as const,
          shape: "circle" as const,
          color: css("--warn"),
          text: p.state,
        })),
    );
    const panes = chart.panes();
    panes.forEach((p, i) => p.setStretchFactor(i === 0 ? 2.2 : 1));
    chart.timeScale().fitContent();
    chart.subscribeCrosshairMove((p) => {
      if (typeof p.time === "number") {
        const i = points.findIndex((x) => x.t === p.time);
        if (i >= 0) setSelected(i);
      }
    });
    const observer = new MutationObserver(() =>
      chart.applyOptions({
        layout: {
          background: { type: ColorType.Solid, color: css("--panel") },
          textColor: css("--text-2"),
        },
        grid: {
          vertLines: { color: css("--chart-grid") },
          horzLines: { color: css("--chart-grid") },
        },
      }),
    );
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => {
      observer.disconnect();
      chart.remove();
    };
  }, [points]);
  if (!points.length)
    return <p className="text-ink-2">该区间没有可用历史数据，图表暂不展示。</p>;
  return (
    <section
      aria-label="共享时间轴：价格、账户、OI、费率及订单流"
      className="min-w-0 space-y-3"
    >
      <p className="text-sm text-ink-2">
        鼠标或触屏查看同一时刻；双指缩放。缺失数据断线。费率只在真实结算时点显示，不连续填充。
      </p>
      <div ref={host} className="w-full min-w-0" />
      <label className="block text-sm">
        键盘/触屏选择时点
        <input
          aria-label="图表共享时点"
          type="range"
          min={0}
          max={Math.max(0, points.length - 1)}
          value={Math.max(0, index)}
          onChange={(e) => setSelected(Number(e.target.value))}
          className="mt-2 w-full"
        />
      </label>
      {at && (
        <div
          aria-live="polite"
          className="rounded-lg bg-panel-2 p-3 text-sm leading-7"
        >
          <p>
            {new Date((at.t + 8 * 3600) * 1000)
              .toISOString()
              .replace("T", " ")
              .slice(0, 16)}{" "}
            北京（{new Date(at.t * 1000).toISOString().slice(11, 16)} UTC）·{" "}
            {LABELS[at.state]}
          </p>
          <p>
            BTC 永续收盘 {show(at.price)} USDT · OI {show(at.oi)} BTC
          </p>
          <p>
            全账户多头 {show(at.all, true)} / 大户账户多头{" "}
            {show(at.topAccount, true)} / 大户仓位多头{" "}
            {show(at.topPosition, true)}
          </p>
          <p>
            合约主动成交不平衡 {show(at.perp, true)} / 现货{" "}
            {show(at.spot, true)} · 来源 Binance，现货与永续分列
          </p>
        </div>
      )}
    </section>
  );
}
