import { RULE_NAMES } from "./collect.ts";
import { PATTERN_NAME, type PatternKind } from "../ta/patterns.ts";
import { INDICATOR_NAMES } from "../ta/indicators.ts";

/** 规则名的中文（服务器和命令行用；页面拿到的是算好的名字，不用把这些表打进浏览器）。 */

const TFN: Record<string, string> = { "15m": "15 分钟", "1h": "1 小时", "4h": "4 小时", "1d": "日线" };

/** 信号注册表（ta/signals.ts）的 key → 名字；TD 按默认 9 / 13 */
const SIGNAL_NAMES: Record<string, string> = {
  td_buy9: "TD 跌势 9（做多）",
  td_buy13: "TD 跌势 13（做多）",
  td_sell9: "TD 涨势 9（做空）",
  td_sell13: "TD 涨势 13（做空）",
  ema_golden: "EMA 金叉",
  ema_death: "EMA 死叉",
  rsi_oversold: "RSI 进入超卖（做多）",
  rsi_overbought: "RSI 进入超买（做空）",
  reso_bull: "多指标共振看多",
  reso_bear: "多指标共振看空",
};

export function ruleName(rule: string): string {
  if (RULE_NAMES[rule]) return RULE_NAMES[rule];
  const [kind, tf, rest = ""] = rule.split(".");
  const t = TFN[tf] ?? tf;
  if (kind === "pa") return `裸 K ${t} · ${PATTERN_NAME[rest as PatternKind] ?? rest}`;
  if (kind === "sig") return `信号 ${t} · ${SIGNAL_NAMES[rest] ?? rest}`;
  if (kind === "flip") {
    const [id, way] = rest.split(":");
    return `指标翻转 ${t} · ${INDICATOR_NAMES[id] ?? id} ${way === "up" ? "转多" : "转空"}`;
  }
  if (kind === "anchor") return `${t} · ${rest === "drop" ? "大跌之后继续做空" : "大涨之后继续做多"}`;
  if (kind === "light") return `红绿灯 ${t} · 变${rest === "green" ? "绿做多" : "红做空"}`;
  return rule;
}
