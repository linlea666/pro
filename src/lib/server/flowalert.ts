import { etfFlowDays, premiumHours, premiumMinutes } from "../data/flows.ts";
import { buildFlowsPage } from "../flows/page.ts";
import { flowNow, type FlowDay } from "../flows/stats.ts";
import { flowTurnAt, fmtFlow, knownAt, turnHistory, turnLines, turnTitle, TURN_RULES, type FlowTurn, type TurnRules } from "../flows/turns.ts";
import { getDb } from "./db.ts";
import { logger } from "./log.ts";
import { getMailConfig, mailReady, sendMail, type MailConfig } from "./mail.ts";
import { getState, setState } from "./settings.ts";
import { getWatchAlertConfig } from "./watchalert.ts";

/**
 * ETF 流向提醒：每次下载完 ETF 流入后，看最新一个交易日是不是一次流向转变（`flows/turns.ts`：连续 ≥ 3 天净流出后
 * 第一次净流入 ≥ 5000 万，或反过来），或转向后连续第 2 / 3 天同向（合计 ≥ 1 亿，重点提醒）。同一天同一类只发一封；
 * 刚开启时的第一轮只记录；数字公布超过 3 天的（服务器停过）不发。用“邮件与告警”的 SMTP 设置。只描述（E48 / E26）。
 */

export interface FlowAlertConfig {
  enabled: boolean;
  /** 转向第一天 */
  first: boolean;
  /** 转向后连续第 2 / 3 天 */
  confirm: boolean;
  /** 转向第一天至少多少（USD） */
  firstMin: number;
  /** 连续 2 / 3 天合计至少多少（USD） */
  confirmSum: number;
  /** 之前反向至少连续几天 */
  minPrior: number;
  /** 收件人；空 = 告警收件人 */
  to: string[];
}

export const DEFAULT_FLOW_ALERT: FlowAlertConfig = {
  enabled: false,
  first: true,
  confirm: true,
  firstMin: TURN_RULES.firstMin,
  confirmSum: TURN_RULES.confirmSum,
  minPrior: TURN_RULES.minPrior,
  to: [],
};
const CONFIG_KEY = "flows.alertConfig";
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DAY = 86400;
const H = 3600;
/** 数字公布超过这么久就不算新闻了 */
const STALE_SEC = 3 * DAY;
const SEEN_KEEP_SEC = 30 * DAY;

export function getFlowAlertConfig(): FlowAlertConfig {
  const row = getDb().prepare("SELECT value FROM settings WHERE key = ?").get(CONFIG_KEY) as { value: string } | undefined;
  return { ...DEFAULT_FLOW_ALERT, ...(row ? (JSON.parse(row.value) as Partial<FlowAlertConfig>) : {}) };
}

export type FlowAlertInput = Partial<Omit<FlowAlertConfig, "to">> & { to?: string | string[] };

const list = (x: string | string[]) => [...new Set((Array.isArray(x) ? x : String(x).split(/[\s,;，；、]+/)).map((s) => String(s).trim()).filter(Boolean))];

/** 合并表单并检查；不保存。 */
export function mergeFlowAlertConfig(input: FlowAlertInput, cur: FlowAlertConfig = getFlowAlertConfig(), mail: MailConfig = getMailConfig()): FlowAlertConfig {
  const next: FlowAlertConfig = { ...cur };
  if (input.enabled !== undefined) next.enabled = Boolean(input.enabled);
  if (input.first !== undefined) next.first = Boolean(input.first);
  if (input.confirm !== undefined) next.confirm = Boolean(input.confirm);
  if (input.firstMin !== undefined) next.firstMin = Number(input.firstMin);
  if (input.confirmSum !== undefined) next.confirmSum = Number(input.confirmSum);
  if (input.minPrior !== undefined) next.minPrior = Math.floor(Number(input.minPrior));
  if (input.to !== undefined) next.to = list(input.to);

  const bad = next.to.find((x) => !EMAIL.test(x));
  if (bad) throw new Error(`收件邮箱格式不正确：${bad}`);
  if (next.to.length > 10) throw new Error("收件邮箱最多 10 个");
  if (!(next.firstMin >= TURN_RULES.flat && next.firstMin <= 2e9)) throw new Error(`转向第一天的门槛需在 ${fmtFlow(TURN_RULES.flat, false)}–20 亿美元之间`);
  if (!(next.confirmSum >= TURN_RULES.flat && next.confirmSum <= 5e9)) throw new Error(`连续几天合计的门槛需在 ${fmtFlow(TURN_RULES.flat, false)}–50 亿美元之间`);
  if (!Number.isInteger(next.minPrior) || next.minPrior < 2 || next.minPrior > 10) throw new Error("之前连续天数需在 2–10 之间");
  if (next.enabled && !next.first && !next.confirm) throw new Error("至少选一种要提醒的情况");
  if (next.enabled && !(mail.host && mail.user && mail.passEnc && (next.to.length || mail.to.length))) {
    throw new Error("开启 ETF 流向提醒前，请先在上面的“邮件与告警”里填好 SMTP 服务器、发件邮箱、授权码，并填写收件邮箱");
  }
  return next;
}

