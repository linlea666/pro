# BTC PMI 升级、运行与回滚

当前交付是独立分支 `codex/btc-pmi`。正式需求原文见 `docs/pmi/SPEC_V1.md`；仅 BTC 的用户补充优先于原文 BTC/ETH。没有部署生产、没有变更生产数据库、没有发交易通知或访问交易密钥。

## 环境与数据

Node 22+。本地原先默认 Node 20；本次验证通过 npm 提供的 Node 22.23.4 执行，未修改全局 Node。项目已有 Next.js 16.4.2、React、better-sqlite3、lightweight-charts，无新增运行时付费依赖。`npm test`、`npm run typecheck`、`npm run build` 均使用 Node 22。

公开回补只写本地缓存和 PMI 私有表：

```bash
python3 scripts/research-data/pmi-download.py --from 2021-01-01 --to 2026-12-03
python3 scripts/research-data/pmi-download.py --kind r10 --from 2021-01-01 --to 2026-12-03 --stride 3 --workers 16
node --experimental-strip-types scripts/research-data/pmi-import.ts
node --experimental-strip-types scripts/research-data/pmi-audit.ts
node --max-old-space-size=1024 --experimental-strip-types scripts/research-data/pmi-research.ts
node --experimental-strip-types scripts/research-data/pmi-review.ts
```

日期为本次冻结数据边界；以后显式更新区间并新建研究版本。2021-01-01 是本次回补起点，不声称是交易所历史最早日期。1h实际跨度接近6年；15m账户/OI存精确样本，ZIP保留5m全量。原始 ZIP、校验清单和SQLite在忽略的 `data/`，研究JSON、中文报告、截图在 `docs/`。不要把整个本地 SQLite 覆盖到生产库，否则会覆盖旧模块数据。生产应重新下载/导入归档，或仅导入 PMI 表。

下载 SHA256+ZIP CRC校验、并发默认4（`--workers` 可调，上限16）、超时重试3次、原子文件缓存、Ctrl-C可停止、重启复用已验证文件。`--kind r10` 只下 BTCUSDT 5 分钟 K 线到 `data/pmi-r10-5m/`（自带 `manifest-r10.json`），仅用于审计交叉核对，不入库、不进引擎；`--stride N` 是分层抽样（每 N 天取 1 天），2026-08 与 2025-12 两个重点月始终全月保留。404不填零；月度现货不可用时，最近月份补daily K线。资金费当前月归档不可得时，净收益列留未知。数据库按字段记录缺失，原旧OI“已完成”不会阻止多空比导入。

## 迁移与启用

在 `src/lib/server/db.ts` 原14条 migration末尾追加第15、16条；旧 migration内容不变。第15条的新表为 pmi_metrics/pmi_bars/pmi_funding/pmi_sync_state/pmi_revisions/pmi_events/pmi_reports/pmi_locks；第16条追加 pmi_states（状态表，只保留引擎窗口 460 天内的行，只在 input_hash 变化时写入，任务时间记在 pmi_sync_state 的 `states:job`）。第17条（2026-12-09 整改）追加 pmi_live_decisions（实时决策，只能追加，触发器拒绝 UPDATE）、pmi_states_replay（超出状态窗口的历史回放，最多保留 60 个时点），并给 pmi_states 加 state_hash、point 两列（状态单独哈希；图表用的精简点）。升级后第一次状态任务会把旧版本的状态行全部重写（版本键变成 `pmi-btc-1.0.0+pmi-confirm-1.2.0`）。新旧schema升级和SQLite备份恢复有自动测试。既有 `/api/perp?coin=...` 完全不改，新接口是其子路径。

生产升级应使用原 `signallight` 发布目录/软链/健康检查流程，先备份，先在新发布目录构建和运行测试，再切换。当前没有正式发布标签；本分支是待评审版本。先在生产数据库备份副本上跑迁移和导入，再在明确的发布操作中切换。运行中热备使用 SQLite backup API，不能直接复制活跃的 `.db` 而遗漏WAL。

实时采集默认关闭，部署审查通过后设置：

