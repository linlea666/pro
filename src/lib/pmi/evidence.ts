import type { Frame, Evidence } from "./types.ts";
export function evidence(f: Frame): Evidence[] {
  const values: [string, number | null, string, string, string, string][] = [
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
  ];
  return values.map(
    ([feature, value, unit, window, threshold, explanation]) => ({
      ruleId: feature,
      state:
        value == null
          ? "unknown"
          : value > 0
            ? "support"
            : value < 0
              ? "against"
              : "neutral",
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
      quality:
        value == null
          ? "missing"
          : "estimated-history-or-received; see raw provenance",
      explanation,
    }),
  );
}
