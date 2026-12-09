// pmi-study-1.2.0: runs exactly what docs/pmi/RESEARCH_REGISTRATION.md "研究登记 pmi-study-1.2.0" registered.
//
//   node --max-old-space-size=4096 --experimental-strip-types scripts/research-data/pmi-study-120.ts
//
// Needs the local research database (PMI raw tables) and data/pmi-5m/btcusdt-5m.csv (pmi-download-5m.py).
// Writes docs/pmi/results/research-1.2.0.json and docs/pmi/results/PMI_RESEARCH-1.2.0.md and stores the
// report under its own id. Every failed result is kept. Nothing here changes a threshold.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { getDb } from "../../src/lib/server/db.ts";
import { readBars, readFunding } from "../../src/lib/pmi/adapters.ts";
import { computeFrames } from "../../src/lib/pmi/features.ts";
import { stateTimeline } from "../../src/lib/pmi/state.ts";
import {
  trials,
  evaluateTrade,
  selectEvents,
  summarize,
  splitAt,
  comparePairs,
  pairedTest,
  bhAdjust,
  interval,
  clusterInterval,
  STUDY_END,
  PRIMARY,
  type Trade,
  type Trial,
} from "../../src/lib/pmi/research.ts";
import { v2Timeline, v2Trials, V2 } from "../../src/lib/pmi/v2.ts";
import { mad } from "../../src/lib/pmi/math.ts";
import { RULES, ENGINE_VERSION } from "../../src/lib/pmi/rules.ts";
import { classifyRow, type Bar5 } from "./pmi-drift.ts";
import type { Frame, Observation, RawInput } from "../../src/lib/pmi/types.ts";

const VERSION = "pmi-study-1.2.0";
const H = 3600;
const started = Date.now();
const from = Date.parse("2021-01-01T00:00:00Z") / 1000,
  end = STUDY_END;
const log = (x: unknown) => console.log(JSON.stringify(x));

// ---- data ----
const d = getDb();
/** Every 15-minute slot of the four state metrics, archive first within a slot; no hourly reduction (A1/A2 move labels). */
function slots(): Observation[] {
  return d
    .prepare(
      `SELECT source,symbol,metric,period_sec period,observed_at t,available_at availableAt,value,long_share long,short_share short,origin,availability,quality,raw_ref rawRef FROM (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY metric,observed_at ORDER BY (origin='archive') DESC) rn
         FROM pmi_metrics WHERE source='binance-futures' AND symbol='BTCUSDT' AND observed_at>=? AND observed_at<=? AND metric IN ('allRatio','topAccountRatio','topPositionRatio','oi')
       ) WHERE rn=1 ORDER BY observed_at`,
    )
    .all(from, end) as Observation[];
}
const metrics = slots();
const perp = readBars("binance-futures", from, end),
  spot = readBars("binance-spot", from, end),
  funding = readFunding(from, end + 200 * H);
const bars = new Map(perp.map((b) => [b.t, b]));
const five = new Map<number, { o: number; h: number; l: number; c: number; v: number; tbv: number }>();
for (const line of fs.readFileSync("data/pmi-5m/btcusdt-5m.csv", "utf8").split("\n").slice(1)) {
  if (!line) continue;
  const [t, o, h, l, c, v, tbv] = line.split(",").map(Number);
  five.set(t, { o, h, l, c, v, tbv });
}
log({ loaded: { metrics: metrics.length, perp: perp.length, five: five.size, funding: funding.length } });

// ---- A: label variants ----
const drifted = (() => {
  const rows = d
    .prepare(
      "SELECT observed_at t, metric, value FROM pmi_metrics WHERE origin='archive' AND symbol='BTCUSDT' AND metric IN ('oi','oiUsd','takerRatio') AND observed_at>=? AND observed_at<=?",
    )
    .all(from, end) as { t: number; metric: string; value: number }[];
  const by = new Map<number, { oi?: number; oiUsd?: number; ratio?: number }>();
  for (const r of rows) {
    const x = by.get(r.t) ?? {};
    if (r.metric === "oi") x.oi = r.value;
    else if (r.metric === "oiUsd") x.oiUsd = r.value;
    else x.ratio = r.value;
    by.set(r.t, x);
  }
  const b5 = new Map<number, Bar5>([...five].map(([t, b]) => [t, { c: b.c, v: b.v, tbv: b.tbv }]));
  const shifted = new Set<number>();
  let judged = 0;
  for (const [t, x] of by) {
    if (x.oi == null || x.oiUsd == null || x.ratio == null) continue;
    const c = classifyRow({ t, oi: x.oi, oiUsd: x.oiUsd, ratio: x.ratio }, b5);
    if (c.offset != null) judged++;
    if (c.offset === 300) shifted.add(t);
  }
  return { shifted, rows: by.size, judged };
})();
log({ drift: { rows: drifted.rows, judged: drifted.judged, shifted: drifted.shifted.size } });

