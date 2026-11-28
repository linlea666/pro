import type { Timeframe } from "../types.ts";
import { TF_SECONDS } from "../types.ts";
import type { RangeEvent } from "../range/engine.ts";
import { RANGE_RULES } from "../range/rules.ts";
import { currentLineage, readSnapshot, RANGE_COINS } from "../range/live.ts";
import { getDb } from "./db.ts";
import { logger } from "./log.ts";
import { getMailConfig, mailReady, sendMail, type MailConfig } from "./mail.ts";
import { getState, setState } from "./settings.ts";

/**
 * 震荡智能邮件提醒（用户 2026-11-28 要求）：4 小时、日线收盘后，新箱体形成、方向变明确（首次冻结预警）、
 * 收盘突破 / 跌破时发信；预警观察取消、突破后失效可选。事件来自 rangejob 刚推进出的结果（落库之后）。
 * 同一事件只发一次（键 = 血统 + 箱体 + 序号），同一轮合成一封，每天上限，刚开启的第一轮只记录不发，
 * 收盘超过一根周期才算出来的（补历史、停机后补算）不发。用告警的 SMTP。
 */

export interface RangeAlertConfig {
  enabled: boolean;
  coins: string[];
  tfs: Timeframe[];
  formed: boolean;
  warn: boolean;
  breakout: boolean;
  invalid: boolean;
  to: string[];
  dailyCap: number;
  siteUrl: string;
}

export const DEFAULT_RANGE_ALERT: RangeAlertConfig = { enabled: false, coins: ["BTC"], tfs: ["4h", "1d"], formed: true, warn: true, breakout: true, invalid: false, to: [], dailyCap: 10, siteUrl: "" };
const CONFIG_KEY = "range.alertConfig";
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SEEN_KEEP_SEC = 30 * 86400;
const ALERT_TFS: Timeframe[] = ["1h", "4h", "1d"];

export function getRangeAlertConfig(): RangeAlertConfig {
  const row = getDb().prepare("SELECT value FROM settings WHERE key = ?").get(CONFIG_KEY) as { value: string } | undefined;
  return { ...DEFAULT_RANGE_ALERT, ...(row ? (JSON.parse(row.value) as Partial<RangeAlertConfig>) : {}) };
}

export type RangeAlertInput = Partial<Omit<RangeAlertConfig, "to" | "coins" | "tfs">> & { to?: string | string[]; coins?: string[]; tfs?: string[] };
const list = (x: string | string[]) => [...new Set((Array.isArray(x) ? x : String(x).split(/[\s,;，；、]+/)).map((s) => String(s).trim()).filter(Boolean))];

export function mergeRangeAlertConfig(input: RangeAlertInput, cur: RangeAlertConfig = getRangeAlertConfig(), mail: MailConfig = getMailConfig()): RangeAlertConfig {
  const next: RangeAlertConfig = { ...cur };
  for (const k of ["enabled", "formed", "warn", "breakout", "invalid"] as const) if (input[k] !== undefined) next[k] = Boolean(input[k]);
  if (input.coins !== undefined) next.coins = input.coins.map((c) => c.toUpperCase()).filter((c) => RANGE_COINS.includes(c));
  if (input.tfs !== undefined) next.tfs = input.tfs.filter((t): t is Timeframe => ALERT_TFS.includes(t as Timeframe));
  if (input.to !== undefined) next.to = list(input.to);
  if (input.dailyCap !== undefined) next.dailyCap = Math.floor(Number(input.dailyCap));
  if (input.siteUrl !== undefined) next.siteUrl = String(input.siteUrl).trim().replace(/\/+$/, "");
  const bad = next.to.find((x) => !EMAIL.test(x));
  if (bad) throw new Error(`收件邮箱格式不正确：${bad}`);
  if (next.to.length > 10) throw new Error("收件邮箱最多 10 个");
  if (!Number.isInteger(next.dailyCap) || next.dailyCap < 1 || next.dailyCap > 100) throw new Error("每天最多封数需在 1–100 之间");
  if (next.siteUrl && !/^https?:\/\/[^\s/]+$/.test(next.siteUrl)) throw new Error("网站地址格式不正确，例如 http://1.2.3.4:3000");
  if (next.enabled && !next.coins.length) throw new Error("至少选一个币");
  if (next.enabled && !next.tfs.length) throw new Error("至少选一个周期");
  if (next.enabled && !next.formed && !next.warn && !next.breakout && !next.invalid) throw new Error("至少选一种要提醒的情况");
  if (next.enabled && !(mail.host && mail.user && mail.passEnc && (next.to.length || mail.to.length))) throw new Error("开启前请先在上面的“邮件与告警”里填好 SMTP 并填写收件邮箱");
  return next;
}

