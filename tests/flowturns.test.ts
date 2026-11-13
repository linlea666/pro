import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FlowDay } from "../src/lib/flows/stats.ts";
import { flowTurnAt, knownAt, runsAt, turnHistory, turnLines, turnTitle, TURN_RULES } from "../src/lib/flows/turns.ts";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sl-fa-"));
process.env.LOG_LEVEL = "error";
process.env.MASTER_KEY = "ab".repeat(32);
const { pickFlowTurn, turnKey, flowAlertSubject, mergeFlowAlertConfig, DEFAULT_FLOW_ALERT } = await import("../src/lib/server/flowalert.ts");
const { flowsBehind } = await import("../src/lib/data/flows.ts");

const day = (i: number) => new Date(Date.UTC(2026, 7, 3) + i * 86400_000).toISOString().slice(0, 10);
/** millions of USD, one per (calendar) day */
const flows = (m: number[]): FlowDay[] => m.map((x, i) => ({ day: day(i), flow: x * 1e6, aum: 1e11, perEtf: null }));

test("runs skip flat days without breaking, and see the opposite run before", () => {
  // 8/10–8/14 2026 in miniature: −145, +5 (flat), −61, −131, −58, then +298
  const d = flows([-145, 5, -61, -131, -58, 298]);
  const r = runsAt(d, 5)!;
  assert.deepEqual([r.cur.side, r.cur.n], [1, 1]);
  assert.equal(r.prev!.n, 4);
  assert.equal(Math.round(r.prev!.sum / 1e6), -395);
  assert.equal(r.prev!.from, day(0));
  assert.equal(runsAt(d, 1), null);
});

test("a turn: first day over the bar, then the 2nd and 3rd day by their sum", () => {
  const d = flows([-100, -80, -60, 298, 189, 517, 606]);
  const a = flowTurnAt(d, 3)!;
  assert.equal(a.kind, "first");
  assert.equal(a.big, true);
  assert.equal(turnTitle(a), "连续 3 天净流出后转为净流入 +2.98 亿美元");
  assert.equal(flowTurnAt(d, 4)!.kind, "confirm2");
  assert.equal(flowTurnAt(d, 5)!.kind, "confirm3");
  assert.equal(flowTurnAt(d, 6), null);
  assert.match(turnTitle(flowTurnAt(d, 5)!), /^连续 3 天净流入（合计 \+10\.04 亿美元），之前连续 3 天流出$/);
  // too short a run before, or too small a first day
  assert.equal(flowTurnAt(flows([-100, -80, 298]), 2), null);
  assert.equal(flowTurnAt(flows([-100, -80, -60, 40]), 3), null);
  // a small first day does not stop the 2nd day from counting by the sum
  assert.equal(flowTurnAt(flows([-100, -80, -60, 40, 80]), 4)!.kind, "confirm2");
  // the mirror: inflows, then an outflow
  const m = flowTurnAt(flows([120, 90, 60, -70]), 3)!;
  assert.deepEqual([m.kind, m.cur.side, m.big], ["first", -1, false]);
});

test("history counts earlier turns of the same kind and side only, from the time the number is out", () => {
  const d = flows([-100, -80, -60, 200, 50, 50, -90, -90, -90, 300, 10, -80, -80, -80, 150]);
  const price = (t: number) => 100 + (t - knownAt(day(0))) / 86400;
  const h = turnHistory(d, "first", 1, price, day(14));
  assert.deepEqual(h.cases.map((c) => c.day), [day(3), day(9)]);
  assert.ok(Math.abs(h.cases[0].after[0]! - 7 / 103) < 1e-9);
  assert.equal(h.upPct[0], 100);
  const lines = turnLines(flowTurnAt(d, 14)!, h);
  assert.ok(lines.some((l) => l.includes("2024-01 起 2 次")));
  assert.ok(lines.some((l) => l.includes("不说明接下来会涨或跌")));
});

test("the alert: latest day only, once, not when stale, and the kinds can be switched off", () => {
  const d = flows([-100, -80, -60, 298]);
  const now = knownAt(day(3)) + 3600;
  const x = pickFlowTurn(d, DEFAULT_FLOW_ALERT, {}, now)!;
  assert.equal(x.kind, "first");
  assert.equal(flowAlertSubject(x), "ETF 转向：连续 3 天净流出后转为净流入 +2.98 亿美元");
  assert.equal(pickFlowTurn(d, DEFAULT_FLOW_ALERT, { [turnKey(x)]: now }, now), null);
  assert.equal(pickFlowTurn(d, DEFAULT_FLOW_ALERT, {}, now + 4 * 86400), null);
  assert.equal(pickFlowTurn(d, { ...DEFAULT_FLOW_ALERT, first: false }, {}, now), null);
  assert.equal(pickFlowTurn(d, { ...DEFAULT_FLOW_ALERT, firstMin: 3e8 }, {}, now), null);
  assert.match(flowAlertSubject(flowTurnAt(flows([-100, -80, -60, 298, 189]), 4)!), /^ETF 连续第 2 天：/);
});

test("alert settings are checked", () => {
  const mail = { host: "", port: 465, security: "ssl" as const, user: "", passEnc: null, to: [] as string[], alertsEnabled: false };
  assert.throws(() => mergeFlowAlertConfig({ firstMin: 1e6 }, DEFAULT_FLOW_ALERT, mail), /门槛/);
  assert.throws(() => mergeFlowAlertConfig({ minPrior: 1 }, DEFAULT_FLOW_ALERT, mail), /2–10/);
  assert.throws(() => mergeFlowAlertConfig({ enabled: true }, DEFAULT_FLOW_ALERT, mail), /SMTP/);
  assert.equal(mergeFlowAlertConfig({ to: "a@b.co", minPrior: 5 }, DEFAULT_FLOW_ALERT, mail).minPrior, 5);
  assert.equal(TURN_RULES.flat, 2e7);
});

test("the flow source is behind only when a session is missing, not over a weekend or one holiday", () => {
  const at = (iso: string) => Date.parse(iso) / 1000;
  // Wed 11/11 is out by Thu 12:00 UTC; Thu 11/12 is due on Fri 14:00 UTC
  assert.equal(flowsBehind("2026-11-11", at("2026-11-13T05:00:00Z")), 0);
  assert.equal(flowsBehind("2026-11-11", at("2026-11-13T15:00:00Z")), 1);
  assert.equal(flowsBehind("2026-11-13", at("2026-11-16T15:00:00Z")), 0);
  assert.equal(flowsBehind("2026-11-11", at("2026-11-16T15:00:00Z")), 2);
});