const relabel = (move: (o: Observation) => number): RawInput => ({
  metrics: metrics.map((o) => {
    const dt = o.origin === "archive" ? move(o) : 0;
    return dt ? { ...o, t: o.t + dt, availableAt: o.availableAt + dt } : o;
  }),
  perp,
  spot,
  funding,
});
const variants = {
  A0: { metrics, perp, spot, funding } as RawInput,
  A1: relabel((o) => (drifted.shifted.has(o.t) ? 300 : 0)),
  A2: relabel(() => 900),
};
type World = { frames: Frame[]; states: ReturnType<typeof stateTimeline>; trials: Trial[] };
const worlds = {} as Record<keyof typeof variants, World>;
for (const key of ["A0", "A1", "A2"] as const) {
  const frames = computeFrames(variants[key], from, end);
  const states = stateTimeline(frames);
  const pts = v2Timeline(frames);
  worlds[key] = {
    frames,
    states,
    trials: [
      ...trials(frames, states).filter((t) => PRIMARY[t.family] === t.id).map((t) => ({ ...t, family: `PRIMARY:${t.family}` })),
      ...v2Trials(frames, pts),
    ],
  };
  log({ world: key, frames: frames.length, elapsedMs: Date.now() - started });
}
// A0 frames, used for every matched pair and endpoint
const F = worlds.A0.frames;

// ---- trades and matched controls (same matching as 1.1) ----
const monthOf = (t: number) => {
  const x = new Date(t * 1000);
  return x.getUTCFullYear() * 12 + x.getUTCMonth();
};
const weekOf = (t: number) => Math.floor((t - 4 * 86400) / (7 * 86400));
const cache = new Map<string, Trade | null>();
function trade(frames: Frame[], i: number, h: number, dir: 1 | -1, cost = RULES.cost) {
  // a trade depends only on the decision time, which is the same hourly grid in every label variant
  const key = `${frames[i].asOf}/${h}/${dir}/${cost}`;
  if (!cache.has(key)) cache.set(key, evaluateTrade(bars, funding, frames[i].asOf, h, dir, cost));
  return cache.get(key)!;
}
/** 1.1's matched control: same quarter, earlier, same background, sigma bucket and UTC hour, no overlap. */
function matched(frames: Frame[], indices: number[], h: number, dir: 1 | -1, split: string) {
  const pairs: { i: number; j: number }[] = [];
  const used: { entry: number; exit: number }[] = indices.flatMap((i) => {
    const t = trade(frames, i, h, dir);
    return t ? [t] : [];
  });
  for (const i of indices) {
    const a = trade(frames, i, h, dir);
    if (!a) continue;
    const f = frames[i];
    for (let j = i - h - 2; j >= Math.max(0, i - 90 * 24); j--) {
      const g = frames[j];
      if (
        splitAt(g.asOf) !== split ||
        Math.floor(g.asOf / (90 * 86400)) !== Math.floor(f.asOf / (90 * 86400)) ||
        g.background !== f.background ||
        g.sigma == null ||
        f.sigma == null ||
        Math.floor(Math.log2(g.sigma) * 2) !== Math.floor(Math.log2(f.sigma) * 2) ||
        Math.floor(g.asOf / H) % 24 !== Math.floor(f.asOf / H) % 24
      )
        continue;
      const b = trade(frames, j, h, dir);
      if (!b || b.net == null || used.some((u) => b.entry < u.exit && b.exit > u.entry)) continue;
      pairs.push({ i, j });
      used.push(b);
      break;
    }
  }
  return pairs;
}
const SPLITS = ["train", "validation", "retrospective"] as const;
function eventsBySplit(frames: Frame[], t: Trial, h: number) {
  const events = selectEvents(frames, t.active, h);
  return Object.fromEntries(
    SPLITS.map((s) => [
      s,
      events.filter((i) => splitAt(frames[i].asOf) === s && splitAt(frames[i].asOf + (h + 1) * H) === s),
    ]),
  ) as Record<(typeof SPLITS)[number], number[]>;
}
function returnRow(frames: Frame[], t: Trial, h: number, split: (typeof SPLITS)[number], idx: number[]) {
  const signal = idx.flatMap((i) => {
    const x = trade(frames, i, h, t.direction);
    return x ? [x] : [];
  });
  const pairs = matched(frames, idx, h, t.direction, split);
  const cmp = comparePairs(
    pairs.map(({ i, j }) => ({
      signal: trade(frames, i, h, t.direction)!,
      control: trade(frames, j, h, t.direction)!,
      cluster: monthOf(frames[i].asOf),
    })),
  );
  const stats = summarize(signal);
  const high = signal.flatMap((x) => (x.net == null ? [] : [x.net + RULES.cost - 0.003]));
  return {
    family: t.family,
    id: t.id,
    description: t.description,
    direction: t.direction,
    horizon: h,
    split,
    stats,
    matched: cmp,
    meanNetAtCost3: high.length ? high.reduce((a, b) => a + b, 0) / high.length : null,
    pairs,
    q: null as number | null,
  };
}

