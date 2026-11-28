"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { PriceChart, type Band, type MarkerSpec, type PriceLineSpec, type ProfileSpec, type Segment, type SubPane } from "@/components/PriceChart";
import type { Candle, Timeframe } from "@/lib/types";
import type { RangeSeriesView, RangeStateView } from "@/lib/range/view";
import type { StoredEvent } from "@/lib/range/live";
import { track } from "../track";
import { ReadCard } from "./ReadCard";
import { EventsPanel } from "./EventsPanel";
import { HealthCard } from "./HealthCard";
import { ResearchTab } from "./ResearchTab";
import { bj, cssVar, QualityBadge, Toggle, type Mode } from "./range-ui";

const COINS = ["BTC", "ETH"];
const TFS: [Timeframe, string][] = [
  ["1h", "1 小时"],
  ["4h", "4 小时"],
  ["1d", "日线"],
];
const REFRESH_MS = 15_000;
const TF_SEC: Record<string, number> = { "1h": 3600, "4h": 14400, "1d": 86400 };

type Layer = "box" | "poc" | "cloud" | "marks" | "ref" | "formation";
type PaneKey = "tdelta" | "fdelta" | "cvd" | "oi" | "funding";
const LAYERS: [Layer, string][] = [
  ["box", "箱体"],
  ["poc", "POC / 价值区"],
  ["cloud", "成交量云"],
  ["marks", "事件标记"],
  ["ref", "参考位"],
  ["formation", "形成期（事后边界）"],
];
const PANES: [PaneKey, string][] = [
  ["tdelta", "主动买卖净量（K 线 tbv）"],
  ["fdelta", "足迹净量（逐笔）"],
  ["cvd", "CVD（tbv 累计）"],
  ["oi", "持仓量"],
  ["funding", "资金费率"],
];

const save = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {}
};