export function saveFlowAlertConfig(input: FlowAlertInput): FlowAlertConfig {
  const cur = getFlowAlertConfig();
  const next = mergeFlowAlertConfig(input, cur);
  if (next.enabled && !cur.enabled) getDb().prepare("DELETE FROM settings WHERE key = 'state.flowAlert.seen'").run();
  getDb()
    .prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .run(CONFIG_KEY, JSON.stringify(next), Date.now());
  return next;
}

const alertMail = (cfg: FlowAlertConfig, mail: MailConfig = getMailConfig()): MailConfig => (cfg.to.length ? { ...mail, to: cfg.to } : mail);
export const rulesOf = (cfg: FlowAlertConfig): TurnRules => ({ ...TURN_RULES, firstMin: cfg.firstMin, confirmSum: cfg.confirmSum, minPrior: cfg.minPrior });

// ---------------------------------------------------------------- 有没有新的

export const turnKey = (x: FlowTurn) => `${x.day}:${x.kind}:${x.cur.side}`;

/** 最新一个交易日如果是一次要提醒的流向转变，返回它；`nowSec` 用来丢掉过时的。 */
export function pickFlowTurn(days: FlowDay[], cfg: FlowAlertConfig, seen: Record<string, number>, nowSec: number): FlowTurn | null {
  if (!days.length) return null;
  const x = flowTurnAt(days, days.length - 1, rulesOf(cfg));
  if (!x || (x.kind === "first" ? !cfg.first : !cfg.confirm)) return null;
  if (nowSec - knownAt(x.day) > STALE_SEC || seen[turnKey(x)]) return null;
  return x;
}

// ---------------------------------------------------------------- 邮件

const rankText = (p: number) => (p >= 0.5 ? `前 ${Math.max(1, Math.round((1 - p) * 100))}%` : `后 ${Math.max(1, Math.round(p * 100))}%`);

export function flowAlertSubject(x: FlowTurn): string {
  const tag = x.kind === "first" ? "转向" : `连续第 ${x.cur.n} 天`;
  return `ETF ${tag}：${turnTitle(x)}`;
}

/** 邮件正文，从库里的数据组装；`siteUrl` 可选；`live` 为假时（测试邮件里的历史样例）不写今天的盘前雷达。 */
export function flowAlertText(x: FlowTurn, cfg: FlowAlertConfig, nowSec: number, siteUrl = "", live = true): string {
  const days = etfFlowDays();
  const i = days.findIndex((d) => d.day === x.day);
  const hours = premiumHours(Date.parse(`${days[0]?.day ?? "2024-01-01"}T00:00:00Z`) / 1000 - DAY);
  // Binance 现货在 t 时刻的价格 = 开盘于 t − 1 小时那根的收盘
  const price = new Map<number, number>();
  for (const h of hours) price.set(h.t + H, h.bn);
  const priceAt = (t: number) => price.get(t) ?? null;
  const lastMin = premiumMinutes(Math.floor(nowSec) - 3600).at(-1);
  const now = lastMin && nowSec - lastMin.t < 600 ? lastMin.bn : (hours.at(-1)?.bn ?? null);
  const n = i >= 0 ? flowNow(days, i) : null;
  const per = days[i]?.perEtf ?? {};
  const funds = Object.entries(per)
    .filter(([, v]) => v !== 0)
    .map(([name, flow]) => ({ name, flow }))
    .sort((a, b) => Math.abs(b.flow) - Math.abs(a.flow));
  const h = turnHistory(days, x.kind, x.cur.side, priceAt, x.day, rulesOf(cfg));
  const lines = turnLines(x, h, {
    rank: n ? rankText(n.pct) : undefined,
    funds,
    sum7: n?.sum7,
    btc: { atClose: priceAt(Date.parse(`${x.day}T21:00:00Z`) / 1000), now },
  });
  // 盘前雷达：E26 里唯一能提前看今天 ETF 流向的东西
  if (live) {
    try {
      const r = buildFlowsPage(nowSec).radar;
      if (r.z != null && !r.weekend) {
        const p = r.inflowPct == null ? "" : `，历史上这一档当天 ETF 净流入的比例约 ${Math.round(r.inflowPct)}%（所有日子 ${Math.round(r.baseInflowPct ?? 0)}%）`;
        lines.splice(lines.indexOf("") >= 0 ? lines.indexOf("") : lines.length, 0, `今天盘前雷达（${r.phase === "已定盘" ? "已定盘" : "北京 21:00 定盘，还在动"}）：Z ${r.z >= 0 ? "+" : "−"}${Math.abs(r.z).toFixed(2)}，${r.band}${p}。`);
      }
    } catch {}
  }
  if (siteUrl) lines.push("", `页面：${siteUrl}/flows`);
  lines.push("", "不想再收：后台“系统设置 → ETF 流向提醒”里关掉。");
  return lines.join("\n");
}

