import { BEYOND_ATR, KEY_LEVEL_ORDER, MERGE_ATR, keyLevelName, pickLevels, type KeyLevel, type KeyLevelKind, type WatchSide, type WatchStateName } from "./watch.ts";

/**
 * The watch written up as a playbook, the way traders post one: the key zone above and the one below, what to
 * wait for at each, where the idea is wrong, what a close through the zone means, and what changed at the last
 * state change. Nothing is decided here: every state, level and stop is the watch's own (watchState), only
 * arranged so a beginner sees it at a glance. Neither side is preferred; both are always shown. Pure functions.
 */

/** the word for a state on one side (dir 1: longs at a key low; −1: shorts at a key high) */
export function stateWord(state: WatchStateName, dir: 1 | -1 = 1): string {
  switch (state) {
    case "falling":
      return dir > 0 ? "别接" : "别急着空";
    case "watching":
      return "观察";
    case "turned":
      return dir > 0 ? "已转强" : "已转弱";
    case "near":
      return "靠近";
    default:
      return "远离";
  }
}

/** The candidate levels merged into the watched one (within MERGE_ATR): its price range and names. */
export interface PlayZone {
  lo: number;
  hi: number;
  /** the kinds merged into it, in KEY_LEVEL_ORDER, and their names on this side */
  kinds: KeyLevelKind[];
  names: string[];
}

/** One side's case: the lower zone (dir 1, longs) or the upper one (−1, shorts). */
export interface PlayCase {
  dir: 1 | -1;
  /** the level the watch measures against (its event's, else the nearest on this side) */
  level: number;
  name: string;
  zone: PlayZone;
  state: WatchStateName;
  /** the last close is BEYOND_ATR through the level: the case is set aside and "after" applies */
  through: boolean;
  /** a close beyond this is through (level ∓ 0.1 hour ATR) */
  breakAt: number;
  /** the next level beyond the zone (null: none known) */
  next: { price: number; name: string } | null;
  /** from the event in progress (null: not touched yet) */
  extreme: number | null;
  bounce: number | null;
  /** the turn's stop once turned, else where the stop would go now */
  stop: number | null;
  /** the turn's entry (turned only) */
  entry: number | null;
  attempt: number;
  /** (level − price) / price, percent */
  distPct: number;
}

export interface PlayChange {
  dir: 1 | -1;
  /** open time of the 15-minute bar at whose close it changed (null: no change within the look-back) */
  t: number | null;
  text: string;
}

export interface Playbook {
  upper: PlayCase | null;
  lower: PlayCase | null;
  /** the case to look at now (the watch's pick), and whether its "after" line applies; null: neither is close */
  lit: { dir: 1 | -1; after: boolean } | null;
  change: PlayChange | null;
}

/** a change is looked for this many 15-minute bars back (one day) */
export const CHANGE_BARS = 96;

/** One side's case from its watch state, the candidate levels on that side (unmerged) and the prices. */
export function playCase(s: WatchSide, cands: KeyLevel[], close: number, price: number): PlayCase | null {
  if (!s.level || !(s.atr1h > 0)) return null;
  const { dir } = s;
  const a = s.atr1h;
  const L = s.level.price;
  const inZone = cands.filter((x) => Math.abs(x.price - L) <= MERGE_ATR * a);
  const prices = [L, ...inZone.map((x) => x.price)];
  const kinds = new Set([s.level.kind, ...inZone.map((x) => x.kind)]);
  const order = KEY_LEVEL_ORDER.filter((k) => kinds.has(k));
  const ev = s.event;
  // the next station is one price has not reached yet: beyond the event's extreme too
  const ref = ev && (ev.extreme - L) * dir < 0 ? ev.extreme : L;
  const next = pickLevels(cands.filter((x) => (ref - x.price) * dir > MERGE_ATR * a), dir, ref, a, 0)[0] ?? null;
  return {
    dir,
    level: L,
    name: s.level.name,
    zone: { lo: Math.min(...prices), hi: Math.max(...prices), kinds: order, names: order.map((k) => keyLevelName(k, dir)) },
    state: s.state,
    through: (L - close) * dir > BEYOND_ATR * a,
    breakAt: L - dir * BEYOND_ATR * a,
    next: next ? { price: next.price, name: keyLevelName(next.kind, dir) } : null,
    extreme: ev ? ev.extreme : null,
    bounce: ev ? ev.bounce : null,
    stop: ev ? (ev.turn && s.state === "turned" ? ev.turn.stop : ev.stop) : null,
    entry: ev?.turn && s.state === "turned" ? ev.turn.entry : null,
    attempt: ev ? ev.attempt : 0,
    distPct: ((L - price) / price) * 100,
  };
}

