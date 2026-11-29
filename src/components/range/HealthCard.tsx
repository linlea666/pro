"use client";

import type { RangeStateView } from "@/lib/range/view";
import { bj, pctPlain, QualityBadge, Row, type Mode } from "./range-ui";

/** 数据诊断：每种数据是不是真的有、到哪一刻、缺了什么 */
export function HealthCard({ state, mode }: { state: RangeStateView; mode: Mode }) {
  const q = state.quality;
  const fp = q.footprint;
  const feed = fp.feed;
  return (
    <details className="card p-4" open={mode === "pro"}>
      <summary className="cursor-pointer text-[15px] font-semibold">数据诊断</summary>
      <div className="mt-2 grid gap-x-8 md:grid-cols-2">
        <div>
          <Row k="逐笔足迹（价格分档）">
            <QualityBadge q={fp.status} />
          </Row>
          {fp.supported ? (
            <>
              <Row k="覆盖时段">
                {fp.first ? `${bj(fp.first, true)} – ${bj(fp.last != null ? fp.last + 300 : null, true)}` : "还没有"}
              </Row>
              <Row k="分档宽度">{fp.bucket} USDT</Row>
              <Row k="这个箱体有足迹的 K 线">{pctPlain(fp.boxCoverage)}</Row>
              <Row k="最近一根足迹 / K 线成交量">{fp.volMatch != null ? pctPlain(fp.volMatch, 2) : "—"}</Row>
              <Row k="实时采集">
                {!feed ? "没有运行" : feed.connected ? `已连接 · 最近消息 ${feed.lastMsgAt ? bj(Math.floor(feed.lastMsgAt / 1000)) : "—"}` : `断开${feed.lastError ? `（${feed.lastError}）` : ""}`}
              </Row>
              {mode === "pro" && feed && (
                <Row k="重连 / 补缺 / 未补上">
                  {feed.reconnects} / {feed.gapsFilled} / {feed.gapsOpen}
                </Row>
              )}
            </>
          ) : (
            <p className="py-1 text-[12px] text-ink-3">{state.scope.coin} 没有收逐笔成交（服务器资源有限，只收 BTC）。</p>
          )}
        </div>
        <div>
          <Row k="K 线主动买入量 tbv">
            <QualityBadge q={q.tbv.status} />
          </Row>
          <Row k="持仓量（每小时）">
            <QualityBadge q={q.oi.status} /> <span className="text-ink-3">{q.oi.last ? bj(q.oi.last) : ""}</span>
          </Row>
          <Row k="资金费率（已结算）">
            <QualityBadge q={q.funding.status} /> <span className="text-ink-3">{q.funding.last ? bj(q.funding.last) : ""}</span>
          </Row>
          <Row k="清算">
            <QualityBadge q={q.liquidations.status} />
          </Row>
          <Row k="订单簿深度">
            <QualityBadge q={q.orderbook.status} />
          </Row>
          {mode === "pro" && (
            <>
              <Row k="血统（参数 + 数据口径）">
                <code className="break-all text-[11px]">{state.lineage ?? "—"}</code>
              </Row>
              <Row k="后台落后">{state.behindBars ?? "—"} 根</Row>
            </>
          )}
        </div>
      </div>
      <p className="mt-2 text-[11px] leading-relaxed text-ink-3">
        足迹来自币安永续逐笔主动成交（aggTrades），按 5 分钟 × 固定价格档汇总，和同一根 K 线的成交量、主动买入量逐根对账（误差超过 3% 的根不用）。持仓量、资金费只在副图和研究里作诊断，不参与正式预警。
      </p>
    </details>
  );
}