// ---- A, B, F: returns ----
type Row = ReturnType<typeof returnRow>;
const rows: Row[] = [];
for (const t of worlds.A0.trials) {
  for (const h of RULES.horizons) {
    const ev = eventsBySplit(F, t, h);
    for (const s of SPLITS) rows.push(returnRow(F, t, h, s, ev[s]));
  }
  log({ trial: `${t.family}:${t.id}`, rows: rows.length });
}
for (const family of new Set(rows.map((r) => r.family))) {
  const list = rows.filter((r) => r.family === family);
  const q = bhAdjust(list.map((r) => r.matched.p));
  list.forEach((r, k) => (r.q = q[k]));
}
// the drift variants: the registered 24-hour rows of every hypothesis, per split
const driftRows: Record<string, ReturnType<typeof returnRow>[]> = {};
for (const key of ["A1", "A2"] as const) {
  const w = worlds[key];
  driftRows[key] = w.trials.flatMap((t) => {
    const ev = eventsBySplit(w.frames, t, 24);
    return SPLITS.map((s) => returnRow(w.frames, t, 24, s, ev[s]));
  });
  const prim = driftRows[key].filter((r) => r.family.startsWith("PRIMARY") && r.split === "retrospective");
  const q = bhAdjust(prim.map((r) => r.matched.p));
  prim.forEach((r, k) => (r.q = q[k]));
  log({ driftVariant: key, rows: driftRows[key].length });
}
const primaryQ = (() => {
  const prim = rows.filter((r) => r.family.startsWith("PRIMARY") && r.horizon === 24 && r.split === "retrospective");
  const q = bhAdjust(prim.map((r) => r.matched.p));
  return new Map(prim.map((r, k) => [`${r.family}:${r.id}`, q[k]]));
})();

// ---- gate ----
const sign = (x: number | null | undefined) => (x == null ? 0 : Math.sign(x));
function verdict(t: { family: string; id: string }) {
  const at = (s: string, list = rows) =>
    list.find((r) => r.family === t.family && r.id === t.id && r.horizon === 24 && r.split === s)!;
  const retro = at("retrospective"),
    total = SPLITS.reduce((n, s) => n + at(s).matched.n, 0);
  const edge = retro.matched.edge;
  const checks = {
    events100: total >= 100,
    retro30: retro.matched.n >= 30,
    q05: retro.q != null && retro.q < 0.05,
    clusterLowerAbove0: (retro.matched.clusterCi95?.[0] ?? -Infinity) > 0,
    splitsSameSign: edge != null && edge > 0 && SPLITS.every((s) => sign(at(s).matched.edge) === 1),
    driftSameSign: (["A1", "A2"] as const).every((k) => sign(at("retrospective", driftRows[k])?.matched.edge) === sign(edge)),
    cost3SameSign: sign(retro.meanNetAtCost3) === sign(edge),
  };
  const pass = Object.values(checks).every(Boolean);
  return {
    checks,
    verdict: pass
      ? "有优势（回顾性，待前瞻）"
      : total < 100 || retro.matched.n < 30
        ? "样本不足"
        : "无可证明优势",
  };
}
const verdicts = worlds.A0.trials.map((t) => ({ family: t.family, id: t.id, description: t.description, ...verdict(t) }));
log({ verdicts: verdicts.map((v) => `${v.family}:${v.id} ${v.verdict}`) });