function useCountdown(target: number | null) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  if (target == null) return "—";
  const s = Math.max(0, Math.round(target - now / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? `${h} 小时 ${m} 分` : `${m} 分 ${String(x).padStart(2, "0")} 秒`;
}

/** 震荡智能页面：所有数字来自后台算好的结果（/api/indicators/range/*），页面不另算引擎 */
export function RangeView() {
  const [coin, setCoin] = useState("BTC");
  const [tf, setTf] = useState<Timeframe>("4h");
  const [mode, setMode] = useState<Mode>("beginner");
  const [state, setState] = useState<RangeStateView | null>(null);
  const [series, setSeries] = useState<RangeSeriesView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [layers, setLayers] = useState<Set<Layer>>(new Set(["box", "poc", "cloud", "marks", "ref"]));
  const [panes, setPanes] = useState<Set<PaneKey>>(new Set());
  const [picked, setPicked] = useState<StoredEvent | null>(null);
  const scopeRef = useRef(`${coin}|${tf}`);
  scopeRef.current = `${coin}|${tf}`;

  useEffect(() => {
    try {
      const q = new URLSearchParams(location.search);
      const c = q.get("coin")?.toUpperCase() ?? localStorage.getItem("sl-range-coin");
      if (c && COINS.includes(c)) setCoin(c);
      const t = q.get("tf") ?? localStorage.getItem("sl-range-tf");
      if (t && TF_SEC[t]) setTf(t as Timeframe);
      const m = q.get("mode") ?? localStorage.getItem("sl-mode");
      if (m === "pro" || m === "beginner" || m === "research") setMode(m);
      const p = localStorage.getItem("sl-range-panes");
      if (p) setPanes(new Set(p.split(",").filter(Boolean) as PaneKey[]));
    } catch {}
    track("view_range", "range");
    const on = () => setOffline(!navigator.onLine);
    window.addEventListener("online", on);
    window.addEventListener("offline", on);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", on);
    };
  }, []);

  // 状态：每 15 秒（页面在前台时）；换币或周期时取消旧请求，晚到的旧响应按 scope 丢弃
  useEffect(() => {
    const ctrl = new AbortController();
    const scope = `${coin}|${tf}`;
    setState(null);
    setSeries(null);
    setError(null);
    const get = () =>
      fetch(`/api/indicators/range/state?coin=${coin}&tf=${tf}`, { signal: ctrl.signal })
        .then(async (r) => {
          const b = await r.json().catch(() => null);
          if (!r.ok || !b || b.error) throw new Error(b?.error || "状态暂时无法加载");
          return b as RangeStateView;
        })
        .then((b) => {
          if (scopeRef.current !== scope || b.scope.coin !== coin || b.scope.interval !== tf) return;
          setState(b);
          setError(null);
        })
        .catch((e) => {
          if ((e as Error).name !== "AbortError") setError((e as Error).message || "加载失败");
        });
    get();
    const id = setInterval(() => document.visibilityState === "visible" && get(), REFRESH_MS);
    return () => {
      ctrl.abort();
      clearInterval(id);
    };
  }, [coin, tf]);

  // 图表：换 scope 或出现新的已确认 K 线时重取
  const lastBar = state?.lastConfirmedBar ?? null;
  useEffect(() => {
    if (!state) return;
    const ctrl = new AbortController();
    const scope = `${coin}|${tf}`;
    fetch(`/api/indicators/range/series?coin=${coin}&tf=${tf}&limit=400`, { signal: ctrl.signal })
      .then(async (r) => {
        const b = await r.json().catch(() => null);
        if (!r.ok || !b || b.error) throw new Error(b?.error || "图表暂时无法加载");
        return b as RangeSeriesView;
      })
      .then((b) => scopeRef.current === scope && b.coin === coin && b.tf === tf && setSeries(b))
      .catch((e) => (e as Error).name !== "AbortError" && setError((e as Error).message));
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coin, tf, lastBar, !!state]);

  const countdown = useCountdown(state?.nextClose ?? null);
  const chart = useChart(series, state, layers, panes, mode);

  const toggle = <T,>(set: Set<T>, k: T) => {
    const next = new Set(set);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    return next;
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="min-w-0">
          <div className="text-[12px] text-ink-3">
            <Link href="/indicators" className="hover:text-ink">量化指标</Link> / 震荡智能
          </div>
          <h1 className="text-2xl font-semibold">震荡智能：现在是不是在箱体里，哪边先破</h1>
          <p className="mt-1 text-[12px] leading-relaxed text-ink-3">
            ATR 箱体 + 真实主动成交（逐笔足迹 / K 线主动买入量）的突破预判研究。只用已收盘 K 线，预警冻结后不改。历史上没有证明优势，不构成开仓信号。
          </p>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Toggle label="币种" value={coin} options={COINS.map((c) => [c, c] as [string, string])} onChange={(c) => (setCoin(c), save("sl-range-coin", c))} />
          <Toggle label="周期" value={tf} options={TFS} onChange={(t) => (setTf(t), save("sl-range-tf", t))} />
          <Toggle
            label="模式"
            value={mode}
            options={[
              ["beginner", "新手"],
              ["pro", "专业"],
              ["research", "研究"],
            ]}
            onChange={(m) => (setMode(m), m !== "research" && save("sl-mode", m))}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-line bg-panel px-3 py-2 text-[12px] text-ink-3">
        <span>来源：<b className="text-ink-2">币安 USDⓈ-M 永续 · 单所</b></span>
        <span title="聚合多交易所和现货还没接入">聚合 / 现货：未接入</span>
        {state && (
          <>
            <span>
              算法 v{state.algorithmVersion} · 参数 <code className="text-ink-2">{state.configHash}</code>
            </span>
            <QualityBadge q={state.quality.status} label="数据" />
            <span>最后确认收盘：<b className="text-ink-2 num">{state.lastConfirmedBar != null ? bj(state.lastConfirmedBar + TF_SEC[tf]) : "—"}</b>（北京时间）</span>
            <span>下一根收盘：<b className="text-ink-2 num">{countdown}</b></span>
            <span className={`rounded-full px-2 py-0.5 ${state.enabled && !offline ? "bg-up-soft text-up" : "bg-panel-2 text-ink-3"}`}>{offline ? "网络断开" : state.enabled ? "实时" : "后台未开启"}</span>
          </>
        )}
      </div>

      {offline && <p className="rounded-lg bg-warn-soft px-3 py-2 text-[12px] text-ink">网络断开了：下面是断开前的数据，恢复后会自动刷新。</p>}
      {error && state && <p className="rounded-lg bg-warn-soft px-3 py-2 text-[12px] text-ink">刷新失败（{error}），下面是上一次的数据。</p>}
      {error && !state && <div className="card p-6 text-center text-sm text-ink-2">{error}</div>}
      {!state && !error && <div className="card h-96 animate-pulse" />}

      {state && mode === "research" && <ResearchTab coin={coin} tf={tf} state={state} />}

      {state && mode !== "research" && (
        <>
          {state.quality.notes.length > 0 && (
            <ul className="space-y-1 rounded-lg bg-panel-2 px-3 py-2 text-[12px] text-ink-2">
              {state.quality.notes.map((n) => (
                <li key={n}>· {n}</li>
              ))}
            </ul>
          )}
          <div className="grid gap-4 lg:grid-cols-3">
            <div className="card min-w-0 p-3 lg:col-span-2">
              <div className="mb-2 flex flex-wrap gap-1.5 text-[12px]">
                {LAYERS.filter(([k]) => mode === "pro" || k !== "formation").map(([k, name]) => (
                  <button key={k} onClick={() => setLayers(toggle(layers, k))} aria-pressed={layers.has(k)} className={`rounded-full border px-2.5 py-0.5 ${layers.has(k) ? "border-ink text-ink" : "border-line text-ink-3"}`}>
                    {layers.has(k) ? "✓ " : ""}
                    {name}
                  </button>
                ))}
              </div>
              {!series && <div className="h-[440px] animate-pulse rounded-lg bg-panel-2" />}
              {series && series.bars.length === 0 && <div className="flex h-[300px] items-center justify-center text-sm text-ink-3">还没有这个周期的 K 线数据。</div>}
              {series && series.bars.length > 0 && chart && (
                <PriceChart candles={chart.candles} bands={chart.bands} segments={chart.segments} markers={chart.markers} priceLines={chart.priceLines} profiles={chart.profiles} panes={chart.panes} initialBars={tf === "1d" ? 160 : 200} />
              )}
              <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[12px]">
                <span className="text-ink-3">副图：</span>
                {PANES.map(([k, name]) => (
                  <button
                    key={k}
                    onClick={() => {
                      const next = toggle(panes, k);
                      setPanes(next);
                      save("sl-range-panes", [...next].join(","));
                    }}
                    aria-pressed={panes.has(k)}
                    className={`rounded-full border px-2.5 py-0.5 ${panes.has(k) ? "border-ink text-ink" : "border-line text-ink-3"}`}
                  >
                    {panes.has(k) ? "✓ " : ""}
                    {name}
                  </button>
                ))}
              </div>
              {chart?.paneNotes.length ? <p className="mt-1 text-[11px] text-ink-3">{chart.paneNotes.join(" ")}</p> : null}
              <p className="mt-2 text-[11px] leading-relaxed text-ink-3">
                箱体从成箱那根收盘开始画（成箱之前那段边界是事后才知道的，专业模式可打开“形成期”看）。正在走的那根只显示，不参与计算；盘中越过边界要等收盘才算。
              </p>
            </div>
            <ReadCard state={state} mode={mode} />
          </div>
          <EventsPanel coin={coin} tf={tf} state={state} mode={mode} onPick={setPicked} picked={picked} />
          <HealthCard state={state} mode={mode} />
        </>
      )}
    </div>
  );
}