const fp = (x: number) => (Math.abs(x) >= 1000 ? Math.round(x).toLocaleString("en-US") : Math.abs(x) >= 1 ? String(Math.round(x * 100) / 100) : String(Number(x.toPrecision(4))));
/** a name starting with a digit ("4 小时摆动低点") gets a space before it */
const sp = (name: string) => (/^\d/.test(name) ? ` ${name}` : name);

const WORDS = {
  1: { zone: "支撑区", come: "回踩到这里", dont: "别急着接", turn: "转强", x: "低", better: "更高的低点", other: "反弹高点", cross: "站上", through: "跌破", back: "上方" },
  [-1]: { zone: "压力区", come: "冲到这里", dont: "别急着空", turn: "转弱", x: "高", better: "更低的高点", other: "回落低点", cross: "跌破", through: "冲破", back: "下方" },
} as const;

export const zoneTitle = (dir: 1 | -1) => WORDS[dir].zone;

/** "在现价上方 2.0%" / "在现价下方 1.2%": a zone the price has gone through sits on the other side */
export const distText = (pct: number) => `在现价${pct >= 0 ? "上方" : "下方"} ${Math.abs(pct).toFixed(1)}%`;

/** The case in four short lines: when, what to wait for, where it is wrong, and what a close through it means. */
export function playLines(c: PlayCase): { when: string; wait: string; stop: string; after: string } {
  const w = WORDS[c.dir];
  const touched = c.extreme != null;
  let wait: string;
  if (c.state === "turned" && c.entry != null) wait = `15 分钟已${w.turn}：入场参考 ${fp(c.entry)}`;
  else if (c.state === "watching") wait = `止住了，还没${w.turn}：等收盘${w.cross}${w.other}${c.bounce != null ? ` ${fp(c.bounce)}` : ""}`;
  else if (c.state === "falling") wait = c.through ? `收盘已经${w.through}，还在往${c.dir > 0 ? "下" : "上"}走：${stateWord("falling", c.dir)}` : `还在创新${w.x}：${stateWord("falling", c.dir)}`;
  else wait = `${w.dont}，等 15 分钟${w.turn}：先走出${w.better}，再收盘${w.cross}${w.other}`;
  if (c.attempt > 1 && c.state !== "turned") wait += `（第 ${c.attempt} 次等）`;
  const stop =
    c.stop != null && c.extreme != null
      ? `止损 ${fp(c.stop)}（最新${w.x}点 ${fp(c.extreme)} 之外，留了扫损缓冲）`
      : `止损：到时放在新${w.x}之外，留扫损缓冲`;
  const next = c.next ? `下一站${sp(c.next.name)} ${fp(c.next.price)}，到那里重新等${w.turn}` : `${c.dir > 0 ? "下" : "上"}方一时没有更近的关键位`;
  // once turned, only a new extreme undoes it (watchState), not a close through the level
  const after =
    c.state === "turned" && c.extreme != null
      ? `再创新${w.x}（越过 ${fp(c.extreme)}）→ 这次${w.turn}作废，从新的${w.x}点重新等；碰到止损就认错`
      : c.through
        ? `已经收盘${w.through} ${fp(c.breakAt)}：这条先不看，${next}；收盘回到 ${fp(c.breakAt)} ${w.back} → 回到这条`
        : `收盘${w.through} ${fp(c.breakAt)} → 这条先不看，${next}；收盘回到 ${fp(c.breakAt)} ${w.back} → 回到这条`;
  return { when: touched ? "已经碰到" : w.come, wait, stop, after };
}

