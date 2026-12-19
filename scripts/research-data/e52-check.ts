/**
 * E52 辅助：按页面同样的算法（最近 WIN 根，默认 600）逐根重算缠论，列出每个买卖点第一次出现的时刻、当时收盘价、后来有没有消失。
 *   TZH=-8 node --experimental-strip-types scripts/research-data/e52-check.ts <dataDir>/e31/ETH.json h1 3600 2026-11-28T00:00:00Z 2026-12-18T23:59:00Z
 * TZH = 显示时区（小时），默认 8（北京）。
 */
import { readFileSync } from "node:fs";
import { computeChan } from "../../src/lib/ta/chan.ts";
const [file, key, step, fromS, toS] = process.argv.slice(2);
const rows: number[][] = JSON.parse(readFileSync(file, "utf8"))[key];
const b = rows.map((r) => ({ t: r[0], o: r[1], h: r[2], l: r[3], c: r[4], v: r[5] }));
const from = Date.parse(fromS) / 1000, to = Date.parse(toS) / 1000, st = Number(step);
const bj = (t: number) => new Date((t + Number(process.env.TZH ?? 8) * 3600) * 1000).toISOString().slice(5, 16).replace("T", " ");
const seen = new Map<string, { first: number; last: number; price: number; pt: number }>();
const k0 = b.findIndex((x) => x.t >= from), k1 = b.findIndex((x) => x.t >= to);
for (let k = k0; k < (k1 < 0 ? b.length : k1); k++) {
  const off = Math.max(0, k - Number(process.env.WIN ?? 600) + 1);
  const res = computeChan(b.slice(off, k + 1));
  for (const p of res.points) {
    if (p.t < from) continue;
    const id = p.type + "|" + p.t;
    const s = seen.get(id);
    if (s) s.last = k; else seen.set(id, { first: k, last: k, price: p.price, pt: p.t });
  }
}
const end = (k1 < 0 ? b.length : k1) - 1;
for (const [id, s] of [...seen].sort((a, b) => a[1].pt - b[1].pt))
  console.log(`${id.split("|")[0]} ${s.price}  标在 ${bj(s.pt)}  第一次出现：${bj(b[s.first].t + st)} 收盘，当时收盘价 ${b[s.first].c}  ${s.last < end ? `后来在 ${bj(b[s.last].t + st)} 之后消失` : "到最后还在"}`);