export function saveRangeAlertConfig(input: RangeAlertInput): RangeAlertConfig {
  const cur = getRangeAlertConfig();
  const next = mergeRangeAlertConfig(input, cur);
  if (next.enabled && !cur.enabled) getDb().prepare("DELETE FROM settings WHERE key = 'state.rangeAlert.seen'").run();
  getDb()
    .prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .run(CONFIG_KEY, JSON.stringify(next), Date.now());
  return next;
}

export const rangeAlertMail = (cfg: RangeAlertConfig, mail: MailConfig = getMailConfig()): MailConfig => (cfg.to.length ? { ...mail, to: cfg.to } : mail);

// ---------------------------------------------------------------- what is new

export type RangeAlertKind = "formed" | "warn" | "breakout" | "invalid";
const KIND_OF: Partial<Record<RangeEvent["type"], RangeAlertKind>> = {
  box_formed: "formed",
  warn_up: "warn",
  warn_down: "warn",
  break_up: "breakout",
  break_down: "breakout",
  warn_cancel: "invalid",
  follow_invalid: "invalid",
  failed3: "invalid",
};

export interface RangeAlert {
  key: string;
  coin: string;
  tf: Timeframe;
  kind: RangeAlertKind;
  event: RangeEvent;
  lineage: string;
}

export interface RoundEvents {
  coin: string;
  tf: Timeframe;
  lineage: string;
  events: RangeEvent[];
}

export const rangeAlertKey = (lineage: string, e: RangeEvent) => `${lineage}|${e.boxId}|${e.seq}`;

/** 这一轮新出的、该发的事件。收盘时刻离 nowSec 超过一根周期 + 10 分钟的不发（补算出来的旧事件） */
export function pickRangeAlerts(rounds: RoundEvents[], cfg: Pick<RangeAlertConfig, "coins" | "tfs" | RangeAlertKind>, seen: Record<string, number>, nowSec: number): RangeAlert[] {
  const out: RangeAlert[] = [];
  for (const r of rounds) {
    if (!cfg.coins.includes(r.coin) || !cfg.tfs.includes(r.tf)) continue;
    const sec = TF_SECONDS[r.tf];
    for (const e of r.events) {
      const kind = KIND_OF[e.type];
      if (!kind || !cfg[kind]) continue;
      if (nowSec - (e.t + sec) > sec + 600) continue;
      const key = rangeAlertKey(r.lineage, e);
      if (seen[key]) continue;
      out.push({ key, coin: r.coin, tf: r.tf, kind, event: e, lineage: r.lineage });
    }
  }
  return out;
}

// ---------------------------------------------------------------- the mail

const TF_NAME: Record<string, string> = { "1h": "1 小时", "4h": "4 小时", "1d": "日线" };
const bj = (sec: number) => new Date(sec * 1000).toLocaleString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const p = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x.toLocaleString("en-US", { maximumFractionDigits: x >= 1000 ? 1 : 4 }) : "—");

export function rangeAlertTitle(a: RangeAlert): string {
  const e = a.event, head = `${a.coin} ${TF_NAME[a.tf]}`;
  if (e.type === "box_formed") return `${head} 新箱体形成`;
  if (e.type === "warn_up") return `${head} 方向倾向上破（首次预警）`;
  if (e.type === "warn_down") return `${head} 方向倾向下破（首次预警）`;
  if (e.type === "break_up") return `${head} 收盘上破箱体`;
  if (e.type === "break_down") return `${head} 收盘跌破箱体`;
  if (e.type === "warn_cancel") return `${head} 预警观察取消`;
  return `${head} 突破后失效`;
}