```text
PMI_ENABLED=1
PMI_ARCHIVE_ENABLED=1
PMI_MAX_DB_MB=1024
```

PMI每15分钟只访问 Binance公开BTCUSDT接口，独立失败记录、SQLite租约互斥；不回退到OKX/现货作为永续。可选后台归档每轮最多5天、20秒预算、独立cursor、SHA256校验，绝不在HTTP请求内补数或回测。较长K线/资金费历史用CLI完成，后台REST只补最近48根小时K线和最近已结算费率。REST没有历史周期时不根据当前周期强行推断。

1h K线每小时只有一行，所以来源优先级在写入时处理：归档行到达时会覆盖先到的REST行（可用时间改回「收盘+15分钟」的估算，raw_ref 合并两个来源），REST行只填归档还没到的小时；两者数值不一致时写入 `pmi_revisions`。否则一次重启或断线之后，那一小时的可用时间会永远停在「收到时间」，此前的所有帧都拿不到确认收盘价。指标表按来源分行、读取时归档优先，不需要覆盖。

`PMI_MAX_DB_MB` 是共享数据库总量的保守上限，超限停止PMI后台回补并记录错误，不自动删除旧模块或研究数据。实测本地数据库 316,489,728 字节（约 301.8 MiB，见审计 JSON 的 `storage`）、原始 ZIP 约 53M、5 分钟核对 K 线约 19M；预留至少1GB额外空间并计入旧生产库、WAL及备份。暂不自动清理PMI研究证据，后续按磁盘监控审查归档策略。

`SL_BACKGROUND_JOBS=0` 仅供本地隔离预览或只读验收，关闭原有及新增后台任务。生产不要设置该变量，否则旧数据采集也会停止。默认行为与旧版本一致。

研究脚本不能放在生产上跑：同源算法在本机实测 RSS 约 454–636 MiB，生产只有 1.6 GB 内存、堆上限 700 MB。流程是在本地跑 `pmi-research.ts` 与 `pmi-review.ts`，再把报告导入生产：

```bash
sudo signallight pmi --import-report docs/pmi/results/research.json
```

导入的版本必须等于 `RULES.researchVersion`（当前 `pmi-study-1.1.1`，勘误版；1.1.0 的结果保留在 `docs/pmi/results/research-1.1.0.json`）或 `pmi-study-1.2.0`（`--import-report docs/pmi/results/research-1.2.0.json`，六问卡读它的通过数），版本不同页面不会显示它，命令会给出提示。导入只写 `pmi_reports` 表，不改原始数据。

本机默认 Node 20 跑不了 `--experimental-strip-types`，上述命令都要用 Node 22（本次用 npx 提供的 v22.23.4），服务器上是 v22.23.3。

资金费缺口（REST 每次只取最近 12 条，停机或上线前的日子会缺）：`cli.ts pmi --funding-from 2026-11-30 [--funding-to 2026-12-05]` 按时间段补，标为“事后取回”，只用于研究里的持仓成本。2026-12-09 已在服务器上补了 12/1–12/4。生产已开启 `PMI_ARCHIVE_ENABLED=1`、`PMI_MAX_DB_MB=2048`（同日），归档每天补进来后修订视图会补齐，实时决策记录不变。

## 请求路径与后台计算（2026-12-09 整改）

