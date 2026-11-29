# 震荡智能 V4.0（量化指标）运维与验收说明

写给部署和接手的人。需求依据是用户给的 PRO_V4_PRD.md；Pine 原稿是 DMCharts「震荡智能 V3.3」。

## 一、是什么、在哪

- 页面：`/indicators`（目录）、`/indicators/range?coin=BTC&tf=4h&mode=beginner|pro|research`。顶部导航“量化指标”只在后台开关打开后出现。
- 计算：服务器后台持续算，关掉页面也照算；页面只读后台结果，不另算引擎。
- 范围：币安 USDⓈ-M 永续单所；BTC、ETH；1 小时 / 4 小时 / 日线。逐笔足迹只收 BTC。OKX、现货、多所聚合、清算、订单簿在接口里标 `unsupported`。
- 不做：自动交易、交易密钥、期权。

## 二、代码地图（复用的现有模块写在括号里）

| 位置 | 作用 |
|---|---|
| `src/lib/range/`（CC BY-NC-SA 4.0，见该目录 `LICENSE.md`） | 内核：`rules.ts` 参数和 hash，`box.ts` R0–R3，`footprint.ts` 分档 / POC / VA / 堆叠失衡，`warn.ts` 首次冻结预警，`follow.ts` 突破后跟踪，`lux.ts` 原版基准，`engine.ts` 逐根 `step` / `replay`；`live.ts` 血统、checkpoint、落库；`view.ts` 接口数据；`research.ts` / `backtests.ts` 研究和回测 |
| `src/lib/data/footprint.ts` | aggTrades → 5 分钟 × 5 USDT 分档、流式解压归档、id 连续性、对账、清理（复用 `data.binance.vision`、`candles` 表做对账） |
| `src/lib/server/tradefeed.ts` | BTC aggTrade WebSocket（`/market` 路由）、REST 补缺、降级 |
| `src/lib/server/rangejob.ts` | 每 30 秒推进、每天重放校验、子进程归档回补（复用 `jobs.ts` 的子进程做法、`raiseAlert`） |
| `src/lib/server/rangealert.ts` | 邮件提醒（复用 `mail.ts`、`watchalert.ts` 的去重 / 上限做法） |
| `src/app/api/indicators/*`、`src/app/api/admin/range-alert` | 接口（复用 `withRoute`、`limited()`、`requireAdmin`） |
| `src/components/range/*` | 页面（复用 `PriceChart`，新增可选的时间段色带 `Band.from/to` 和成交量云 `profiles`，其他页面不受影响） |
| `scripts/cli.ts range` / `range-job`、`scripts/research-data/e50.ts` | 命令行、研究脚本 |

## 三、部署、开启、回滚

1. `sudo signallight update --branch main`（迁移 v14 自动执行，只加新表）。
2. 后台“系统设置 → 震荡智能（量化指标）”勾选“开启震荡智能后台计算”，保存。约 20 秒后开始：
   - 第一次每个 币 × 周期 从本地最早 K 线整段重放（4 小时 5 年约 0.3 秒，1 小时从一年前开始）；
   - BTC 逐笔采集连上 WebSocket；
   - 子进程每 10 分钟从归档往回补 BTC 足迹（默认 90 天，每次最多 4 分钟，一天约 40 MB 下载、几秒 CPU），补完后每 12 小时复核最近几天。
3. 想立刻补：`sudo signallight range --coin BTC --sync-trades`；看状态：`sudo signallight range [--coin BTC] [--tf 4h] [--verify]`。
4. 邮件：同一页“震荡智能邮件提醒”，选周期（默认 4 小时 + 日线）、事件（默认成箱、方向变明确、收盘突破），先“发一封测试提醒”。
5. 回测：研究页签“重新回测（管理员）”，或 `sudo signallight range --coin BTC --backtest`。

**回滚**：关掉开关就停（采集、推进、导航都停，页面显示“后台未开启”）。退回旧版本用 `sudo signallight rollback`；新表旧版本不读。要彻底删数据：

```sql
DROP TABLE IF EXISTS footprint_rows; DROP TABLE IF EXISTS footprint_bars; DROP TABLE IF EXISTS range_state;
DROP TABLE IF EXISTS range_checkpoints; DROP TABLE IF EXISTS range_events; DROP TABLE IF EXISTS range_boxes;
DROP TABLE IF EXISTS range_snapshots; DROP TABLE IF EXISTS range_backtests; DROP TABLE IF EXISTS range_backtest_trades;
DELETE FROM settings WHERE key LIKE 'range.%' OR key LIKE 'state.range%' OR key LIKE 'state.rangeAlert%';
```
（迁移按项目规则只能向前，`user_version` 留在 14，重新部署不会重建这些表——要重建就先 `PRAGMA user_version = 13`。）

配置示例（settings 表，无密钥）：

