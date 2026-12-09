/**
 * Concurrency check for the PMI request path against a running local production build.
 *
 *   PMI_BASE_URL=http://localhost:3101 SERVER_PID=<next-server pid> \
 *     node --experimental-strip-types scripts/research-data/pmi-load.ts [--concurrency 20,50] [--seconds 30]
 *
 * Phase 1 measures the existing pages' endpoints (/api/plan, /api/watch) alone; each later phase runs the
 * same stream of existing requests while `concurrency` clients hit /api/perp/dashboard and /api/perp/series
 * (live, stored-window replays, and replays older than the window, which must answer "computing" instead of
 * running the engine). Every request sends its own X-Forwarded-For so the per-IP limiter never answers
 * (a 429 is fast and would hide the load); this is the worst case, many visitors at once. The server's RSS and CPU are sampled with `ps`. Results go to docs/pmi/results/load.json.
 */
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const base = process.env.PMI_BASE_URL ?? "http://localhost:3101";
const pid = process.env.SERVER_PID;
const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const levels = arg("concurrency", "20,50").split(",").map(Number);
const seconds = Number(arg("seconds", "30"));
/**
 * Milliseconds each PMI client waits between its requests. 0 is a flood (the saturation point of one
 * event loop); the page's own rhythm is three requests a minute per open tab, so 20000 is a visitor.
 */
const pace = Number(arg("pace", "0"));
const now = Math.floor(Date.now() / 1000);

type Sample = { path: string; ms: number; status: number; computing: boolean };
async function hit(path: string, ip: string): Promise<Sample> {
  const t0 = performance.now();
  try {
    const r = await fetch(base + path, { headers: { "x-forwarded-for": ip } });
    const body = await r.text();
    return {
      path,
      ms: performance.now() - t0,
      status: r.status,
      computing: body.includes('"status":"computing"'),
    };
  } catch {
    return { path, ms: performance.now() - t0, status: 0, computing: false };
  }
}
const legacy = ["/api/plan?coin=BTC&fw=4h", "/api/watch?coin=BTC"];
const rand = (n: number) => Math.floor(Math.random() * n);
function perpPath() {
  const days = [1, 7, 30, 90][rand(4)];
  const kind = rand(3);
  // live, a point inside the 95-day stored window, or one far older than it
  const asOf =
    kind === 0 ? null : kind === 1 ? now - (2 + rand(80)) * 86400 : now - (200 + rand(700)) * 86400;
  const q = `coin=BTC&tf=1h&days=${days}${asOf == null ? "" : `&asOf=${asOf}`}`;
  return `/api/perp/${rand(2) ? "dashboard" : "series"}?${q}`;
}
let visitor = 0;
const nextIp = () => {
  const n = ++visitor;
  return `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
};
async function stream(paths: () => string, until: number, clients: number, wait = 0) {
  const out: Sample[] = [];
  await Promise.all(
    Array.from({ length: clients }, async (_, c) => {
      // spread paced clients over the first interval instead of starting them together
      if (wait) await new Promise((r) => setTimeout(r, (c / clients) * wait));
      while (Date.now() < until) {
        out.push(await hit(paths(), nextIp()));
        if (wait) await new Promise((r) => setTimeout(r, wait));
      }
    }),
  );
  return out;
}
function sampleServer(until: number) {
  const rows: { rssMb: number; cpu: number }[] = [];
  if (!pid) return Promise.resolve(rows);
  return new Promise<typeof rows>((resolve) => {
    const id = setInterval(() => {
      try {
        const [rss, cpu] = execFileSync("ps", ["-o", "rss=,%cpu=", "-p", pid]).toString().trim().split(/\s+/).map(Number);
        rows.push({ rssMb: rss / 1024, cpu });
      } catch {
        /* the server went away: keep what was sampled */
      }
      if (Date.now() >= until) {
        clearInterval(id);
        resolve(rows);
      }
    }, 500);
  });
}
const q = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null;
};
function summary(samples: Sample[]) {
  const ms = samples.map((s) => s.ms);
  const by = (k: number) => samples.filter((s) => s.status === k).length;
  return {
    n: samples.length,
    p50: q(ms, 0.5),
    p95: q(ms, 0.95),
    max: q(ms, 1),
    ok: by(200),
    computing202: by(202),
    limited429: by(429),
    errors: samples.filter((s) => s.status === 0 || s.status >= 500).length,
  };
}
function server(rows: { rssMb: number; cpu: number }[]) {
  return {
    samples: rows.length,
    rssMbMax: q(rows.map((r) => r.rssMb), 1),
    rssMbP50: q(rows.map((r) => r.rssMb), 0.5),
    cpuP50: q(rows.map((r) => r.cpu), 0.5),
    cpuMax: q(rows.map((r) => r.cpu), 1),
  };
}

// warm both paths once so the first compile / cache fill is not counted
for (const p of [...legacy, "/api/perp/dashboard?coin=BTC&tf=1h", "/api/perp/series?coin=BTC&tf=1h&days=7"])
  await hit(p, nextIp());

const phases: Record<string, unknown>[] = [];
{
  const until = Date.now() + seconds * 1000;
  const [samples, srv] = await Promise.all([
    stream(() => legacy[rand(2)], until, 4),
    sampleServer(until),
  ]);
  phases.push({ phase: "existing endpoints alone", concurrency: 0, existing: summary(samples), server: server(srv) });
}
for (const c of levels) {
  const until = Date.now() + seconds * 1000;
  const [samples, perp, srv] = await Promise.all([
    stream(() => legacy[rand(2)], until, 4),
    stream(perpPath, until, c, pace),
    sampleServer(until),
  ]);
  phases.push({
    phase: `existing endpoints + ${c} PMI clients${pace ? ` (one request every ${pace / 1000} s each)` : " (flood)"}`,
    concurrency: c,
    paceMs: pace,
    existing: summary(samples),
    perp: summary(perp),
    perpOlderThanWindow: summary(perp.filter((s) => /asOf=(\d+)/.test(s.path) && now - Number(s.path.match(/asOf=(\d+)/)![1]) > 95 * 86400)),
    server: server(srv),
  });
}
const alone = (phases[0].existing as { p95: number }).p95;
const result = {
  measuredAt: new Date().toISOString(),
  base,
  seconds,
  note: "本机生产构建、复制出的本地数据库、SL_BACKGROUND_JOBS=0；不是生产服务器实测。",
  phases,
  existingP95Increase: phases.slice(1).map((p) => ({
    concurrency: p.concurrency,
    ratio: alone ? (p.existing as { p95: number }).p95 / alone - 1 : null,
  })),
};
const out = arg("out", "docs/pmi/results/load.json");
fs.mkdirSync("docs/pmi/results", { recursive: true });
fs.writeFileSync(out, JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify(result, null, 2));
