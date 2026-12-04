import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
// T14 HTTP 实测：非法参数、未来数据隔离、限流、回放与实时时延、服务进程内存。只记录实测值，不设门槛、不虚构指标。
const base = process.env.PMI_BASE_URL ?? 'http://localhost:3101';
const checks: unknown[] = [];
const timed = async (url: string) => {
  const start = performance.now();
  const r = await fetch(url);
  const ms = performance.now() - start;
  return { r, ms };
};
for (const query of ['coin=ETH', 'tf=15m', 'asOf=9999999999999', 'days=10000', 'limit=99999']) {
  const r = await fetch(base + '/api/perp/dashboard?' + query);
  checks.push({ query, status: r.status, body: await r.json() });
  if (r.status !== 400) throw new Error('Invalid input was not rejected with 400: ' + query);
}
// 实时接口（不带 asOf）：第一次冷启动，后两次走缓存
for (const round of [1, 2, 3]) {
  const { r, ms } = await timed(`${base}/api/perp/dashboard?coin=BTC`);
  const body = await r.json();
  if (r.status !== 200) throw new Error('live dashboard HTTP ' + r.status);
  checks.push({
    kind: 'live',
    round,
    status: r.status,
    ms,
    engineFrom: body.engine?.from ?? null,
    inputHash: body.inputHash,
    realtime: body.realtime ?? null,
  });
}
const asOf = Date.parse('2026-08-19T12:15:00Z') / 1000;
let priorHash = '';
for (const outcome of [0, 1, 0]) {
  const { r, ms } = await timed(`${base}/api/perp/dashboard?coin=BTC&asOf=${asOf}&outcome=${outcome}`);
  const body = await r.json();
  if (r.status !== 200) throw new Error('dashboard HTTP ' + r.status);
  checks.push({
    kind: 'replay',
    outcome,
    status: r.status,
    ms,
    hash: body.inputHash,
    containsFuture: body.outcomes !== null,
  });
  if (priorHash && priorHash !== body.inputHash)
    throw new Error('future result opt-in changed past state hash');
  priorHash = body.inputHash;
  if (!outcome && body.outcomes !== null) throw new Error('future leaked by default');
}
const codes: number[] = [];
for (let i = 0; i < 22; i++) {
  const r = await fetch(base + '/api/perp/research?coin=BTC');
  codes.push(r.status);
}
if (!codes.includes(429)) throw new Error('rate limit absent');
checks.push({ rateLimit: codes });
// 服务进程内存：监听端口的进程 RSS（整个 Next 服务，非峰值采样）
let rssMB: number | null = null;
try {
  const port = new URL(base).port || '80';
  const pid = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
    encoding: 'utf8',
  })
    .trim()
    .split(/\s+/)[0];
  const rssKb = Number(execFileSync('ps', ['-o', 'rss=', '-p', pid], { encoding: 'utf8' }).trim());
  if (Number.isFinite(rssKb) && rssKb > 0) rssMB = +(rssKb / 1024).toFixed(1);
} catch {
  rssMB = null;
}
const out = {
  base,
  measuredAt: new Date().toISOString(),
  note: '本机实测，机器同时有其它进程占用内存与交换区；数值只作记录，不是门槛',
  serverRssMB: rssMB,
  checks,
};
fs.writeFileSync('docs/pmi/results/api-checks.json', JSON.stringify(out, null, 2));
console.log(JSON.stringify({ serverRssMB: rssMB, checks }));