```json
{ "range.enabled": true, "range.fpKeepDays": 120, "range.fpBackfillDays": 90,
  "range.alertConfig": { "enabled": true, "coins": ["BTC"], "tfs": ["4h", "1d"], "formed": true, "warn": true, "breakout": true, "invalid": false, "to": [], "dailyCap": 10, "siteUrl": "http://<服务器IP>:3000" } }
```

## 四、服务器资源（2 核 / 1.6 GB）

- 优先级：页面请求 > 逐笔采集 > 收盘推进 > 归档 / 回测（子进程 `nice 10`、heap 384 MB、30 分钟超时；不和每周研究同时跑）。
- 采集只在内存里累加当前 5 分钟（几百个价格档），不存原始逐笔；本地实测一天归档 330 万条、峰值 RSS 84 MB。
- 存储：BTC 足迹每天约 1.2 万行分档 + 288 行汇总，保留 `range.fpKeepDays`（默认 120 天，约 150 万行）；箱体结束时的分档另存在 `range_boxes`，清理不影响；快照只留有事件的根 + 每条血统最近 300 根；checkpoint 每周一份留 8 份；回测留最近 20 次。
- 降级：进程 RSS 连续 60 秒 > 900 MB 停采集 15 分钟并告警（2026-11-30 由 600 MB 改：heap 上限 700 MB，平时 RSS 就会到 600，原来每小时停一次），K 线基线照算。WebSocket 反复断开每 10 次告警一次。
- 诊断：`/api/indicators/data-health`（表行数和 MB、采集器状态、各血统落后多少、最近 24 小时足迹完整率）。

## 五、数据能力矩阵

| 数据 | 来源 | 单位 | 覆盖 | 时效 | 状态 |
|---|---|---|---|---|---|
| K 线 OHLCV | 币安永续（已有 `candles`） | 币本位 | 4h 5 年、1h 2 年、1d 全部 | 收盘后 | 支持 |
| 主动买入量 tbv | 币安 K 线第 9 列（交易所按逐笔汇总） | 币本位 | 同 K 线 | 收盘后 | 支持（真实，没有价格分档） |
| 逐笔足迹 | 币安 aggTrades：WebSocket + REST 补缺 + 公开归档复核 | 币本位，5 USDT 一档 | BTC，服务器默认 90 天往回 + 之后实时 | 5 分钟根收盘后约 5 秒 | 支持；和同源 K 线对账（本地 2026-11-20 那天 96 根 15 分钟：总量误差中位 3e-14、最大 0.057%，主动买入量最大 0.008%） |
| 持仓量 | 已有 `open_interest`（每小时） | 币 | BTC 2020-09 起 | 每小时 | 只在副图诊断（as-of ≤ 收盘、超过 2 小时算过期） |
| 资金费率 | 已有 `funding_rates`（已结算） | 比率 | 约 2 年 | 结算后 | 副图诊断 + 回测成本；缺的交易标“未含资金费” |
| 基差 / 指数价 | — | — | — | — | 未接入（只有标记价序列，不冒充指数价） |
| 清算、订单簿、多所聚合、现货对照 | — | — | — | — | 未接入 |

## 六、算法和 V3.3 的对应、差异

逐条移植 Pine V3.3（参数默认值见 `RANGE_RULES`）。差异（都在测试里锁定）：
1. 只处理已收盘 K 线（= Pine `barstate.isconfirmed` 恒为真）；正在走的那根只在图上显示、页面写“等收盘”。
2. 足迹来自币安 aggTrades（5 USDT 一档），箱体 12 桶按重叠长度分摊，档内误差 ≤ 5 USDT；Pine 是平台足迹 100 tick 一行。
3. 堆叠失衡的“对角 300%”按公开定义独立实现（平台函数不可见），零分母时要求分子达到平均量的一半。
4. 新增两个单独命名的候选：`M2t`（整段 tbv 净量）和 `J0t`（J0 的 tbv 版），不冒充足迹。
5. 研究统计在 `research.ts` 按箱体 / 预警记录计算，不在逐根状态里累计；LuxAlgo 原版的三种口径分开报告。
6. 多周期显示读各周期自己的最新已收盘快照（Pine 用 `request.security` 的前一根）。

## 七、研究结论（E50，2026-11-28，本地研究库：币安永续公开归档，BTC / ETH，1h 2020 起、4h 2021-10 起、1d 2020 起）