- 网页请求**不运行 460 天引擎，也不扫描整张指标表**。状态窗口内（最近 95 天）读 pmi_states；后台还没算到最新时点时，显示最近一个已算出的时点并写明落后几小时；有数据修订还没重算时照常显示、标“后台会重算”（以前会整表失效、退回请求内重算）。
- 超过 95 天的回放：请求返回 202 `status:"computing"`，后台子进程（`cli.ts pmi-replay <Unix秒>`，堆上限 512 MB）一次只算一个时点，排队最多 3 个，结果存 pmi_states_replay，页面 15 秒后自动重试。`PMI_REPLAY=0` 关闭（测试、只读预览）。
- 数据覆盖摘要（`data:health`）由每小时状态任务算好存起来，页面只读；后台“PMI”页在还没有摘要时现算一次。
- 即时价格每 20 秒最多请求一次交易所，失败也缓存 20 秒，并发请求共用同一次请求。
- **实时决策记录**：状态任务算出当前时点、且离决策时间不超过 1 小时（`LIVE_MAX_LAG`）时，写一行 pmi_live_decisions；补算、追赶、归档补齐后的重算都不写。页面并列显示“当时的实时判断”和“按现有数据重算”。事件日志（pmi_events）改从这张表派生，在状态任务里紧接着写，不再由 15 分钟采样触发。**以后的前瞻验证只认这张表。**
- 压测（本机生产构建、复制的本地库，不是生产服务器）：`scripts/research-data/pmi-load.ts`，结果 `docs/pmi/results/load-paced.json`（按访客节奏）和 `load-flood.json`（连续压满）。

## 接口与页面

- `/perp`：中文新手/专业模式，真实缺失显示未知；账户份额、OI基础币、真实费率周期、现货/永续主动成交、独立4H/日线背景。
- `/api/perp/dashboard?coin=BTC&tf=1h&asOf=<Unix秒>`：统一时点、纯函数特征/状态、证据、缺项、hash。
- `/api/perp/series?coin=BTC&days=7`：1/7/30/90天，最多2160点；共享时间轴、缺口留空。
- `/api/perp/research?coin=BTC`：读取已保存报告，不现场运行回测。

非BTC、非1h、未来时间、毫秒时间、非法窗口与超大点数均拒绝；每IP PMI接口共享20次/分钟限流。旧接口限流桶不变。缓存按来源/标的/时点/算法/PMI数据修订号隔离，最多2个历史窗口、60秒过期。实时状态更新后只在结构变化时写不可变事件，不记录每个连续小时为新信号。

## 回滚

停止PMI标志，按原 `signallight rollback` 切回旧发布目录即可；旧程序忽略新增表，旧表结构和旧接口未改变。除非数据库文件损坏或需要整体时间点恢复，不必回退数据库。确需 `--restore-db` 时会同时恢复所有模块的数据，必须采用已检查的完整备份并在维护窗口操作。不要在回滚脚本里DROP PMI表，保留研究证据。

## 已知边界

- 所有历史可用时刻是估算，5/15/60min延迟敏感性不能变成真实当时发布证明；60min下账户TTL30min，正确输出未知。
- 资金费使用真实结算费率与周期，但历史付款金额以同小时开盘代理结算标记价，属于估算执行成本。前瞻实际账单验证未完成。
- REST/归档账户ratio对账差异超出单一ratio四位小数舍入，保留两来源和修订，不混写；需上线持续监测。
- 未接入连续forceOrder；不把未知强平写成0。其他交易所不在BTC Binance V1范围。15m状态及多周期执行研究仍需后续验证，API暂只接受1h。
- 当前1h/4h/1d价格背景是独立描述，不承诺反转、胜率或交易优势。没有完整可执行策略时不报告最大回撤。
- 现有Next.js构建器提示安全版本升级；本次未升级框架、未改锁文件。应在独立变更中核实公告、升级并重跑现有功能回归，发布前处理。


## 可复现浏览器验收

先用 `SL_BACKGROUND_JOBS=0` 启动本地生产构建在3101端口，生成仅用于验收的模拟fixture，然后运行公开Playwright工具（不加入产品运行时依赖）：

```bash
node --experimental-strip-types scripts/research-data/pmi-ui-fixtures.ts
npm exec --yes --package=playwright -- node scripts/research-data/pmi-ui.mjs
```

macOS默认使用已安装Google Chrome；其他系统需事先安装Playwright Chromium，或指定 `PMI_BROWSER_EXECUTABLE`。可设置 `PMI_BASE_URL`（默认 `http://localhost:3101`；端口被占用时换一个端口启动服务，并把 `PMI_BASE_URL` 指过去）。83%场景使用带醒目“模拟数据”标识的fixture，仅在浏览器测试拦截中使用，不写入真实数据库或研究报告。
