"use client";

import { useEffect, useState } from "react";
import { Tile, fmtTime } from "./ui";

interface Row {
  key: string;
  status: string;
  updated_at: number;
  detail: string;
}
interface Data {
  version: string;
  researchVersion: string;
  enabled: boolean;
  archiveEnabled: boolean;
  health: {
    metrics: { metric: string; origin: string; first: number; last: number; n: number }[];
    bars: { source: string; first: number; last: number; n: number }[];
    funding: { first: number; last: number; n: number };
    failures: Row[];
    revisions: number;
  };
  states: {
    version: string;
    rows: number;
    latestAsOf: number | null;
    jobAt: number | null;
    ageSec: number | null;
    behindHours: number | null;
    dataRevision: string | null;
    currentRevision: string;
    keepDays: number;
    engineDays: number;
  };
  storage: { name: string; bytes: number }[] | null;
  sync: Row[];
  reports: { id: string; created_at: number }[];
  events: { n: number; last: number | null };
}

const METRIC: Record<string, string> = {
  allRatio: "全账户多空比",
  topAccountRatio: "大户账户多空比",
  topPositionRatio: "大户持仓多空比",
  oi: "未平仓数量",
  oiUsd: "未平仓名义价值",
  takerRatio: "主动成交多空比",
};
const sec = (t: number | null | undefined) => (t == null ? "—" : fmtTime(t * 1000));
const mb = (b: number) => `${(b / 1048576).toFixed(1)} MB`;

export function PmiPanel() {
  const [d, setD] = useState<Data | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    const load = () =>
      fetch("/api/admin/pmi")
        .then(async (r) => {
          const b = await r.json();
          if (!r.ok) throw new Error(b.error);
          setD(b);
          setErr(null);
        })
        .catch((e) => setErr(e.message));
    load();
    const id = setInterval(load, 60_000);
    return () => clearInterval(id);
  }, []);

  if (err) return <div className="card p-6 text-sm text-down">{err}</div>;
  if (!d) return <div className="card h-64 animate-pulse" />;

  const total = d.storage?.reduce((s, x) => s + x.bytes, 0) ?? null;
  const stale = d.states.behindHours != null && d.states.behindHours > 1;

  return (
    <div className="space-y-4">
      <div className="flex items-baseline gap-3">
        <h1 className="text-xl font-semibold">合约博弈（PMI）</h1>
        <span className="text-xs text-ink-3">只读 · 每 60 秒刷新 · 仅 BTCUSDT</span>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile
          label="实时采集"
          value={d.enabled ? "● 已开启" : "○ 未开启"}
          tone={d.enabled ? "up" : "warn"}
          sub={`归档回补${d.archiveEnabled ? "已开启" : "未开启"} · 规则 ${d.version}`}
        />
        <Tile
          label="每小时状态"
          value={`${d.states.rows} 行`}
          tone={stale ? "warn" : undefined}
          sub={`最新时点 ${sec(d.states.latestAsOf)} · 落后 ${d.states.behindHours ?? "—"} 小时`}
        />
        <Tile
          label="最近一次状态计算"
          value={d.states.ageSec == null ? "未运行" : `${Math.round(d.states.ageSec / 60)} 分钟前`}
          sub={`引擎窗口 ${d.states.engineDays} 天 · 保留 ${d.states.keepDays} 天`}
        />
        <Tile
          label="研究报告"
          value={d.reports.length ? d.reports[0].id : "未导入"}
          tone={d.reports.length ? undefined : "warn"}
          sub={`页面读取 ${d.researchVersion} · 状态事件 ${d.events.n} 条`}
        />
      </div>

      <section className="card p-4">
        <h2 className="mb-3 text-[15px] font-semibold">原始数据覆盖</h2>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-[13px]">
            <thead className="text-left text-xs text-ink-3">
              <tr>
                <th className="pb-2 font-normal">指标</th>
                <th className="pb-2 font-normal">来源</th>
                <th className="pb-2 font-normal">条数</th>
                <th className="pb-2 font-normal">最早</th>
                <th className="pb-2 font-normal">最新</th>
              </tr>
            </thead>
            <tbody className="num">
              {d.health.metrics.map((m) => (
                <tr key={`${m.metric}-${m.origin}`} className="border-t border-line">
                  <td className="py-2">{METRIC[m.metric] ?? m.metric}</td>
                  <td className="py-2">{m.origin === "archive" ? "归档" : "实时接口"}</td>
                  <td className="py-2">{m.n.toLocaleString()}</td>
                  <td className="py-2">{sec(m.first)}</td>
                  <td className="py-2">{sec(m.last)}</td>
                </tr>
              ))}
              {d.health.bars.map((b) => (
                <tr key={b.source} className="border-t border-line">
                  <td className="py-2">{b.source === "binance-spot" ? "现货小时 K 线" : "永续小时 K 线"}</td>
                  <td className="py-2">—</td>
                  <td className="py-2">{b.n.toLocaleString()}</td>
                  <td className="py-2">{sec(b.first)}</td>
                  <td className="py-2">{sec(b.last)}</td>
                </tr>
              ))}
              <tr className="border-t border-line">
                <td className="py-2">已结算资金费率</td>
                <td className="py-2">—</td>
                <td className="py-2">{d.health.funding.n.toLocaleString()}</td>
                <td className="py-2">{sec(d.health.funding.first)}</td>
                <td className="py-2">{sec(d.health.funding.last)}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p className="mt-3 text-xs text-ink-3">修订记录 {d.health.revisions} 条（同一观测的两个来源不一致时留痕）</p>
      </section>

      <section className="card p-4">
        <h2 className="mb-3 text-[15px] font-semibold">同步状态与失败</h2>
        {d.sync.length === 0 ? (
          <p className="text-sm text-ink-3">还没有同步记录。</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-[13px]">
              <thead className="text-left text-xs text-ink-3">
                <tr>
                  <th className="pb-2 font-normal">项目</th>
                  <th className="pb-2 font-normal">状态</th>
                  <th className="pb-2 font-normal">最后更新</th>
                  <th className="pb-2 font-normal">详情</th>
                </tr>
              </thead>
              <tbody className="num">
                {d.sync.map((x) => (
                  <tr key={x.key} className="border-t border-line align-top">
                    <td className="py-2">{x.key}</td>
                    <td className="py-2" style={{ color: x.status === "ok" ? undefined : "var(--warn)" }}>
                      {x.status}
                    </td>
                    <td className="py-2">{sec(x.updated_at)}</td>
                    <td className="max-w-[320px] break-all py-2 text-xs text-ink-3">{x.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card p-4">
        <h2 className="mb-3 text-[15px] font-semibold">存储占用</h2>
        {!d.storage ? (
          <p className="text-sm text-ink-3">这个 SQLite 版本没有 dbstat，无法按表统计。</p>
        ) : (
          <>
            <p className="mb-2 text-sm">PMI 自己的表合计 {mb(total ?? 0)}</p>
            <ul className="space-y-1 text-[13px] text-ink-2">
              {d.storage.map((s) => (
                <li key={s.name} className="flex justify-between gap-4">
                  <span>{s.name}</span>
                  <span className="num">{mb(s.bytes)}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
    </div>
  );
}