// ---- C: entry timing ----
const fiveOpen = (t: number) => five.get(t)?.o ?? null;
function entryTrade(decision: number, step: number, h: number, dir: 1 | -1) {
  const entry = (Math.floor(decision / step) + 1) * step,
    exit = entry + h * H;
  if (!(entry > decision)) throw new Error("entry not after decision");
  const a = fiveOpen(entry),
    b = fiveOpen(exit);
  return a && b ? { entry, net: dir * (b / a - 1) - RULES.cost } : null;
}
const entryTiming = worlds.A0.trials
  .filter((t) => t.family.startsWith("PRIMARY") || t.family === "LONG80")
  .map((t) => {
    const byStep: Record<string, unknown> = {};
    for (const step of [300, 900, 3600]) {
      const all: number[] = [],
        retro: number[] = [],
        clusters: number[] = [];
      for (const s of SPLITS) {
        const r = rows.find((x) => x.family === t.family && x.id === t.id && x.horizon === 24 && x.split === s)!;
        for (const { i, j } of r.pairs) {
          const a = entryTrade(F[i].asOf, step, 24, t.direction),
            b = entryTrade(F[j].asOf, step, 24, t.direction);
          if (!a || !b) continue;
          all.push(a.net - b.net);
          clusters.push(monthOf(F[i].asOf));
          if (s === "retrospective") retro.push(a.net - b.net);
        }
      }
      byStep[`${step / 60}m`] = { all: pairedTest(all, clusters), retrospective: pairedTest(retro) };
    }
    return { family: t.family, id: t.id, ...byStep };
  });
log({ entryTiming: entryTiming.length });

// ---- D: risk endpoints ----
function endpoints(i: number, h: number) {
  const f = F[i];
  const entry = (Math.floor(f.asOf / H) + 1) * H,
    exit = entry + h * H;
  const first = five.get(entry);
  if (!first || f.sigma == null || f.price == null) return null;
  let low = Infinity,
    up: number | null = null,
    down: number | null = null,
    unclear = false;
  const band = f.sigma * Math.sqrt(h),
    hi = first.o * Math.exp(band),
    lo = first.o * Math.exp(-band);
  for (let t = entry; t < exit; t += 300) {
    const b = five.get(t);
    if (!b) return null;
    low = Math.min(low, b.l);
    if (up == null && down == null) {
      const u = b.h >= hi,
        dn = b.l <= lo;
      if (u && dn) unclear = true;
      if (u) up = t;
      if (dn) down = t;
    }
  }
  const rets: number[] = [];
  for (let t = entry; t < exit; t += H) {
    const a = bars.get(t),
      b = bars.get(t + H);
    if (a && b) rets.push(Math.log(b.o / a.o));
  }
  const g = F[i + h];
  const oiAfter =
    g && g.asOf - f.asOf === h * H && g.oi.value != null && f.oi.value != null ? g.oi.value / f.oi.value - 1 : null;
  return {
    mae: low / first.o - 1,
    volx: rets.length >= h * 0.9 && mad(rets) != null ? mad(rets)! / f.sigma : null,
    downFirst: unclear ? null : down != null && (up == null || down < up) ? 1 : up != null ? 0 : null,
    oiAfter,
  };
}
const ENDPOINTS = ["mae", "volx", "downFirst", "oiAfter"] as const;
const risk = worlds.A0.trials.flatMap((t) =>
  [24, 72].flatMap((h) => {
    const ev = eventsBySplit(F, t, h);
    return (["all", "retrospective"] as const).map((scope) => {
      const pairs = (scope === "all" ? SPLITS : (["retrospective"] as const)).flatMap((s) =>
        matched(F, ev[s], h, t.direction, s),
      );
      const out: Record<string, unknown> = { family: t.family, id: t.id, horizon: h, scope, pairs: pairs.length };
      for (const k of ENDPOINTS) {
        const diff: number[] = [],
          cl: number[] = [];
        const sig: number[] = [];
        for (const { i, j } of pairs) {
          const a = endpoints(i, h)?.[k],
            b = endpoints(j, h)?.[k];
          if (a == null || b == null) continue;
          diff.push(a - b);
          sig.push(a);
          cl.push(monthOf(F[i].asOf));
        }
        out[k] = { signalMean: sig.length ? sig.reduce((x, y) => x + y, 0) / sig.length : null, ...pairedTest(diff, cl) };
      }
      return out;
    });
  }),
);
for (const family of new Set(risk.map((r) => r.family as string))) {
  const tests = risk
    .filter((r) => r.family === family)
    .flatMap((r) => ENDPOINTS.map((k) => r[k] as { p: number | null; q?: number | null }));
  const q = bhAdjust(tests.map((x) => x.p));
  tests.forEach((x, k) => (x.q = q[k]));
}
log({ risk: risk.length });