// ---------------------------------------------------------------- 运行

function readSeen(): Record<string, number> | null {
  const raw = getState("flowAlert.seen");
  if (raw == null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

const siteUrl = () => {
  try {
    return getWatchAlertConfig().siteUrl;
  } catch {
    return "";
  }
};

/** 下载完 ETF 流入之后调用。返回发出的那次转变（没有为 null）。 */
export async function runFlowAlerts(nowSec = Date.now() / 1000): Promise<FlowTurn | null> {
  const cfg = getFlowAlertConfig();
  const mail = alertMail(cfg);
  if (!cfg.enabled || !mailReady(mail)) return null;
  const prev = readSeen();
  const seen = prev ?? {};
  const x = pickFlowTurn(etfFlowDays(), cfg, seen, nowSec);
  if (x) seen[turnKey(x)] = nowSec;
  for (const [k, t] of Object.entries(seen)) if (nowSec - t > SEEN_KEEP_SEC) delete seen[k];
  setState("flowAlert.seen", JSON.stringify(seen));
  // 第一轮只记下已经在的
  if (prev == null || !x) return null;
  await sendMail(flowAlertSubject(x), flowAlertText(x, cfg, nowSec, siteUrl()), mail).catch(() => {
    // sendMail 已记日志
  });
  return x;
}

/** 测试邮件：按表单，用历史上最近一次符合条件的转变做样例，并写明现在的情况。 */
export async function sendTestFlowAlert(input: FlowAlertInput): Promise<string[]> {
  const cfg = mergeFlowAlertConfig({ ...input, enabled: false });
  const mail = alertMail(cfg);
  if (!mailReady(mail)) throw new Error("邮件还没有配置完整：请先在上面的“邮件与告警”里填好并保存，再填收件邮箱");
  const days = etfFlowDays();
  if (!days.length) throw new Error("ETF 流入数据还没下载（signallight flows --sync）");
  const rules = rulesOf(cfg);
  let sample: FlowTurn | null = null;
  for (let i = days.length - 1; i >= 0 && !sample; i--) {
    const x = flowTurnAt(days, i, rules);
    if (x && (x.kind === "first" ? cfg.first : cfg.confirm)) sample = x;
  }
  const last = days[days.length - 1];
  const nowSec = Date.now() / 1000;
  const head = [
    "这是一封测试提醒。正式提醒只在最新一个交易日出现流向转变时发（下载到新数字后，一般北京时间 18:00–20:00）。",
    `现在：最新 ${last.day}（美东）净${last.flow >= 0 ? "流入" : "流出"} ${fmtFlow(Math.abs(last.flow), false)}美元，${flowTurnAt(days, days.length - 1, rules) ? "是一次流向转变" : "不是流向转变"}。`,
    "",
  ];
  const body = sample ? [`下面是历史上最近一次（${sample.day}）的样子：`, "", `【${flowAlertSubject(sample)}】`, flowAlertText(sample, cfg, nowSec, siteUrl(), false)] : ["按现在的门槛，历史上还没有出现过这样的转变。"];
  await sendMail("ETF 流向提醒（测试）", [...head, ...body].join("\n"), mail);
  return mail.to;
}
