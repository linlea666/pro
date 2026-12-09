"""Complete BTCUSDT USD-M perpetual 5-minute klines from data.binance.vision, for pmi-study-1.2.0.

  python3 scripts/research-data/pmi-download-5m.py [--end 2026-12-03]

Monthly archives from 2021-01, daily archives for the days of the last month that has no monthly file yet.
Every zip is checked against the published .CHECKSUM before it is used. Output (git-ignored data/):
  data/pmi-5m/zips/...                  the archives as downloaded
  data/pmi-5m/btcusdt-5m.csv            t,o,h,l,c,v,tbv  (t = open time, Unix seconds), sorted, deduplicated
  data/pmi-5m/manifest.json             file list with sha256, rows and the gaps left
Research only: nothing here is read by the site.
"""
import csv, hashlib, io, json, os, sys, time, urllib.request, zipfile
from datetime import date, timedelta

BASE = "https://data.binance.vision/data/futures/um"
OUT = "data/pmi-5m"
end = date.fromisoformat(sys.argv[sys.argv.index("--end") + 1]) if "--end" in sys.argv else date(2026, 12, 3)
os.makedirs(f"{OUT}/zips", exist_ok=True)


def get(url, tries=5):
    for k in range(tries):
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                return r.read()
        except Exception:
            if k == tries - 1:
                raise
            time.sleep(2 * (k + 1))


def fetch(path):
    local = f"{OUT}/zips/{path.replace('/', '__')}"
    expected = get(f"{BASE}/{path}.CHECKSUM").decode().split()[0]
    if os.path.exists(local) and hashlib.sha256(open(local, "rb").read()).hexdigest() == expected:
        return local, expected
    body = get(f"{BASE}/{path}")
    got = hashlib.sha256(body).hexdigest()
    if got != expected:
        raise SystemExit(f"checksum mismatch: {path}")
    open(local, "wb").write(body)
    return local, expected


paths = []
m = date(2021, 1, 1)
last_full = date(end.year, end.month, 1)
while m < last_full:
    paths.append(f"monthly/klines/BTCUSDT/5m/BTCUSDT-5m-{m:%Y-%m}.zip")
    m = date(m.year + (m.month == 12), m.month % 12 + 1, 1)
d = last_full
while d <= end:
    paths.append(f"daily/klines/BTCUSDT/5m/BTCUSDT-5m-{d:%Y-%m-%d}.zip")
    d += timedelta(days=1)

rows, files = {}, []
for p in paths:
    local, sha = fetch(p)
    with zipfile.ZipFile(local) as z:
        text = z.read(z.namelist()[0]).decode()
    n = 0
    for r in csv.reader(io.StringIO(text)):
        if not r or not r[0].isdigit():
            continue  # header row in newer archives
        t = int(r[0])
        t = t // 1000 if t < 10**14 else t // 1_000_000
        rows[t] = (r[1], r[2], r[3], r[4], r[5], r[9])
        n += 1
    files.append({"path": p, "sha256": sha, "rows": n})
    print(p, n, flush=True)

keys = sorted(rows)
gaps = [(a, b) for a, b in zip(keys, keys[1:]) if b - a != 300]
with open(f"{OUT}/btcusdt-5m.csv", "w") as f:
    f.write("t,o,h,l,c,v,tbv\n")
    for t in keys:
        f.write(f"{t},{','.join(rows[t])}\n")
json.dump(
    {
        "source": BASE,
        "first": keys[0],
        "last": keys[-1],
        "rows": len(keys),
        "gaps": [{"after": a, "before": b, "missingBars": (b - a) // 300 - 1} for a, b in gaps],
        "files": files,
    },
    open(f"{OUT}/manifest.json", "w"),
    indent=1,
)
print(json.dumps({"rows": len(keys), "gaps": len(gaps)}))
