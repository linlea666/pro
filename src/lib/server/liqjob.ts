import { logger } from "./log.ts";
import { raiseAlert } from "./alert.ts";
import { getState, setState } from "./settings.ts";
import { fillOiFromArchive, LIQ_COINS, pruneLiq, startLiqFeed, syncOiLive } from "../data/liq.ts";
import { refreshLiq } from "../liq/page.ts";

/**
 * 清算地图的后台：
 * - 真实爆仓采集常驻（WebSocket，消息很少）；
 * - 每根 5 分钟收盘后约 40 秒（交易所的 5 分钟持仓量晚一点才出）同步持仓量，再把 BTC / ETH 各算一次放进缓存；
 * - 交易所连不上时，每小时用公开归档补一次（归档晚一两天，地图会停在归档的最后一天）；
 * - 每天清理一次（持仓量留 35 天、爆仓单留 60 天）。
 */

const BAR_MS = 300_000;
const DELAY_MS = 40_000;
const g = globalThis as unknown as { __slLiqJob?: NodeJS.Timeout; __slLiqBusy?: boolean; __slLiqSlot?: number; __slLiqFails?: number };

async function round() {
  if (g.__slLiqBusy) return;
  const now = Date.now();
  const slot = Math.floor((now - DELAY_MS) / BAR_MS);
  if (g.__slLiqSlot === slot) return;
  g.__slLiqBusy = true;
  try {
    let failed = 0;
    for (const coin of LIQ_COINS) {
      const r = await syncOiLive(coin);
      if (r.error) {
        failed++;
        const key = `job.liqArchive.${coin}`;
        if (now - Number(getState(key) || 0) > 3600_000) {
          setState(key, String(now));
          const a = await fillOiFromArchive(coin);
          logger.info("datasource", `清算地图持仓量用归档补：${coin}`, { requests: a.requests, rows: a.rows, error: a.error });
        }
      }
      try {
        const p = await refreshLiq(coin);
        logger.debug("engine", `清算地图已更新：${coin}`, { ms: p.ms, asOf: p.asOf, oiLast: p.oiLast });
      } catch (e) {
        logger.error("engine", `清算地图计算失败：${coin}`, { error: e });
      }
    }
    g.__slLiqFails = failed ? (g.__slLiqFails ?? 0) + 1 : 0;
    // 连续 1 小时都同步不了持仓量
    if (g.__slLiqFails === 12) raiseAlert("datasource", "清算地图的 5 分钟持仓量连续 1 小时同步失败", { 说明: "地图会改用公开归档，停在归档的最后一天" });
    if (now - Number(getState("job.liqPrune") || 0) > 86400_000) {
      setState("job.liqPrune", String(now));
      const p = pruneLiq();
      logger.info("system", "清算地图清理旧数据", p);
    }
    g.__slLiqSlot = slot;
  } catch (e) {
    logger.error("engine", "清算地图后台一轮失败", { error: e });
  } finally {
    g.__slLiqBusy = false;
  }
}

export function startLiqJobs() {
  if (g.__slLiqJob) return;
  try {
    startLiqFeed();
  } catch (e) {
    logger.error("datasource", "真实爆仓采集启动失败", { error: e });
  }
  setTimeout(() => void round(), 20_000);
  g.__slLiqJob = setInterval(() => void round(), 15_000);
  g.__slLiqJob.unref?.();
}
