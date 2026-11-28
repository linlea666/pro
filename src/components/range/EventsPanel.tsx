"use client";

import { useEffect, useState } from "react";
import type { RangeStateView } from "@/lib/range/view";
import type { StoredEvent } from "@/lib/range/live";
import type { RangeSnap } from "@/lib/range/engine";
import { bj, DirTag, EVENT_GROUPS, EVENT_NAME, pctPlain, px, Row, score, type Mode } from "./range-ui";

/** 底部事件表：追加式，发出后不改；点一行看那根收盘时冻结的快照 */
export function EventsPanel({ coin, tf, state, mode, onPick, picked }: { coin: string; tf: string; state: RangeStateView; mode: Mode; onPick: (e: StoredEvent | null) => void; picked: StoredEvent | null }) {
  const [group, setGroup] = useState("box");
  const [rows, setRows] = useState<StoredEvent[] | null>(null);
  const [more, setMore] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [snap, setSnap] = useState<RangeSnap | null>(null);
  const types = EVENT_GROUPS.find((g) => g.id === group)!.types.join(",");

  const load = (before?: number) =>
    fetch(`/api/indicators/range/events?coin=${coin}&tf=${tf}&limit=30${types ? `&types=${types}` : ""}${before ? `&before=${before}` : ""}`)
      .then((r) => r.json())
      .then((b: { events?: StoredEvent[]; error?: string }) => {
        if (b.error) throw new Error(b.error);
        const ev = b.events ?? [];
        setRows((cur) => (before && cur ? [...cur, ...ev] : ev));
        setMore(ev.length === 30);
        setErr(null);
      })
      .catch((e) => setErr((e as Error).message));

  useEffect(() => {
    setRows(null);
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coin, tf, group, state.lastConfirmedBar]);

  useEffect(() => {
    setSnap(null);
    if (!picked) return;
    fetch(`/api/indicators/range/events?coin=${coin}&tf=${tf}&snapshotAt=${picked.t}`)
      .then((r) => r.json())
      .then((b: { snapshot?: RangeSnap | null }) => setSnap(b.snapshot ?? null))
      .catch(() => setSnap(null));
  }, [picked, coin, tf]);

  const filtered = (rows ?? []).filter((e) => mode === "pro" || !e.model || e.model === (state.confirmed?.j0.data ? "J0" : "J0t") || !e.type.startsWith("warn"));

  return (
    <div className="card p-4">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h2 className="text-[15px] font-semibold">历史事件</h2>
        <div className="flex flex-wrap gap-1 text-[12px]">
          {EVENT_GROUPS.map((g) => (
            <button key={g.id} onClick={() => setGroup(g.id)} aria-pressed={group === g.id} className={`rounded-full border px-2.5 py-0.5 ${group === g.id ? "border-ink text-ink" : "border-line text-ink-3"}`}>
              {g.name}
            </button>
          ))}
        </div>
        <a className="ml-auto text-[12px] text-accent hover:underline" href={`/api/indicators/range/events?coin=${coin}&tf=${tf}&format=csv${types ? `&types=${types}` : ""}`}>
          导出 CSV（最近 5000 条）
        </a>
      </div>
      {err && <p className="text-[12px] text-down">事件读取失败：{err}</p>}
      {!rows && !err && <div className="h-24 animate-pulse rounded bg-panel-2" />}
      {rows && filtered.length === 0 && <p className="py-4 text-center text-[13px] text-ink-3">这一类还没有事件。</p>}
      {filtered.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-[12px]">
            <thead className="text-left text-ink-3">
              <tr className="border-b border-line">
                <th className="py-1 pr-2 font-normal">收盘（北京时间）</th>
                <th className="py-1 pr-2 font-normal">事件</th>
                <th className="py-1 pr-2 font-normal">方向</th>
                <th className="py-1 pr-2 font-normal">收盘价</th>
                <th className="py-1 pr-2 font-normal">箱体</th>
                <th className="py-1 pr-2 font-normal">依据</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((e) => (
                <tr key={`${e.boxId}:${e.seq}`} onClick={() => onPick(picked?.t === e.t && picked.seq === e.seq ? null : e)} className={`cursor-pointer border-b border-line/50 hover:bg-panel-2 ${picked?.t === e.t && picked.seq === e.seq ? "bg-panel-2" : ""}`}>
                  <td className="py-1 pr-2 num">{bj(e.t + tfSec(tf), true)}</td>
                  <td className="py-1 pr-2">
                    {EVENT_NAME[e.type]}
                    {e.model && <span className="ml-1 text-ink-3">{e.model}</span>}
                  </td>
                  <td className="py-1 pr-2">{e.dir ? <DirTag dir={e.dir} /> : "—"}</td>
                  <td className="py-1 pr-2 num">{px(e.price)}</td>
                  <td className="py-1 pr-2 num text-ink-3">{bj(e.boxId)}</td>
                  <td className="py-1 pr-2 text-ink-3">{basis(e)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {rows && more && filtered.length > 0 && (
        <button className="mt-2 text-[12px] text-accent hover:underline" onClick={() => load(rows[rows.length - 1].t)}>
          更早的
        </button>
      )}
      {picked && (
        <div className="mt-3 rounded-lg border border-line p-3">
          <div className="mb-1 text-[13px] font-medium">
            {bj(picked.t + tfSec(tf), true)} 收盘时的快照（冻结，不随后来的数据改）
          </div>
          {!snap && <p className="text-[12px] text-ink-3">读取中…</p>}
          {snap && (
            <div className="grid gap-x-6 sm:grid-cols-2">
              <Row k="箱体">{snap.hi != null ? `${px(snap.lo)} – ${px(snap.hi)}` : "无"}</Row>
              <Row k="位置">{snap.active ? `${snap.zone} · ${pctPlain(snap.locationPct)}` : "—"}</Row>
              <Row k="J0 / J0t 阶段">
                {snap.j0.stage} / {snap.j0t.stage}
              </Row>
              <Row k="蓄势 J0 / J0t">
                {score(snap.j0.score)} / {score(snap.j0t.score)}
              </Row>
              <Row k="足迹 POC">{px(snap.poc)}</Row>
              <Row k="足迹覆盖 / tbv 覆盖">
                {pctPlain(snap.coverage)} / {pctPlain(snap.tbCoverage)}
              </Row>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const tfSec = (tf: string) => ({ "1h": 3600, "4h": 14400, "1d": 86400 })[tf] ?? 0;

function basis(e: StoredEvent): string {
  const d = e.data;
  if (e.type === "box_formed") return `${px(d.lo as number)} – ${px(d.hi as number)}，振幅 ${pctPlain(d.width as number, 2)}`;
  if (e.type === "warn_up" || e.type === "warn_down") return `蓄势 ${Math.round(Number(d.score))} 分，有效 ${d.forecastN} 根`;
  if (e.type === "warn_hit" || e.type === "warn_wrong") return `预警后第 ${d.lead} 根收盘越界`;
  if (e.type === "warn_timeout") return "有效期内没有收盘越界";
  if (e.type === "warn_cancel") return d.blocked ? "风险过滤触发" : "方向变了";
  if (e.type === "break_up" || e.type === "break_down") return `旧边界 ${px(e.type === "break_up" ? (d.hi as number) : (d.lo as number))}`;
  if (e.type === "retest" || e.type === "follow_invalid" || e.type === "buffer_confirmed") return `旧边界 ${px(d.level as number)}`;
  return "";
}