const hexA = (hex: string, a: string) => (hex.startsWith("#") && hex.length === 7 ? `${hex}${a}` : hex);

function useChart(series: RangeSeriesView | null, state: RangeStateView | null, layers: Set<Layer>, panes: Set<PaneKey>, mode: Mode) {
  return useMemo(() => {
    if (!series || !series.bars.length || !state) return null;
    const up = cssVar("--up") || "#199e70", down = cssVar("--down") || "#e66767", warn = cssVar("--warn") || "#e0a400", ink3 = cssVar("--text-3") || "#7d8896", accent = cssVar("--accent") || "#3987e5";
    const candles: Candle[] = series.bars.map(({ t, o, h, l, c, v }) => ({ t, o, h, l, c, v }));
    const lastT = candles[candles.length - 1].t;
    const f = state.live.forming;
    if (f && f.t > lastT) candles.push({ t: f.t, o: f.o, h: f.h, l: f.l, c: f.c, v: f.v });
    const endT = candles[candles.length - 1].t;
    const bands: Band[] = [], segments: Segment[] = [], markers: MarkerSpec[] = [], priceLines: PriceLineSpec[] = [], profiles: ProfileSpec[] = [];
    const firstT = candles[0].t;
    const shown = series.boxes.slice(-18);
    for (const b of shown) {
      const from = Math.max(firstT, layers.has("formation") ? b.startT : b.boxId);
      const to = b.endT ?? endT;
      if (to < firstT) continue;
      const mid = (b.hi + b.lo) / 2;
      if (layers.has("box")) {
        bands.push({ lo: mid, hi: b.hi, color: hexA(up, "1c"), from, to }, { lo: b.lo, hi: mid, color: hexA(down, "1c"), from, to });
        segments.push({ points: [{ t: from, v: b.hi }, { t: to, v: b.hi }], color: up, width: 1 }, { points: [{ t: from, v: b.lo }, { t: to, v: b.lo }], color: down, width: 1 }, { points: [{ t: from, v: mid }, { t: to, v: mid }], color: ink3, width: 1, dashed: true });
        if (layers.has("formation") && b.startT < b.boxId) segments.push({ points: [{ t: Math.max(firstT, b.startT), v: b.hi }, { t: b.boxId, v: b.hi }], color: ink3, width: 1, dashed: true });
      }
      if (layers.has("poc") && b.poc != null) {
        segments.push({ points: [{ t: from, v: b.poc }, { t: to, v: b.poc }], color: warn, width: 1, dashed: true });
        if (mode === "pro" && b.vaLow != null && b.vaHigh != null)
          segments.push({ points: [{ t: from, v: b.vaHigh }, { t: to, v: b.vaHigh }], color: hexA(warn, "88"), width: 1, dashed: true }, { points: [{ t: from, v: b.vaLow }, { t: to, v: b.vaLow }], color: hexA(warn, "88"), width: 1, dashed: true });
      }
      if (layers.has("cloud") && b.bins && b.binDeltas && b.boxId >= firstT) {
        const colors = b.bins.map((q, j) => {
          const local = q > 0 ? (100 * b.binDeltas![j]) / q : 0;
          return Math.abs(local) <= state.rules.neutral ? hexA(warn, "66") : local > 0 ? hexA(up, "66") : hexA(down, "66");
        });
        profiles.push({ t0: from, t1: to, lo: b.lo, hi: b.hi, bins: b.bins, colors, share: 0.3 });
      }
    }
    const snap = state.confirmed;
    if (layers.has("ref") && snap && !snap.active && snap.ref) {
      const r = snap.ref;
      if (r.res != null) priceLines.push({ price: r.res, color: up, title: "参考压力" });
      if (r.sup != null) priceLines.push({ price: r.sup, color: down, title: "参考支撑" });
      if (mode === "pro" && r.res2 != null) priceLines.push({ price: r.res2, color: hexA(up, "99"), title: "次级参考压力" });
      if (mode === "pro" && r.sup2 != null) priceLines.push({ price: r.sup2, color: hexA(down, "99"), title: "次级参考支撑" });
    }
    if (layers.has("marks")) {
      const keep = new Set(["box_formed", "warn_up", "warn_down", "break_up", "break_down", "sweep_up", "sweep_down", "double_sweep", "retest", "follow_invalid", ...(mode === "pro" ? ["absorb_sell", "absorb_buy", "warn_cancel"] : [])]);
      const recent = series.events.filter((e) => keep.has(e.type) && e.t >= firstT);
      const primaryModel = snap?.j0.data ? "J0" : "J0t";
      for (const e of recent) {
        if ((e.type === "warn_up" || e.type === "warn_down" || e.type === "warn_cancel") && e.model !== primaryModel && mode !== "pro") continue;
        const tag = e.model === "J0t" ? "t" : "";
        const m: Record<string, Omit<MarkerSpec, "t">> = {
          box_formed: { position: "belowBar", color: warn, text: "成箱", shape: "circle" },
          warn_up: { position: "belowBar", color: up, text: `预警↑${tag}`, shape: "arrowUp", size: 1 },
          warn_down: { position: "aboveBar", color: down, text: `预警↓${tag}`, shape: "arrowDown", size: 1 },
          warn_cancel: { position: "aboveBar", color: ink3, text: `取消观察${tag}`, shape: "square" },
          break_up: { position: "belowBar", color: up, text: "上破", shape: "arrowUp" },
          break_down: { position: "aboveBar", color: down, text: "下破", shape: "arrowDown" },
          sweep_up: { position: "aboveBar", color: hexA(down, "aa"), text: "上扫", shape: "circle" },
          sweep_down: { position: "belowBar", color: hexA(up, "aa"), text: "下扫", shape: "circle" },
          double_sweep: { position: "aboveBar", color: warn, text: "双扫", shape: "circle" },
          retest: { position: "belowBar", color: warn, text: "回踩", shape: "square" },
          follow_invalid: { position: "aboveBar", color: warn, text: "失效", shape: "square" },
          absorb_sell: { position: "aboveBar", color: down, text: "疑似吸收", shape: "circle" },
          absorb_buy: { position: "belowBar", color: up, text: "疑似吸收", shape: "circle" },
        };
        if (m[e.type]) markers.push({ t: e.t, ...m[e.type] });
      }
    }
    // 副图（和主图对齐，按根；没有数据的根留空，不填 0）
    const sub: SubPane[] = [];
    const notes: string[] = [];
    const bars = series.bars;
    const pad = <T,>(xs: (T | null)[]) => (candles.length > bars.length ? [...xs, null] : xs);
    const padC = (xs: (string | undefined)[]) => (candles.length > bars.length ? [...xs, undefined] : xs);
    if (panes.has("tdelta")) sub.push({ title: "主动买卖净量 tbv", kind: "histogram", data: pad(bars.map((b) => b.tDelta)), colors: padC(bars.map((b) => (b.tDelta == null ? undefined : b.tDelta >= 0 ? hexA(up, "aa") : hexA(down, "aa")))), height: 100 });
    if (panes.has("fdelta")) {
      const n = bars.filter((b) => b.fDelta != null).length;
      if (!n) notes.push("足迹净量：这段时间没有完整的逐笔足迹（只有 BTC 收逐笔，服务器上保留最近约 120 天）。");
      sub.push({ title: "足迹净量（逐笔）", kind: "histogram", data: pad(bars.map((b) => b.fDelta)), colors: padC(bars.map((b) => (b.fDelta == null ? undefined : b.fDelta >= 0 ? hexA(up, "aa") : hexA(down, "aa")))), height: 100 });
    }
    if (panes.has("cvd")) {
      let acc = 0;
      sub.push({ title: "CVD（tbv 累计，从图左边起）", kind: "line", data: pad(bars.map((b) => (b.tDelta == null ? null : (acc += b.tDelta)))), color: accent, height: 100 });
    }
    if (panes.has("oi")) {
      if (!bars.some((b) => b.oi != null)) notes.push("持仓量：这段时间没有每小时持仓量（缺数，不填 0）。");
      sub.push({ title: "持仓量（币）", kind: "line", data: pad(bars.map((b) => b.oi)), color: accent, height: 100 });
    }
    if (panes.has("funding")) {
      if (!bars.some((b) => b.funding != null)) notes.push("资金费率：这段时间没有已结算的资金费（缺数）。");
      sub.push({ title: "资金费率 %（已结算，收盘时可见的最近一期）", kind: "histogram", data: pad(bars.map((b) => (b.funding == null ? null : b.funding * 100))), color: warn, height: 90 });
    }
    return { candles, bands, segments, markers, priceLines, profiles, panes: sub, paneNotes: notes };
  }, [series, state, layers, panes, mode]);
}