export function rangeAlertBlock(a: RangeAlert, siteUrl = ""): string[] {
  const e = a.event, d = e.data, sec = TF_SECONDS[a.tf];
  const lines = [`【${rangeAlertTitle(a)}】${bj(e.t + sec)} 收盘（北京时间），收盘价 ${p(e.price)}`];
  if (e.type === "box_formed") {
    const hi = Number(d.hi), lo = Number(d.lo);
    lines.push(`上沿 ${p(hi)} / 下沿 ${p(lo)} / 中轴 ${p((hi + lo) / 2)}，振幅 ${Number(d.width).toFixed(2)}%（过去 ${RANGE_RULES.n} 根高低差 ≤ ${RANGE_RULES.sens} 倍 ATR，引擎 ${d.detector}）。`);
    lines.push(`收盘高于 ${p(hi)} 算上破、低于 ${p(lo)} 算下破；影线越过、收盘收回只算“扫”。`);
  } else if (e.type === "warn_up" || e.type === "warn_down") {
    const up = e.type === "warn_up";
    const until = e.t + sec * (RANGE_RULES.forecastN + 1);
    lines.push(`模型 ${e.model === "J0" ? "J0（逐笔足迹：区内净量 + 近 5 根净量同向）" : "J0t（K 线主动买入量：整段净量 + 近 5 根同向，没有价格分档）"}，蓄势 ${Math.round(Number(d.score))} 分 / 100（不是概率）。`);
    lines.push(`有效期：之后 ${RANGE_RULES.forecastN} 根（到 ${bj(until)} 收盘）。收盘${up ? `高于 ${p(d.hi)}` : `低于 ${p(d.lo)}`}才算同向突破；反向越过 ${p(up ? d.lo : d.hi)} 算错。`);
    lines.push("预警冻结后不改方向、不重发；条件变了只“取消观察”，原预测照样结算。");
  } else if (e.type === "break_up" || e.type === "break_down") {
    const up = e.type === "break_up";
    const lvl = Number(up ? d.hi : d.lo), atr = Number(d.atr);
    const move = Number.isFinite(atr) && atr > 0 ? (up ? e.price - lvl : lvl - e.price) / atr : null;
    lines.push(`旧${up ? "上沿" : "下沿"} ${p(lvl)}，突破幅度 ${move != null ? `${move.toFixed(2)} 倍 ATR` : "—"}（≥ ${RANGE_RULES.confirmBuffer} 倍记为幅度确认）。`);
    if (Number.isFinite(atr)) lines.push(`回踩观察：之后 ${RANGE_RULES.followN} 根内影线回到 ${p(up ? lvl + RANGE_RULES.retestAtr * atr : lvl - RANGE_RULES.retestAtr * atr)} ${up ? "以下" : "以上"}、收盘仍在${up ? "上沿之上" : "下沿之下"}。`);
    lines.push(`失效：收盘回到 ${p(d.lo)}–${p(d.hi)} 之内，或越过另一端。突破不保证趋势延续。`);
  } else if (e.type === "warn_cancel") {
    lines.push(`${e.model} 的${e.dir === 1 ? "上破" : "下破"}预警：${d.blocked ? "风险过滤触发（异常波幅 / 反向疑似吸收 / 双扫）" : "方向条件不再成立"}。原预测继续计入统计，不重发。`);
  } else {
    lines.push(`旧边界 ${p(d.level ?? d.hi)}：${e.type === "failed3" ? "突破后 3 根内收回箱体" : "收盘回到旧箱体或越过另一端"}。`);
  }
  if (siteUrl) lines.push(`页面：${siteUrl}/indicators/range?coin=${a.coin}&tf=${a.tf}`);
  return lines;
}