// ---- E: audits ----
const smdOf = (a: number[], b: number[]) => {
  const m = (x: number[]) => x.reduce((s, v) => s + v, 0) / x.length;
  const v = (x: number[]) => {
    const mm = m(x);
    return x.reduce((s, y) => s + (y - mm) ** 2, 0) / Math.max(1, x.length - 1);
  };
  return a.length > 1 && b.length > 1 ? (m(a) - m(b)) / Math.sqrt((v(a) + v(b)) / 2 || 1) : null;
};
const covariates: [string, (f: Frame) => number | null][] = [
  ["z24", (f) => f.z24],
  ["z168", (f) => f.z168],
  ["logSigma", (f) => (f.sigma ? Math.log(f.sigma) : null)],
  ["utcHour", (f) => Math.floor(f.asOf / H) % 24],
  ["oiChange24", (f) => f.oi.change24],
  ["fundingF8", (f) => f.funding?.f8 ?? null],
];
const matchingQuality = rows
  .filter((r) => r.horizon === 24 && r.split === "retrospective")
  .map((r) => {
    const all = rows.filter((x) => x.family === r.family && x.id === r.id && x.horizon === 24).flatMap((x) => x.pairs);
    const smd = Object.fromEntries(
      covariates.map(([name, fn]) => {
        const ok = all.filter(({ i, j }) => fn(F[i]) != null && fn(F[j]) != null);
        return [name, smdOf(ok.map(({ i }) => fn(F[i])!), ok.map(({ j }) => fn(F[j])!))];
      }),
    );
    return {
      family: r.family,
      id: r.id,
      pairs: all.length,
      smd,
      flagged: Object.entries(smd).filter(([, v]) => v != null && Math.abs(v) > 0.1).map(([k]) => k),
    };
  });
const clustering = rows
  .filter((r) => r.horizon === 24 && r.split === "retrospective")
  .map((r) => {
    const all = rows.filter((x) => x.family === r.family && x.id === r.id && x.horizon === 24).flatMap((x) => x.pairs);
    const diff: number[] = [],
      wk: number[] = [],
      mo: number[] = [];
    for (const { i, j } of all) {
      const a = trade(F, i, 24, r.direction)?.net,
        b = trade(F, j, 24, r.direction)?.net;
      if (a == null || b == null) continue;
      diff.push(a - b);
      wk.push(weekOf(F[i].asOf));
      mo.push(monthOf(F[i].asOf));
    }
    const width = (ci: number[] | null) => (ci ? ci[1] - ci[0] : null);
    return {
      family: r.family,
      id: r.id,
      n: diff.length,
      iid: width(interval(diff)),
      week: width(clusterInterval(diff, wk)),
      month: width(clusterInterval(diff, mo)),
    };
  });
