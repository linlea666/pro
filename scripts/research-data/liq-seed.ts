/**
 * 给清算地图建一个本地测试库（云端容器连不上 fapi.binance.com）：从公开归档下载最近几天 BTC / ETH 的
 * 5 分钟永续 K 线（含主动买入量）和每日 metrics 里的 5 分钟持仓量。
 *
 *   node --experimental-strip-types scripts/research-data/liq-seed.ts <dataDir> [--days 10] [--end 2026-12-18]
 *
 * 然后用 `DATA_DIR=<dataDir> node --experimental-strip-types scripts/cli.ts liq --at "2026-12-18 23:55"` 看结果。
 * 不要在这个库上起网站：每日清理会按保留期限删数据。
 */
export {};

const dir = process.argv[2];
if (!dir || dir.startsWith("--")) {
  console.log("usage: node --experimental-strip-types scripts/research-data/liq-seed.ts <dataDir> [--days 10] [--end YYYY-MM-DD]");
  process.exit(1);
}
process.env.DATA_DIR = dir;
process.env.LOG_LEVEL = "error";
const arg = (k: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const DAYS = Number(arg("--days") ?? 10);
const END = arg("--end") ?? new Date(Date.now() - 86400_000).toISOString().slice(0, 10);

const { fetchArchive } = await import("../../src/lib/data/archive.ts");
const { store } = await import("../../src/lib/data/klines.ts");
const { storeOi, parseMetricsOi, LIQ_COINS } = await import("../../src/lib/data/liq.ts");

const days: string[] = [];
for (let k = DAYS - 1; k >= 0; k--) days.push(new Date(Date.parse(`${END}T00:00:00Z`) - k * 86400_000).toISOString().slice(0, 10));

for (const coin of LIQ_COINS) {
  let bars = 0;
  let oi = 0;
  for (const d of days) {
    const k = await fetchArchive(`daily/klines/${coin}USDT/5m/${coin}USDT-5m-${d}.zip`, 30_000);
    if (k) {
      const rows = k
        .split(/\r?\n/)
        .map((l) => l.split(","))
        .filter((f) => /^\d+$/.test(f[0]))
        .map((f) => ({ t: Math.floor(Number(f[0]) / 1000), o: +f[1], h: +f[2], l: +f[3], c: +f[4], v: +f[5], tbv: +f[9] }));
      store(coin, "5m", "binance-futures", rows);
      bars += rows.length;
    }
    const m = await fetchArchive(`daily/metrics/${coin}USDT/${coin}USDT-metrics-${d}.zip`, 30_000);
    if (m) oi += storeOi(coin, parseMetricsOi(m));
  }
  console.log(`${coin}：${days[0]} 到 ${END}，5 分钟 K 线 ${bars} 根，持仓量 ${oi} 行`);
}
