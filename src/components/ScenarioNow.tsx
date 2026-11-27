"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import type { ScenarioQuote } from "@/lib/scenario/quote";

const dollars = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 2 });
const time = (t: number) => new Date(t * 1000).toISOString().slice(0, 19).replace("T", " ") + " UTC";

interface Props {
  initial: ScenarioQuote | null;
  close: number | null;
  end: number;
  venue?: string;
  stage?: string;
  next: string;
  entry: number;
  serverNow: number;
  delayed: boolean;
  replay: boolean;
}

export function ScenarioNow({ initial, close, end, venue, stage, next, entry, serverNow, delayed, replay }: Props) {
  const router = useRouter();
  useEffect(() => {
    if (replay) return;
    let lastCheck = 0;
    const syncClose = () => {
      const sec = Math.floor(Date.now() / 1000);
      const expected = Math.floor((sec - 5) / 3600) * 3600;
      if (document.hidden || (end >= expected && !delayed) || sec - lastCheck < 20) return;
      lastCheck = sec;
      router.refresh();
    };
    const id = setInterval(syncClose, 10_000);
    document.addEventListener("visibilitychange", syncClose);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", syncClose); };
  }, [replay, router, end, delayed]);
  const [quote, setQuote] = useState(initial);
  const [now, setNow] = useState(serverNow);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (replay) return;
    let stopped = false, loading = false;
    const controller = new AbortController();
    const refresh = async () => {
      if (document.hidden || loading) return;
      loading = true;
      try {
        const r = await fetch("/api/scenarios/live", { cache: "no-store", signal: controller.signal });
        if (!r.ok) throw Error();
        const data: ScenarioQuote = await r.json();
        if (!stopped) { setQuote(data); setFailed(false); }
      } catch { if (!stopped) setFailed(true); }
      finally { loading = false; }
    };
    const tick = () => setNow(Math.floor(Date.now() / 1000));
    tick();
    void refresh();
    const poll = setInterval(refresh, 20_000);
    const timer = setInterval(tick, 1000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      stopped = true;
      controller.abort();
      clearInterval(timer);
      clearInterval(poll);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [replay]);
  const activeHour = Math.floor(now / 3600) * 3600;
  const fresh = !replay && quote && !quote.stored && !failed && now - quote.asOf < 90;
  const hour = fresh && quote?.hour?.start === activeHour ? quote.hour : null;
  const remaining = 3600 - (now - activeHour);
  const countdown = [Math.floor(remaining / 60), remaining % 60].map(n => String(n).padStart(2, "0")).join(":");
  const waiting = stage === "等待测试前高";
  const synced = !delayed && end === activeHour;
  let watch = next;
  if (!replay && synced && waiting && fresh && quote?.source === venue && hour) {
    watch = hour.high >= entry ? "本小时已碰到前高观察区，等待收盘确认形态。" :
      `离前高观察区下沿 ${dollars(entry)} 还差 ${dollars(entry - quote.price)} 美元。`;
  }
  return <section className="card overflow-hidden">
    <div className="grid gap-4 p-4 sm:grid-cols-2 sm:p-5">
      {!replay && <div>
        <h2 className="text-sm text-ink-2">{fresh ? "BTC 当前价格" : quote ? "BTC 最近报价 · 待更新" : "BTC 当前价格 · 等待行情"}</h2>
        <p className="mt-1 text-3xl font-semibold tabular-nums">{quote ? dollars(quote.price) : "—"} <span className="text-sm font-normal text-ink-3">美元</span></p>
        <p className="mt-1 text-xs text-ink-3">{quote ? `${quote.source} · ${time(quote.asOf)}` : "正在连接行情源"} · 每 20 秒刷新</p>
      </div>}
      <div>
        <h2 className="text-sm text-ink-2">{replay ? "回看时的小时收盘价" : end === activeHour ? "上一小时收盘价" : "最近确认的小时收盘价"}</h2>
        <p className="mt-1 text-2xl font-semibold tabular-nums">{close === null ? "—" : dollars(close)} <span className="text-sm font-normal text-ink-3">美元</span></p>
        <p className="mt-1 text-xs text-ink-3">{end ? `${venue} · ${time(end)} 收盘` : "等待完整小时线"}{!replay && end > 0 && !synced ? " · 数据待补齐" : ""}</p>
      </div>
    </div>
    <div className="space-y-2 border-t border-line bg-panel-2 p-4 sm:p-5">
      <h2 className="font-semibold">{replay ? "当时进度" : "现在盯什么"} · {stage ?? "等待完整行情"}</h2>
      <p className="text-sm leading-relaxed">{watch}</p>
      {!replay && <div className="space-y-1 text-sm text-ink-2">
        <p>距本小时收盘 <b className="tabular-nums">{countdown}</b></p>
        {hour ? <><p>本小时最低 {dollars(hour.low)}，最高 {dollars(hour.high)}。</p>
          <p>{hour.shapes.length ? `盘中暂见${hour.shapes.join("、")}，收盘前仍可能消失。` : "盘中尚未出现长上影或看跌吞没。"}正式提醒按预案所在阶段和小时收盘判断。</p></> :
          <p>等待本小时完整的盘中数据。</p>}
      </div>}
    </div>
  </section>;
}