export function rangeAlertMailText(alerts: RangeAlert[], siteUrl = "", capNote = ""): { subject: string; text: string } {
  const subject = `震荡智能：${alerts.map(rangeAlertTitle).join("、")}`.slice(0, 180);
  const lines = [
    ...alerts.flatMap((a) => [...rangeAlertBlock(a, siteUrl), ""]),
    "研究信号，历史上没有证明优势，不构成开仓信号。按已收盘 K 线计算，收盘后约 1–3 分钟发出（BTC 等逐笔足迹落库）。",
    ...(capNote ? ["", capNote] : []),
    "",
    "不想再收：后台“系统设置 → 震荡智能”里关掉。",
  ];
  return { subject, text: lines.join("\n") };
}

// ---------------------------------------------------------------- running

const dayOf = (ms: number) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);

function readSeen(): Record<string, number> | null {
  const raw = getState("rangeAlert.seen");
  if (raw == null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

/** 一轮：rangejob 推进完之后调用。返回发出的提醒 */
export async function runRangeAlerts(rounds: RoundEvents[], nowSec = Math.floor(Date.now() / 1000)): Promise<RangeAlert[]> {
  const cfg = getRangeAlertConfig();
  const mail = rangeAlertMail(cfg);
  if (!cfg.enabled || !mailReady(mail)) return [];
  const prev = readSeen();
  const seen = prev ?? {};
  const fresh = pickRangeAlerts(rounds, cfg, seen, nowSec);
  for (const a of fresh) seen[a.key] = nowSec;
  for (const [k, t] of Object.entries(seen)) if (nowSec - t > SEEN_KEEP_SEC) delete seen[k];
  // the first round only records; an empty round still marks that the first round happened
  setState("rangeAlert.seen", JSON.stringify(seen));
  if (prev == null || !fresh.length) return [];
  const today = dayOf(nowSec * 1000);
  const [d, n] = (getState("rangeAlert.day") ?? "").split("|");
  const count = d === today ? Number(n) || 0 : 0;
  if (count >= cfg.dailyCap) {
    logger.info("system", "震荡智能提醒已到今天的上限，没有发信", { alerts: fresh.map((a) => a.key), cap: cfg.dailyCap });
    return [];
  }
  setState("rangeAlert.day", `${today}|${count + 1}`);
  const capNote = count + 1 >= cfg.dailyCap ? `今天的震荡智能提醒已到上限 ${cfg.dailyCap} 封，北京时间明天 0 点前不再发。` : "";
  const { subject, text } = rangeAlertMailText(fresh, cfg.siteUrl, capNote);
  await sendMail(subject, text, mail).catch(() => {
    // already logged by sendMail
  });
  return fresh;
}

/** 测试邮件：按当前表单，写出选中币和周期现在的状态 */
export async function sendRangeTestAlert(input: RangeAlertInput): Promise<string[]> {
  const cfg = mergeRangeAlertConfig({ ...input, enabled: false });
  const mail = rangeAlertMail(cfg);
  if (!mailReady(mail)) throw new Error("邮件还没有配置完整：请先在上面的“邮件与告警”里填好并保存，再填收件邮箱");
  const lines = ["这是一封震荡智能测试提醒。正式提醒只在选中的周期收盘、出现所选事件时发。", "", "现在的状态："];
  for (const coin of cfg.coins)
    for (const tf of cfg.tfs) {
      const lin = currentLineage(coin, tf);
      const s = lin ? readSnapshot(lin.lineage) : null;
      lines.push(!s ? `· ${coin} ${TF_NAME[tf]}：后台还没有算出结果` : `· ${coin} ${TF_NAME[tf]}（${bj(s.t + TF_SECONDS[tf])} 收盘）：${s.active ? `箱体 ${p(s.lo)}–${p(s.hi)}，${s.zone}，${(s.j0.data ? s.j0 : s.j0t).stage}` : "没有箱体"}`);
    }
  if (cfg.siteUrl) lines.push("", `页面：${cfg.siteUrl}/indicators/range`);
  await sendMail("震荡智能提醒（测试）", lines.join("\n"), mail);
  return mail.to;
}
