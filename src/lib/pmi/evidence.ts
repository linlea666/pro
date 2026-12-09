import type { Frame, Evidence, MarketState, StateId, ReversalItem } from "./types.ts";
import { RULES, LABELS, QUADRANT_LABELS } from "./rules.ts";
import { classify, details, triOf, MIRROR, STATE_IDS, type Atom, type StateDetail } from "./state.ts";

const side = (tri: boolean | null): Evidence["state"] =>
  tri === true ? "support" : tri === false ? "against" : "unknown";

function describe(g: Atom[]): string {
  return g
    .map(
      (a) =>
        a.label + (a.parts ? `（${a.parts.map((p) => p.label).join("，且")}）` : ""),
    )
    .join("；或 ");
}

function rowsFor(id: StateId, d: StateDetail, reverse: boolean): Evidence[] {
  return d.groups.map((g, k) => {
    const tri = g.some((a) => a.tri === true)
      ? true
      : g.some((a) => a.tri === null)
        ? null
        : false;
    const lead = g[0];
    return {
      ruleId: `${id}.${g.map((a) => a.id).join("|")}`,
      state: reverse
        ? tri === true
          ? "against"
          : "neutral"
        : side(tri),
      feature: lead.feature,
      value: lead.value,
      unit: lead.unit,
      window: lead.window,
      threshold: g.map((a) => a.threshold).join(" 或 "),
      source: lead.source,
      observedAt: lead.observedAt,
      availableAt: lead.availableAt,
      quality: lead.value == null ? "missing" : "estimated-history-or-received",
      explanation: reverse
        ? `反向条件成立（${LABELS[MIRROR[id]]}）：${describe(g)}`
        : `${describe(g)}${tri === false ? "——当前不满足" : tri === null ? "——读数缺失，无法判断" : ""}`,
    };
  });
}

/** States whose conditions the evidence should speak about, most relevant first. */
function focus(f: Frame, state: MarketState): StateId[] {
  const d = details(f);
  if (state.primary === "unknown")
    return STATE_IDS.filter((id) => id !== "S00" && triOf(d[id]) === null).slice(0, 2);
  if (state.primary === "conflict")
    return state.tags.filter((id) => id !== "S00").slice(0, 2);
  if (state.primary === "S00") return [];
  return [state.primary];
}

/**
 * Evidence is generated from the tri-state conditions of the state rules, never from the sign of a reading:
 * a long share of 83% supports nothing by itself. The raw readings stay in the list as neutral rows so every
 * number on the page can be traced back to its source.
 */
export function evidence(f: Frame, state: MarketState = classify(f)): Evidence[] {
  const d = details(f);
  const out: Evidence[] = [];
  for (const id of focus(f, state)) {
    out.push(...rowsFor(id, d[id], false));
    const mirror = MIRROR[id];
    if (mirror !== "S00")
      out.push(...rowsFor(mirror, d[mirror], true).filter((r) => r.state === "against"));
  }
  const readings: [string, number | null, string, string, string, string][] = [
    [
      "allAccountShare",
      f.accounts.all.share?.long ?? null,
      "share",
      "当前",
      "历史分位≥95%才称高拥挤",
      "账户数量占比，不是资金占比，也不是识别出的散户。",
    ],
    [
      "accountChange24",
      f.accounts.all.change24,
      "pp",
      "24h",
      "±3个百分点",
      "80%到83%是增加3个百分点。",
    ],
    [
      "divergence",
      f.divergence.pp,
      "pp",
      "当前",
      "全账户减大户持仓份额",
      "人数与仓位口径不同，不能反推小账户资金。",
    ],
    [
      "oiChange24",
      f.oi.change24,
      "return",
      "24h",
      "正变化且历史分位≥70%为积累",
      "未平仓数量增加不能识别哪方开仓，更不是杠杆倍数。",
    ],
    [
      "z4",
      f.z4,
      "z",
      "4h",
      "±0.75",
      "价格相对自身稳健波动的变化，不是正态概率。",
    ],
    [
      "perpImbalance",
      f.perpFlow?.imbalance ?? null,
      "imbalance",
      "4h",
      "强买/卖需自身历史80%/20%分位",
      "主动成交方向，不是净资本流入。",
    ],
    [
      "spotImbalance",
      f.spotFlow?.imbalance ?? null,
      "imbalance",
      "4h",
      "强买/卖需自身历史80%/20%分位",
      "现货是否支持需与同一窗口合约价格一起观察。",
    ],
    [
      "fundingF8",
      f.funding?.f8 ?? null,
      "rate",
      "已结算",
      "正偏高需 f8>0 且分位≥90%",
      "已结算费率按实际周期归一到 8 小时；不是当期预估。",
    ],
  ];
  for (const [feature, value, unit, window, threshold, explanation] of readings)
    out.push({
      ruleId: `reading.${feature}`,
      state: "neutral",
      feature,
      value,
      unit,
      window,
      threshold,
      source: feature === "spotImbalance" ? "binance-spot" : "binance-futures",
      observedAt:
        feature.startsWith("account") || feature === "allAccountShare"
          ? f.accounts.all.at
          : feature.startsWith("oi")
            ? f.oi.at
            : f.confirmedAt,
      availableAt:
        feature === "allAccountShare" ? f.accounts.all.availableAt : f.asOf,
      quality: value == null ? "missing" : "estimated-history-or-received",
      explanation,
    });
  if (f.quadrant)
    out.push({
      ruleId: "reading.quadrant",
      state: "neutral",
      feature: "quadrant",
      value: null,
      unit: "label",
      window: "24h",
      threshold: "只描述组合，不推断开仓方向",
      source: "binance-futures",
      observedAt: f.confirmedAt,
      availableAt: f.asOf,
      quality: "estimated-history-or-received",
      explanation: QUADRANT_LABELS[f.quadrant],
    });
  return out;
}

