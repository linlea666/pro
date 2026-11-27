import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sl-scenario-alert-"));
const { getDb } = await import("../src/lib/server/db.ts");
const { runScenarioAlerts, SCENARIO_CURSOR } = await import("../src/lib/server/scenarioalert.ts");
const { setSetting, setState, getState } = await import("../src/lib/server/settings.ts");

test("hourly delivery retries missing closes and failed mail, and claims concurrent rounds once", async () => {
  const end = 1800000000;
  const event = { end, title: "首次出现长上影", detail: "试高点 69,000", shape: true };
  const view = { events: [event], last: { t: end - 3600, o: 68000, h: 69000, l: 67000, c: 67400, v: 1 }, label: "测试", gap: false, stored: false };
  getDb().prepare("INSERT INTO settings VALUES (?, ?, ?)").run("mail.config", JSON.stringify({ host: "localhost", user: "dev", passEnc: "fixture", to: ["test@example.com"] }), 0);
  setSetting("scenario.email", true);
  setState(SCENARIO_CURSOR, String(end - 3600));
  let sent = 0;
  const deliver = async (subject: string, body: string) => {
    sent++;
    assert.match(subject, /长上影/);
    assert.match(body, /69,000/);
    await new Promise(r => setImmediate(r));
  };
  await runScenarioAlerts(end + 20, async () => ({ ...view, gap: true }), deliver);
  await runScenarioAlerts(end + 20, async () => ({ ...view, stored: true }), deliver);
  assert.equal(sent, 0);
  await assert.rejects(runScenarioAlerts(end + 20, async () => view, async () => { throw Error("模拟 SMTP 失败"); }));
  assert.equal(Number(getState(SCENARIO_CURSOR)), end - 3600);
  await Promise.all([runScenarioAlerts(end + 20, async () => view, deliver), runScenarioAlerts(end + 20, async () => view, deliver)]);
  await runScenarioAlerts(end + 60, async () => view, deliver);
  assert.equal(sent, 1);
  assert.equal(Number(getState(SCENARIO_CURSOR)), end);
});
