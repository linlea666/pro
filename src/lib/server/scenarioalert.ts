import { hourlyScenario } from "../scenario/load.ts";
import { HOUR } from "../scenario/btc.ts";
import { getSetting, getState, setState } from "./settings.ts";
import { getMailConfig, mailReady, sendMail } from "./mail.ts";
import { getDb } from "./db.ts";
import { logger } from "./log.ts";

export const SCENARIO_CURSOR = "scenario.kbtc.20261127.sentThrough";
const timer = globalThis as unknown as { __slScenarioTimer?: NodeJS.Timeout };

type AlertView = Pick<Awaited<ReturnType<typeof hourlyScenario>>, "events" | "last" | "label" | "gap" | "stored">;

export async function runScenarioAlerts(now = Math.floor(Date.now() / 1000), load: () => Promise<AlertView> = hourlyScenario, deliver = sendMail) {
  if (!getSetting("scenario.email")) return;
  const mail = getMailConfig();
  if (!mailReady(mail)) return;
  const cursor = Number(getState(SCENARIO_CURSOR));
  const close = Math.floor(now / HOUR) * HOUR;
  if (cursor >= close) return;
  const view = await load();
  const end = view.last ? view.last.t + HOUR : 0;
  if (end < close || view.gap || view.stored) return;
  const fresh = view.events.filter(e => e.shape && e.end > cursor && e.end > now - 24 * HOUR);
  const lease = SCENARIO_CURSOR + ".lease";
  const expires = Date.now() + 5 * 60_000;
  const claimed = getDb().transaction(() => {
    if (!getSetting("scenario.email") || Number(getState(SCENARIO_CURSOR)) !== cursor || Number(getState(lease)) > Date.now()) return false;
    setState(lease, String(expires));
    return true;
  }).immediate();
  if (!claimed) return;
  try {
    if (cursor && fresh.length) {
      const body = fresh.map(e => `${new Date(e.end * 1000).toISOString()} · ${e.title}\n${e.detail}`).join("\n\n");
      await deliver(`K 哥 BTC · ${fresh.at(-1)!.title}`, `${body}\n\n来源：${view.label} · K 哥 2026-11-27 预案`, mail);
    }
    if (Number(getState(SCENARIO_CURSOR)) === cursor) setState(SCENARIO_CURSOR, String(end));
  } finally {
    if (Number(getState(lease)) === expires) setState(lease, "0");
  }
}

/** Poll just after the close, retry late bars or failed delivery on the next minute. */
export function startScenarioAlerts() {
  if (timer.__slScenarioTimer) return;
  const schedule = () => {
    timer.__slScenarioTimer = setTimeout(async () => {
      try { await runScenarioAlerts(); } catch (error) { logger.warn("system", "博主预案提醒暂未完成", { error }); }
      schedule();
    }, 60_000 - ((Date.now() + 40_000) % 60_000));
    timer.__slScenarioTimer.unref?.();
  };
  schedule();
}