const missingBias = (() => {
  const fwd = (i: number) => trade(F, i, 24, 1)?.gross ?? null;
  const groups = { complete: [] as number[], missingAccounts: [] as number[] };
  for (let i = 0; i < F.length; i += 24) {
    const r = fwd(i);
    if (r == null) continue;
    (F[i].accounts.all.share ? groups.complete : groups.missingAccounts).push(r);
  }
  const m = (x: number[]) => (x.length ? x.reduce((s, v) => s + v, 0) / x.length : null);
  const sd = (x: number[]) => {
    const mm = m(x)!;
    return Math.sqrt(x.reduce((s, y) => s + (y - mm) ** 2, 0) / Math.max(1, x.length - 1));
  };
  const a = groups.complete,
    b = groups.missingAccounts;
  const t = b.length > 1 ? (m(b)! - m(a)!) / Math.sqrt(sd(a) ** 2 / a.length + sd(b) ** 2 / b.length) : null;
  const perHypothesis = worlds.A0.trials.map((tr) => {
    const ev = selectEvents(F, tr.active, 24);
    return {
      family: tr.family,
      id: tr.id,
      events: ev.length,
      anyMissingShare: ev.length ? ev.filter((i) => F[i].missing.length > 0).length / ev.length : null,
    };
  });
  return {
    sampling: "每 24 小时取一个时点，之后 24 小时多头毛收益",
    complete: { n: a.length, mean: m(a) },
    missingAccounts: { n: b.length, mean: m(b) },
    welchT: t,
    perHypothesis,
  };
})();
log({ audits: true });

// ---- report ----
const strip = (r: Row) => {
  const { pairs, ...rest } = r;
  return { ...rest, pairs: pairs.length };
};
const report = {
  id: VERSION,
  version: VERSION,
  createdAt: Math.floor(Date.now() / 1000),
  generatedAt: new Date().toISOString(),
  engineVersion: ENGINE_VERSION,
  v2Version: V2.version,
  coverageEnd: new Date(end * 1000).toISOString(),
  codeCommit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  registration: "docs/pmi/RESEARCH_REGISTRATION.md#研究登记-pmi-study-120",
  data: {
    fiveMinute: JSON.parse(fs.readFileSync("data/pmi-5m/manifest.json", "utf8")).rows,
    drift: { archiveSlots: drifted.rows, judged: drifted.judged, shiftedPlus300: drifted.shifted.size },
    fundingLast: funding.at(-1)?.t ?? null,
  },
  verdict: verdicts.some((v) => v.verdict.startsWith("有优势"))
    ? "有回顾性通过的假设，尚未前瞻验证，不作交易建议"
    : "尚无经过全部门槛及前瞻验证的交易优势",
  verdicts,
  primaryQ: Object.fromEntries(primaryQ),
  rows: rows.map(strip),
  drift: Object.fromEntries(Object.entries(driftRows).map(([k, v]) => [k, v.map(strip)])),
  entryTiming,
  risk,
  audits: { matchingQuality, clustering, missingBias },
  forwardValidated: false,
  performance: { elapsedMs: Date.now() - started, rssMB: process.memoryUsage().rss / 1048576 },
};
const json = JSON.stringify(report, null, 1);
fs.writeFileSync("docs/pmi/results/research-1.2.0.json", json + "\n");
d.prepare("INSERT OR REPLACE INTO pmi_reports VALUES (?,?,?)").run(VERSION, report.createdAt, json);

