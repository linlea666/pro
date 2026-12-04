"""Public, keyless BTC archives. Atomic cache, SHA256 + ZIP CRC, bounded retries.
Usage: python3 scripts/research-data/pmi-download.py --from 2021-01-01 --to 2026-12-02
No database writes; ingest verified files separately with pmi-import.ts.
"""
import argparse, concurrent.futures, datetime as dt, hashlib, io, json, pathlib, time, urllib.request, urllib.error, zipfile
p=argparse.ArgumentParser();p.add_argument('--from',dest='start',default='2021-01-01');p.add_argument('--to',default='2026-12-02');p.add_argument('--dir',default='data/pmi-archives');p.add_argument('--workers',type=int,default=4);p.add_argument('--kind',choices=['all','bars','r10'],default='all');p.add_argument('--stride',type=int,default=1);a=p.parse_args()
# R10 exact cross-check: 5m klines (with taker buy base/quote volume) for every day in range.
root=pathlib.Path(a.dir);root.mkdir(parents=True,exist_ok=True)
start=dt.date.fromisoformat(a.start);end=dt.date.fromisoformat(a.to)
if start>end or (end-start).days>2557: raise ValueError('range must be 0..7 years')
base='https://data.binance.vision/data/'
paths=[]
# Requested cases first, independent of outcomes.
dates=[start+dt.timedelta(days=i) for i in range((end-start).days+1)]
dates.sort(key=lambda d:(d<dt.date(2026,8,1),-d.toordinal()))
for d in dates: paths.append(f'futures/um/daily/metrics/BTCUSDT/BTCUSDT-metrics-{d}.zip')
months=sorted({d.strftime('%Y-%m') for d in dates})
for m in months:
 for market in ['futures/um','spot']:
  paths.append(f'{market}/monthly/klines/BTCUSDT/1h/BTCUSDT-1h-{m}.zip')
 paths.append(f'futures/um/monthly/fundingRate/BTCUSDT/BTCUSDT-fundingRate-{m}.zip')
# Current month monthly files may not yet exist.
for d in dates:
 if d >= end.replace(day=1)-dt.timedelta(days=31):
  for market in ['futures/um','spot']: paths.append(f'{market}/daily/klines/BTCUSDT/1h/BTCUSDT-1h-{d}.zip')
if a.kind=='r10':
 root=pathlib.Path('data/pmi-r10-5m');root.mkdir(parents=True,exist_ok=True)
 # stride>1 samples every Nth day; the two case months are always taken in full.
 keep=[d for i,d in enumerate(dates) if i%max(1,a.stride)==0 or d.strftime('%Y-%m') in ('2026-08','2025-12')]
 paths=[f'futures/um/daily/klines/BTCUSDT/5m/BTCUSDT-5m-{d}.zip' for d in keep]
def get(url):
 with urllib.request.urlopen(url,timeout=25) as r:return r.read()
def download(path):
 dest=root/(path.replace('/','__'));meta=dest.with_suffix('.json')
 if dest.exists() and meta.exists():
  m=json.loads(meta.read_text())
  if hashlib.sha256(dest.read_bytes()).hexdigest()==m.get('sha256'):return m
 result={'path':path,'url':base+path,'status':'error'}
 for attempt in range(3):
  try:
   b=get(base+path);checksum=get(base+path+'.CHECKSUM').decode().split()[0]
   actual=hashlib.sha256(b).hexdigest()
   if checksum!=actual:raise ValueError('SHA256 mismatch')
   z=zipfile.ZipFile(io.BytesIO(b))
   if len(z.namelist())!=1 or z.testzip():raise ValueError('ZIP CRC or member count')
   rows=z.read(z.namelist()[0]).decode().splitlines()
   result.update(status='ok',sha256=actual,bytes=len(b),lines=len(rows),header=rows[0],sample=rows[1:3],received_at=dt.datetime.now(dt.timezone.utc).isoformat())
   tmp=dest.with_suffix('.tmp');tmp.write_bytes(b);tmp.replace(dest);meta.write_text(json.dumps(result,ensure_ascii=False,indent=2));return result
  except urllib.error.HTTPError as e:
   result.update(status=str(e.code),error=str(e))
   if e.code in [404,451]:break
   time.sleep(2**attempt)
  except Exception as e:result['error']=str(e);time.sleep(2**attempt)
 return result
if a.kind=='bars':paths=[p for p in paths if '/metrics/' not in p]
results=[]
with concurrent.futures.ThreadPoolExecutor(max_workers=max(1,min(a.workers,16))) as pool:
 for result in pool.map(download,paths):
  results.append(result)
  if len(results)%50==0:
   print(json.dumps({'processed':len(results),'total':len(paths),'ok':sum(r['status']=='ok' for r in results)}),flush=True)
  with (root/'progress.jsonl').open('a') as f:f.write(json.dumps(result,ensure_ascii=False)+'\n')
manifest={'scope':'BTCUSDT only; local audit, not production','from':a.start,'to':a.to,'results':results}
(root/('manifest-'+a.kind+'.json')).write_text(json.dumps(manifest,ensure_ascii=False,indent=2))
print(json.dumps({'complete':True,'files':len(results),'ok':sum(r['status']=='ok' for r in results)}))