/** What the change from `prev` (one bar earlier) to `now` on the same side means, in one sentence. */
export function changeText(prev: WatchSide, now: WatchSide): string {
  const w = WORDS[now.dir];
  const lv = (s: WatchSide) => (s.level ? `${sp(s.level.name)} ${fp(s.level.price)}` : "关键位");
  const head = `「${stateWord(prev.state, now.dir)}」→「${stateWord(now.state, now.dir)}」`;
  const pe = prev.event, ne = now.event;
  if (ne && (!pe || pe.startT !== ne.startT)) return `${head}：碰到${lv(now)}，新的一轮开始`;
  if (pe && !ne) return `${head}：${lv(prev)}这一轮结束了（收盘离开关键位够远，或过了 3 天）`;
  if (pe && ne) {
    if (prev.level && now.level && prev.level.price !== now.level.price) return `要盯的位从${lv(prev)}换成${lv(now)}（价格${now.dir > 0 ? "跌" : "涨"}到了更深的位）`;
    if (ne.attempt > pe.attempt) return `${head}：${w.turn}后又创新${w.x}，从新的${w.x}点重新等（第 ${ne.attempt} 次）`;
    if (now.state === "turned") return `${head}：15 分钟${w.turn}，入场参考 ${fp(ne.turn!.entry)}，止损 ${fp(ne.turn!.stop)}`;
    if (now.state === "watching") return `${head}：${ne.reclaimed ? "扫过后收回" : `不再创新${w.x}，止住了`}`;
    if (now.state === "falling") return `${head}：${(now.distAtr ?? 0) * now.dir > BEYOND_ATR ? `收盘${w.through}了${lv(now)}` : `又创新${w.x} ${fp(ne.extreme)}`}`;
  }
  if (prev.level && now.level && prev.level.price !== now.level.price && prev.state === now.state) return `要盯的位从${lv(prev)}换成${lv(now)}`;
  if (now.state === "near") return `${head}：价格靠近${lv(now)}`;
  return `${head}：价格离开了${lv(prev)}附近`;
}

/** Two snapshots are the same for the playbook: state, level, the event and its attempt. */
export const sameSnap = (a: WatchSide, b: WatchSide) =>
  a.state === b.state && a.level?.price === b.level?.price && a.event?.startT === b.event?.startT && (a.event?.attempt ?? 0) === (b.event?.attempt ?? 0);

/**
 * The last change on side `now.dir`: `at(k)` is that side's watch state at the close of bar n − k (k ≥ 1), `tOf(k)`
 * the open time of bar n − k; looks back CHANGE_BARS bars.
 */
export function lastChange(now: WatchSide, at: (k: number) => WatchSide | null, tOf: (k: number) => number): PlayChange {
  let cur = now;
  for (let k = 1; k <= CHANGE_BARS; k++) {
    const p = at(k);
    if (!p) break;
    if (!sameSnap(p, cur)) return { dir: now.dir, t: tOf(k - 1), text: changeText(p, cur) };
    cur = p;
  }
  return { dir: now.dir, t: null, text: `至少 24 小时没变：一直是「${stateWord(now.state, now.dir)}」${now.level ? `，盯的是${sp(now.level.name)} ${fp(now.level.price)}` : ""}` };
}

/** Text for the command line: the cases from top to bottom, then the change. */
export function playbookText(p: Playbook, price: number): string[] {
  const out: string[] = [];
  const one = (c: PlayCase | null, dir: 1 | -1) => {
    if (!c) return out.push(`${zoneTitle(dir)}：附近没有要盯的关键${dir > 0 ? "低" : "高"}点`);
    const l = playLines(c);
    const z = c.zone.hi - c.zone.lo > 1e-9 ? `${fp(c.zone.lo)}–${fp(c.zone.hi)}` : fp(c.level);
    const lit = p.lit?.dir === dir ? (p.lit.after ? " ← 现在看“之后”" : " ← 现在看这条") : "";
    out.push(`${zoneTitle(dir)} ${z}（${c.zone.names.join(" · ")}，${distText(c.distPct)}）「${stateWord(c.state, dir)}」${lit}`);
    out.push(`  ${l.when} → ${l.wait}；${l.stop}`);
    out.push(`  ${l.after}`);
  };
  one(p.upper, -1);
  out.push(`现价 ${fp(price)}`);
  one(p.lower, 1);
  if (p.change) out.push(`前后变化：${p.change.text}`);
  return out;
}
