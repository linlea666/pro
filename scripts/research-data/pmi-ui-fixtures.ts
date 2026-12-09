/** Deliberately simulated UI acceptance fixtures, never stored in research or served by production. */
import fs from 'node:fs';
import {dashboard} from '../../src/lib/pmi/page.ts';
import {shares} from '../../src/lib/pmi/math.ts';
import {classify} from '../../src/lib/pmi/state.ts';
import {evidence} from '../../src/lib/pmi/evidence.ts';
const base=dashboard(Date.parse('2026-08-19T12:15:00Z')/1000);
if(base.status==='computing')throw new Error(`先在本地算出这个时点：${base.reason}`);
for(const direction of ['up','down'] as const){const d=structuredClone(base);d.simulation=true;d.availability='模拟数据，仅用于验证83%多头在不同市场背景下的显示；非真实行情';const f=d.features;f.accounts.all.share=shares(4.88);f.accounts.all.rank.value=.98;f.accounts.all.change24=4;f.oi.change24=.1;f.oi.rank.value=.8;f.background=direction;f.local=direction;f.z4=direction==='up'?2:-2;f.z24=f.z4;f.z168=f.z4;f.missing=[];for(const key of ['perpFlow','spotFlow'] as const)f[key]={buyShare:.8,imbalance:.6,delta:60,volume:100};f.perpRank.value=.9;f.spotRank.value=.9;d.state=classify(f);d.evidence=evidence(f);d.researchStatus.verdict='模拟界面样本，无统计意义';fs.mkdirSync('docs/pmi/fixtures',{recursive:true});fs.writeFileSync(`docs/pmi/fixtures/simulated-83-${direction}.json`,JSON.stringify(d,null,2));}