**没有一项达到项目标准（≥ 0.1R、BTC / ETH 同向、前后两半和样本外同向、多重比较校正）。** 页面因此所有方向和预警都标“研究信号，历史上没有证明优势，不构成开仓信号”。要点（详见项目文件夹 pro-research/e50/ 的 summary.txt 和各 JSON / CSV）：
- J0（足迹）：本地补了 BTC 89 天归档（2026-08-30 起，25,915 根 5 分钟，完整 25,897，对账超 1% 的 6 根）。窗口内 46 个 1 小时箱体：整段主动成交净量 41 个在 ±5% 内（中性），偏卖 4、偏买 1；J0 一次都没到 75 分，0 个预警。样本太少，不能下结论。
- J0t（tbv）：4h / 1d 一次都没触发（近 5 根 tbv 净量很少超过 15%，蓄势到不了 75 分）；1h BTC 34 次、ETH 28 次，回测对随机 −0.05R / +0.18R，样本不足。
- LuxAlgo 首次 80 分：BTC 1h 1,013 次限时准确 29.8%、方向条件 66.4%，回测对随机 −0.04R；4h +0.05R；1d +0.10R（46 笔，t 0.4）；ETH 同样在 0 附近，4h −0.11R。最终云颜色 78–86% 是事后复现（含突破根），不是预测。
- 成箱时的方向模型：命中率 55–70%（多数方向基准约 50%），但可执行回测都在随机附近：例如 C（位置）BTC 4h +0.05R、ETH 4h +0.17R（t 1.2），BTC 1d −0.75R；ETH 1h 的 M2t +0.83R（72 笔，t 3.2，各段为正）但 BTC 1h −0.39R，方向相反，不算。
- J1–J3（OI / 资金费 / 现货永续过滤）：J0、J0t 样本太少，消融无法评估，没有做，未接入正式预警。

## 八、PRD 验收（A01–A12）

| ID | 状态 | 证据 |
|---|---|---|
| A01 基线 | 通过 | 改动前 `tsc` 0 错误、272 个测试全过；改动后 297 个全过，`next build` 成功 |
| A02 和 Pine 逐事件一致 | 部分 / 阻塞 | 没有 Pine 运行环境：用手写序列逐条核对边界规则（`tests/range.test.ts`）；逐事件比对需要从 DMCharts 导出“研究事件 / 箱体上下沿”数据窗口 CSV；DMCharts 的数据源和币安不同，差异不算算法错误 |
| A03 成交对账 | 通过（同源） | 96 根 15 分钟：总量误差最大 0.057%、主动买入量最大 0.008%；服务器上每天归档复核时自动对账，超 3% 的根改 partial（2026-11-29 由 1% 放宽，容差变了会自动重新对账并从头重算一次） |
| A04 足迹分桶 | 通过 | 边界分摊、守恒、并列 POC / VA、空档断开堆叠、超预算、校验失败 |
| A05 结构与预警 | 通过 | 等于边界不突破、双扫、连续 2 根、取消观察仍结算、第 10 根突破算、超时、删失、新箱重置、跟踪独立生命周期 |
| A06 防未来 | 通过 | 前缀不变（截断重放 = 全量前缀）、checkpoint 恢复 = 一次跑完、近一天的 K 线必须来自收盘后的主数据源、资金费 as-of、OI 超时算缺 |
| A07 数据故障 | 部分 | 单测：重复 id、id 跳号、中途启动、无足迹时足迹模型为缺数而基线照跑、备用数据源不喂引擎；WebSocket 本地实测能连（`/market` 路由），REST 补缺本地 451 只能上服务器验 |
| A08 数据来源 | 部分 | BTC / ETH × 1h / 4h / 1d 通过；OKX、现货、聚合标 unsupported |
| A09 UI | 通过（截图） | 新手 / 专业 / 研究、手机宽度、缺数和过期提示，截图在项目文件夹 pro-research/range-shots/（不进仓库） |
| A10 回测 | 通过 | 手算一笔含手续费、双边滑点、资金费；分母一致（同向 + 反向 + 超时 + 删失 = 发出）；同一模型不重叠 |
| A11 运行稳定 | 部分 | 重启后不重复（测试 + 本地实跑）；子进程回测 / 回补不阻塞；压力测试只做了本地单机（一天归档 RSS 84 MB），服务器上待测 |
| A12 合规安全 | 通过 | 没有交易权限、没有密钥；回测和设置要管理员；接口限流；许可证见 `src/lib/range/LICENSE.md` |

## 九、没做完 / 阻塞

- 服务器上的实测（WebSocket 长时间运行、REST 补缺、收盘到出结果耗时 P95、内存）要部署后看 `data-health` 和诊断报告。
- A02 逐事件比对需要 DMCharts 导出数据。
- 足迹类模型（M2–M11、J0）样本：服务器补满 90 天后重跑回测；1 年以上才有像样的样本。
- WebSocket 推送（项目惯例是轮询，页面 15 秒）、任意时刻回放（现在只能看有事件那根的冻结快照）、OKX / 聚合 / 清算 / 订单簿、J1–J3 消融。
- Next.js 构建时提示当前版本有已知安全漏洞，是否升级由用户决定。
