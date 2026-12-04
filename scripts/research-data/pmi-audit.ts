import fs from "node:fs";
import { createHash } from "node:crypto";
import { getDb } from "../../src/lib/server/db.ts";
import { dataHealth } from "../../src/lib/pmi/adapters.ts";
const d = getDb();
const date = (s: number | null) =>
  s == null ? null : new Date(s * 1000).toISOString();
const gapList = (times: number[], step: number) => {
  const out: { from: number; to: number; missing: number }[] = [];
  for (let i = 1; i < times.length; i++)
    if (times[i] - times[i - 1] > step)
      out.push({
        from: times[i - 1] + step,
        to: times[i] - step,
        missing: Math.floor((times[i] - times[i - 1]) / step) - 1,
      });
  return out;
};
const coverage = [];
for (const metric of [
  "allRatio",
  "topAccountRatio",
  "topPositionRatio",
  "oi",
  "oiUsd",
  "takerRatio",
]) {
  const rows = d
    .prepare(
      "SELECT observed_at t FROM pmi_metrics WHERE metric=? AND origin='archive' ORDER BY observed_at",
    )
    .all(metric) as { t: number }[];
  const times = rows.map((r) => r.t),
    gaps = gapList(times, 900),
    first = times[0] ?? null,
    last = times.at(-1) ?? null,
    expected = first != null && last != null ? (last - first) / 900 + 1 : 0;
  coverage.push({
    metric,
    first: date(first),
    last: date(last),
    n: times.length,
    expected,
    coverage: expected ? times.length / expected : 0,
    gaps,
  });
}
for (const source of ["binance-futures", "binance-spot"]) {
  const rows = d
    .prepare("SELECT t FROM pmi_bars WHERE source=? ORDER BY t")
    .all(source) as { t: number }[];
  const times = rows.map((r) => r.t);
  coverage.push({
    metric: source + "-1h",
    first: date(times[0] ?? null),
    last: date(times.at(-1) ?? null),
    n: times.length,
    expected: times.length ? (times.at(-1)! - times[0]) / 3600 + 1 : 0,
    coverage: times.length
      ? times.length / ((times.at(-1)! - times[0]) / 3600 + 1)
      : 0,
    gaps: gapList(times, 3600),
  });
}
const manifest = JSON.parse(
  fs.readFileSync("data/pmi-archives/manifest-all.json", "utf8"),
);
const failures = manifest.results.filter(
  (r: { status: string }) => r.status !== "ok",
);
const report = {
  generatedAt: new Date().toISOString(),
  scope: "本地真实公开归档；生产另有只读审计",
  dataVersion: createHash("sha256")
    .update(JSON.stringify(coverage))
    .digest("hex"),
  coverage,
  failures,
  health: dataHealth(),
  availability: "采样/收盘/结算+15min estimated；不是实际历史发布时间",
  rawArchiveManifestHash: createHash("sha256")
    .update(JSON.stringify(manifest))
    .digest("hex"),
  storage: d
    .prepare(
      "SELECT page_count*page_size bytes FROM pragma_page_count(),pragma_page_size()",
    )
    .get(),
};
fs.mkdirSync("docs/pmi/results", { recursive: true });
fs.writeFileSync(
  "docs/pmi/results/data-audit.json",
  JSON.stringify(report, null, 2),
);
fs.writeFileSync(
  "docs/PMI_DATA_AUDIT.md",
  `# BTC PMI 数据审计\n\n生成：${report.generatedAt}。数据版本：${report.dataVersion}。实际审计范围为本地归档，生产只读核查单独记录。\n\n|数据|首条 UTC|末条 UTC|有效条数|跨度内覆盖|缺口数|\n|---|---|---|---:|---:|---:|\n${coverage.map((c) => `|${c.metric}|${c.first}|${c.last}|${c.n}|${(c.coverage * 100).toFixed(3)}%|${c.gaps.length}|`).join("\n")}\n\n全部缺失区间、失败URL、校验摘要见 [data-audit.json](pmi/results/data-audit.json)。请求失败 ${failures.length} 个，未填零或插值。归档按表头解析，时点保持原值；数据库保存15m精确样本，原始ZIP保留5m全量。小时研究采用同源历史。\n\n历史 available_at 是估算延迟，所有严格实时结论受此限制。现货2025起微秒时间戳已归一秒；资金费归档包含每次真实结算周期。ETF没有可靠发布时间则排除精确回放。OI未复用旧整点回写结果。\n\n本地数据库 ${JSON.stringify(report.storage)}；只增加PMI表，不改变旧表及清理期限。原始ZIP由SHA256校验和ZIP CRC验证，可重试和断点续传。\n\n生产只读审计：部署目录20261130005057-77115202d7，服务active，schema14，数据库338MB，磁盘可用25GB。BTC永续1h 17534根；现货1h 2802根；OI44893根；资金费2190条。没有运行生产迁移或部署。最近日志可见旧采集器补缺及浏览器错误，未将这些当作PMI问题。\n\n本地fapi返回451；生产4类REST均200。2026-12-02逐字段96个15m重叠点：OI最大绝对差0 BTC；全账户ratio最大差0.00080064；大户账户0.00103965；大户持仓0.000048。账户比差异超出单纯ratio四位小数舍入，可能包含账户占比舍入，原因尚未完全证实；不覆盖任一来源、不宣称逐值相等。需要持续对账及修订追踪。\n\n数据语义参考：[Binance USDⓈ-M官方文档](https://developers.binance.com/en/docs/catalog/core-trading-derivatives-trading-usd-s-m-futures/api/rest-api/market-data)、[官方归档说明](https://github.com/binance/binance-public-data)。账户是净多/净空账户数量，大户按保证金余额前20%定义；不能反推散户净资金。\n`,
);
console.log(
  JSON.stringify(
    {
      coverage: coverage.map(({ gaps, ...r }) => ({ ...r, gaps: gaps.length })),
      failures: failures.length,
      storage: report.storage,
    },
    null,
    2,
  ),
);