const item = (
  id: string,
  label: string,
  plain: string,
  side: ReversalItem["side"],
  detail: string,
): ReversalItem => ({ id, label, plain, side, detail });

/**
 * The six observations of a possible turn, each with a direction. Nothing here is a percentage progress bar
 * and no item is required: a turn may happen with long accounts still above 80%.
 */
export function reversalWatch(f: Frame, dir: 1 | -1): ReversalItem[] {
  const c = classify(f);
  const acc = f.accounts.all;
  const funding = f.funding;
  const up = dir === 1;
  const LABEL = "账户拥挤变化",
    PLAIN = "多空账户占比这 24 小时往哪边走";
  // 1 账户拥挤变化
  const crowding = (() => {
    if (acc.change24 == null || acc.rank.value == null)
      return item("crowd", LABEL, PLAIN, "unknown", "账户占比或历史分位缺失");
    const d = acc.change24,
      text = `24 小时 ${d > 0 ? "+" : ""}${d.toFixed(1)} 个百分点`,
      longCrowded = c.accountCrowding === "long",
      shortCrowded = c.accountCrowding === "short";
    if (up) {
      if (shortCrowded || d <= -RULES.risePP)
        return item("crowd", LABEL, PLAIN, "support", `${text}${shortCrowded ? "；多头账户占比处于历史最低的 5%" : "；多头账户在减少"}`);
      if (longCrowded && d >= RULES.risePP)
        return item("crowd", LABEL, PLAIN, "against", `${text}；多头账户占比处于历史最高的 5% 且仍在增加`);
      return item("crowd", LABEL, PLAIN, "notApplicable", text);
    }
    if (longCrowded || d >= RULES.risePP)
      return item("crowd", LABEL, PLAIN, "support", `${text}${longCrowded ? "；多头账户占比处于历史最高的 5%" : "；空头账户在减少"}`);
    if (shortCrowded && d <= -RULES.risePP)
      return item("crowd", LABEL, PLAIN, "against", `${text}；多头账户占比处于历史最低的 5% 且仍在减少`);
    return item("crowd", LABEL, PLAIN, "notApplicable", text);
  })();
  // 2 OI 变化: described, never a direction. OI going up or down does not say who opened or closed; a sharp
  // drop is only one of two alternatives inside the S11/S12 candidate rule (with account crowding), so it is
  // named as that and nothing more (2026-12-09 review: 1.0.0 counted a drop as support for a bottom).
  const oi = (() => {
    if (f.oi.change24 == null || f.oi.rank.value == null)
      return item("oi", "OI 变化", "未平仓合约是在增加还是在减少", "unknown", "OI 或其历史分位缺失");
    const flush = f.oi.change24 < 0 && f.oi.rank.value <= RULES.flushRank;
    const build = f.oi.change24 > 0 && f.oi.rank.value >= RULES.buildRank;
    const pct = `24 小时 ${f.oi.change24 > 0 ? "+" : ""}${(f.oi.change24 * 100).toFixed(1)}%`;
    const note = flush
      ? `；明显减少（历史最低的 ${Math.round(RULES.flushRank * 100)}% 以内），这是${up ? "下方" : "上方"}反转候选规则里的一个可选条件`
      : build
        ? "；明显增加"
        : "";
    return item(
      "oi",
      "OI 变化",
      "未平仓合约是在增加还是在减少",
      "notApplicable",
      `${pct}${note}。OI 增减本身不说明是谁在开仓或平仓，不算支持或反对`,
    );
  })();
  // 3 费率
  const rate = (() => {
    if (!funding || funding.f8 == null || funding.rank.value == null)
      return item("funding", "资金费率", "最近一次已结算费率是多头付还是空头付", "unknown", "已结算费率或其历史分位缺失");
    const high = funding.f8 > 0 && funding.rank.value >= 0.9,
      low = funding.f8 < 0 && funding.rank.value <= 0.1;
    const text = `${(funding.f8 * 100).toFixed(4)}%/8h（${funding.f8 > 0 ? "多头付空头" : "空头付多头"}）`;
    if (up ? low : high)
      return item("funding", "资金费率", "最近一次已结算费率是多头付还是空头付", "support", text);
    if (up ? high : low)
      return item("funding", "资金费率", "最近一次已结算费率是多头付还是空头付", "against", text);
    return item("funding", "资金费率", "最近一次已结算费率是多头付还是空头付", "notApplicable", text);
  })();
  // 4 价格响应
  const response = (() => {
    const absorbed = up
      ? f.z4 != null && f.z4 >= RULES.localZ && (f.perpFlow?.imbalance ?? 0) < 0
      : f.z4 != null && f.z4 <= -RULES.localZ && (f.perpFlow?.imbalance ?? 0) > 0;
    const swept = up ? f.sweepLow : f.sweepHigh;
    if (f.z4 == null || f.perpFlow == null)
      return item("response", "价格响应", "主动买卖增加时价格有没有跟着动", "unknown", "4 小时收益或主动成交缺失");
    if (absorbed || swept === true)
      return item("response", "价格响应", "主动买卖增加时价格有没有跟着动", "support", `z4 ${f.z4.toFixed(2)}，合约不平衡 ${f.perpFlow.imbalance.toFixed(2)}${swept === true ? "，并出现独立扫" + (up ? "低" : "高") : ""}`);
    const opposite = up
      ? f.z4 <= -RULES.localZ && f.perpFlow.imbalance > 0
      : f.z4 >= RULES.localZ && f.perpFlow.imbalance < 0;
    if (opposite)
      return item("response", "价格响应", "主动买卖增加时价格有没有跟着动", "against", `z4 ${f.z4.toFixed(2)}，合约不平衡 ${f.perpFlow.imbalance.toFixed(2)}`);
    return item("response", "价格响应", "主动买卖增加时价格有没有跟着动", "notApplicable", `z4 ${f.z4.toFixed(2)}，合约不平衡 ${f.perpFlow.imbalance.toFixed(2)}`);
  })();
  // 5 现货承接
  const spot = (() => {
    if (!f.spotFlow || f.spotRank.value == null)
      return item("spot", "现货承接", "现货的主动买盘有没有跟上", "unknown", "现货主动成交或其历史分位缺失");
    const buy = f.spotFlow.imbalance > 0 && f.spotRank.value >= RULES.buyRank,
      sell = f.spotFlow.imbalance < 0 && f.spotRank.value <= RULES.sellRank;
    const text = `现货不平衡 ${f.spotFlow.imbalance.toFixed(2)}`;
    if (up ? buy : sell) return item("spot", "现货承接", "现货的主动买盘有没有跟上", "support", text);
    if (up ? sell : buy) return item("spot", "现货承接", "现货的主动买盘有没有跟上", "against", text);
    return item("spot", "现货承接", "现货的主动买盘有没有跟上", "notApplicable", text);
  })();
  // 6 独立价格突破
  const breakout = (() => {
    const yes = up ? f.breakUp : f.breakDown,
      no = up ? f.breakDown : f.breakUp;
    if (yes == null || no == null)
      return item("breakout", "独立价格突破", "有没有连续两根小时收盘越过此前 24 小时的极值", "unknown", "前 24 小时极值或收盘缺失");
    if (yes) return item("breakout", "独立价格突破", "有没有连续两根小时收盘越过此前 24 小时的极值", "support", "两根收盘已越过");
    if (no) return item("breakout", "独立价格突破", "有没有连续两根小时收盘越过此前 24 小时的极值", "against", "两根收盘越过了反方向");
    return item("breakout", "独立价格突破", "有没有连续两根小时收盘越过此前 24 小时的极值", "notApplicable", "还没有越过");
  })();
  return [crowding, oi, rate, response, spot, breakout];
}