// ---- markdown summary ----
const pct = (x: number | null | undefined, k = 3) => (x == null ? "—" : `${(x * 100).toFixed(k)}%`);
const num = (x: number | null | undefined, k = 3) => (x == null ? "—" : x.toFixed(k));
const md: string[] = [
  `# PMI 研究 ${VERSION}`,
  "",
  `${report.verdict}。${report.generatedAt}，规则 ${ENGINE_VERSION}。登记见 \`docs/pmi/RESEARCH_REGISTRATION.md\`“研究登记 pmi-study-1.2.0”。全部为回顾性结果，前瞻验证未开始。`,
  "",
  `数据：5 分钟 K 线 ${report.data.fiveMinute} 根；归档 metrics ${drifted.rows} 个时点，可判定 ${drifted.judged}，判为 +300 秒 ${drifted.shifted.size}。`,
  "",
  "## 判定（24 小时、最终回顾期、匹配对照）",
  "",
  "|族|假设|事件（回顾）|对照差|月整群区间|q|三段同号|漂移同号|结论|",
  "|---|---|---|---|---|---|---|---|---|",
  ...verdicts.map((v) => {
    const r = rows.find((x) => x.family === v.family && x.id === v.id && x.horizon === 24 && x.split === "retrospective")!;
    const ci = r.matched.clusterCi95;
    return `|${v.family}|${v.description}|${r.matched.n}|${pct(r.matched.edge)}|${ci ? `${pct(ci[0])} ~ ${pct(ci[1])}` : "—"}|${num(r.q)}|${v.checks.splitsSameSign ? "是" : "否"}|${v.checks.driftSameSign ? "是" : "否"}|${v.verdict}|`;
  }),
  "",
  "## A 标签漂移敏感性（24 小时、最终回顾期）",
  "",
  "|假设|A0 事件 / 对照差|A1 事件 / 对照差|A2 事件 / 对照差|",
  "|---|---|---|---|",
  ...worlds.A0.trials.map((t) => {
    const cell = (list: Row[]) => {
      const r = list.find((x) => x.family === t.family && x.id === t.id && x.horizon === 24 && x.split === "retrospective");
      return r ? `${r.matched.n} / ${pct(r.matched.edge)}` : "—";
    };
    return `|${t.family}:${t.id}|${cell(rows)}|${cell(driftRows.A1)}|${cell(driftRows.A2)}|`;
  }),
  "",
  "## C 入场时点（全部切分合并，对照差；入场都严格晚于决策时点）",
  "",
  "|假设|5 分钟后|15 分钟后|下一小时|",
  "|---|---|---|---|",
  ...entryTiming.map((e) => {
    const c = (k: string) => {
      const x = (e as unknown as Record<string, { all: { n: number; edge: number | null; p: number | null } }>)[k].all;
      return `${x.n} / ${pct(x.edge)} / p ${num(x.p)}`;
    };
    return `|${e.family}:${e.id}|${c("5m")}|${c("15m")}|${c("60m")}|`;
  }),
  "",
  "## D 风险终点（24 小时，全部切分合并：信号均值，对照差，q）",
  "",
  "|假设|最大不利（多头视角）|波动扩张倍数|先碰下边的比例|之后 OI 变化|",
  "|---|---|---|---|---|",
  ...risk
    .filter((r) => r.horizon === 24 && r.scope === "all")
    .map((r) => {
      const c = (k: string, f: (x: number | null) => string) => {
        const x = r[k] as { signalMean: number | null; edge: number | null; q?: number | null };
        return `${f(x.signalMean)}，${f(x.edge)}，q ${num(x.q ?? null)}`;
      };
      return `|${r.family}:${r.id}|${c("mae", (x) => pct(x, 2))}|${c("volx", (x) => num(x, 2))}|${c("downFirst", (x) => pct(x, 1))}|${c("oiAfter", (x) => pct(x, 2))}|`;
    }),
  "",
  "## E 审计",
  "",
  `匹配质量（|SMD| > 0.1 的协变量）：${matchingQuality.filter((m) => m.flagged.length).map((m) => `${m.family}:${m.id}（${m.flagged.join("、")}）`).join("；") || "无"}。`,
  "",
  `时间聚类（24 小时对照差 95% 区间宽度，逐笔 / 按周 / 按月）：${clustering.map((c) => `${c.family}:${c.id} ${pct(c.iid, 2)} / ${pct(c.week, 2)} / ${pct(c.month, 2)}`).join("；")}。`,
  "",
  `缺失偏差：账户读数完整的时点 ${missingBias.complete.n} 个，之后 24 小时平均 ${pct(missingBias.complete.mean, 2)}；缺失的 ${missingBias.missingAccounts.n} 个，平均 ${pct(missingBias.missingAccounts.mean, 2)}，Welch t ${num(missingBias.welchT, 2)}。`,
  "",
  "## 前瞻",
  "",
  "未开始。协议见登记 G 节：只用服务器 `pmi_live_decisions`（2026-12-09 起），3 / 6 / 12 个月复核。",
  "",
];
fs.writeFileSync("docs/pmi/results/PMI_RESEARCH-1.2.0.md", md.join("\n"));
log({ written: true, elapsedMs: Date.now() - started, rssMB: process.memoryUsage().rss / 1048576 });
