# SignalLight 合约博弈 PMI 独立分析引擎

**开发规格 v1.0 · 2026-12-03 · 提交 Codex 的实施任务书**  
仓库：[linlea666/pro](https://github.com/linlea666/pro)（main）  
状态：待开发、待历史验证；本文阈值为预注册研究默认值，不是经过验证的交易信号。

## 0. 给 Codex 的任务与工作纪律（P0）

在现有 SignalLight 项目上增量新增「合约博弈」一级导航及 `/perp` 页面，建立 Perpetual Market Intelligence（PMI）独立分析引擎。重点服务 BTC/ETH USDT 本位永续合约用户；新手默认读市场状态、证据、风险和下一步观察条件，专业用户能核查全部原始数据、公式、历史回放与统计。不是 CoinGlass 图表搬运，也不是原有信号灯换皮。

- 开始前阅读 `AGENTS.md`、`CLAUDE.md`、README、相关 docs、现有测试与实际 main 代码；遵循仓库 Next.js 版本要求，安装依赖后阅读 `node_modules/next/dist/docs/` 对应文档。以下路径为审查时建议，若仓库已更新，记录差异并以实际结构为准。
- 不改写现有信号灯、趋势、支撑阻力、盯盘、滚仓、博主预案、ETF 等产品的结论及算法；不改变 `/api/perp` 现有响应契约；不影响现有任务、缓存、数据源切换、告警、部署/回滚。
- 原始数据、通用数学/统计工具、数据库、采集器、缓存、图表组件可以复用；**所有市场判断、特征构造、状态分类、规则参数、研究结果均由 PMI 独立产生**。依赖边界用自动测试检查。
- 先完成数据可用性报告和研究框架，再验证条件组合，最后产品化。允许先上线描述性页面，但不得发布未经样本外验证的预测性评分或买卖信号。若数据不可得，明确降级，禁止编造数据、胜率和置信度。
- 不新增付费依赖，不调用需要用户交易权限的接口，不自动下单，不访问/记录用户 API 密钥；默认公开行情、服务端计算。实施使用独立分支及 PR；不自行上线、打发布标签或变更生产数据库。提交可运行测试、迁移、数据健康报告、研究报告、截图与变更说明。

## 1. 产品定义、范围与不可做事项

核心问题：账户偏向何方？大账户与整体账户是否分歧？新增未平仓合约是否与逆势账户偏向同时出现？杠杆是否在退出？主动买卖流对价格的推动是否有效？现货是否支持合约行情？是否出现潜在逼空/杀多结构及独立的反转候选？

V1 主交易所 Binance USDⓈ-M，严格 BTCUSDT、ETHUSDT 永续合约。默认 1H 已完成时点状态，4H/1D 为独立价格背景；15m 可观测局部结构（足够覆盖后开启），5m 专业模式后续扩展。默认 1h 更新分析，15m 数据采集，页面 60s 刷新；实时行情与最后一个确认状态分开。不要用 ETF 日频数据直接投票 15m 入场。

不承诺「散户反向必胜」「80% 多头必跌」「找到精确底部」「强平一定发生」。交易所账户不是已识别的自然人；大户不等于聪明钱；永续合约每一份未平仓合约有多空对手方；账户多空比不等于市场净多合约占比。OI 是未平仓合约数/基础币数量的代理，不等于实际杠杆倍数、保证金或新增多单量；CVD 不是净资本流入，也不是开/平仓或账户身份识别。资金费率正值可能是正常基准，不必然说明多头极端拥挤。

## 2. 仓库审查与复用边界

| 已审查文件 | 能复用的基础能力 | PMI 要自行完成的部分 |
|---|---|---|
| `src/lib/data/klines.ts` | `binancePage`、`getJson`、`readStored`、`store`、原始 source-separated OHLCV、`closedThrough` | 按来源、标的、时间读取完整闭合 K 线；不从现有 analysis 读取结论 |
| `src/lib/types.ts` | Candle 的 `t,o,h,l,c,v,tbv?` | 自行计算收益、波动、订单流、价格响应 |
| `src/lib/data/perp.ts` | `openInterestSeries`、`fundingHistory`、原始 funding_rates/open_interest、实时快照 | 独立分位、时间对齐、费率归一、OI 特征；不可把 OKX 实时与币安历史混用 |
| `src/lib/data/archive.ts` | `fetchArchive`、ZIP 解析、历史 `daily/metrics` 下载与任务机制 | 新的按表头解析全量 metrics、单独补齐多空比、精确采样时间 |
| `src/lib/data/flows.ts` | `etfFlowDays`、`premiumHours`、`premiumMinutes`、原始 Coinbase/Binance/USDT 报价 | 自算真实溢价、历史分位、时序可用性，不能调用 ETF 页面综合结论 |
| `src/lib/data/footprint.ts` | `readFpBars`、原始成交/聚合数据及质量检查 | 非 V1 必需；有完整覆盖才能补充订单流分析 |
| `src/lib/watch.ts`、`src/lib/ta/defend.ts` | 已存在现货 K 线采集思路、成交方向字段、通用净主动成交数学 | 不调用 `computeWatch/getWatch/watchAt`、守位/转强结论；现货数据应单独缓存与补齐历史 |
| `src/lib/server/db.ts`、`jobs.ts` | SQLite migrations、任务调度、日志/健康/配置、备份 | 新迁移 append-only，新任务互斥与补数进度 |
| `src/lib/research/engine.ts` | `bhAdjust`、`group/cells` 等经过检查的通用统计；适用才复用 | PMI 样本选择、特征、基准、费用、状态与结论完全独立 |
| `src/app/layout.tsx`、`src/components/PriceChart.tsx` 等 | 导航、主题、响应式布局、图表、术语弹窗、刷新、追踪基础设施 | 新页面、独立状态及图表联动，不耦合原页面业务状态 |

历史 E17/E19b/E43 研究在 `src/lib/ta/funding.ts` / `flush.ts` 已明确提示：费率拥挤或扫低出清组合未证实具有稳定优势。作为研究背景，不作为 PMI 预测输入或已有优势背书。E46 等同理。

**强制依赖规则：** `src/lib/pmi/{features,regime,state,evidence,research}.ts` 只能 import 自己的纯函数、原始数据类型及通用数学统计工具（显式 allowlist）。禁止 import `analysis.ts`、`overview.ts`、`watch.ts`、`bigtrend.ts`、`trendplan.ts`、`scenario/*`、`ta/{trend,verdict,phase,levels,flush,squeeze,plan,watch,decide,signals,...}` 的业务输出、`flows/page.ts` 等结果层；`data/perp.ts`、`data/flows.ts` 可由 adapter 调用原始序列，但不能把聚合业务判断传入。若旧数据模块间接 import 业务类型（如 OiSeries），用类型/adapter 隔离，不调用业务算法。添加依赖测试（含间接业务结果调用审查）；禁止用 AI 输出代替确定性算法。

## 3. 数据来源与采集规范

### 3.1 数据字典（V1）

| 数据 | 来源/字段 | 频率与口径 | 备注 |
|---|---|---|---|
| U 本位永续 K 线 | Binance `/fapi/v1/klines`；OHLCV、taker buy base volume | 1h、15m；必要时 4h/1d 由完整闭合序列聚合 | 不接受 spot fallback 当作 perp |
| 现货 K 线 | Binance spot `/api/v3/klines`；同字段 | 1h/15m | 单独 source=binance-spot；扩展历史覆盖，不改旧模块留存规则 |
| 全账户多空比 | `/futures/data/globalLongShortAccountRatio`；longAccount、shortAccount、longShortRatio | 15m 定时，回补 5m metrics | 净持仓账户口径 |
| 大户账户多空比 | `/futures/data/topLongShortAccountRatio` | 同上 | 交易所定义的头部账户（核实保证金余额前20%口径） |
| 大户持仓多空比 | `/futures/data/topLongShortPositionRatio` | 同上 | 仓位规模占比，不是账户数量 |
| OI | `/futures/data/openInterestHist`、`/fapi/v1/openInterest`；sumOpenInterest、sumOpenInterestValue | 1h 历史/实时；可新增 15m 采样 | 主展示基础币数量，USD 辅助；检查合约乘数/单位 |
| 已结算费率 | `/fapi/v1/fundingRate` | 真实结算时点、周期变化 | 不用当期未结算估计值回测；历史 interval 不明则归一值 null |
| 当前费率/标记/指数价 | `/fapi/v1/premiumIndex`，及官方费率周期接口 | 实时背景 | 实时与已结算明确分开；不得用旧币安周期覆盖 OKX |
| 永续溢价 | `/fapi/v1/premiumIndexKlines`（可选） | 15m/1h；核实官方字段语义 | premium index 不等同 mark/index 差；两者分列 |
| Coinbase 真溢价 | 现有 premiumHours/minutes 原始 cb、bn、usdt | 1h/1m | 以同一时间 cbUSD/(bnUSDT×USDTUSD)-1 计算；仅 BTC 适用已有序列 |
| ETF 资金 | `etfFlowDays()` 原始 daily flow、firstFlow 等 | 日频，BTC 背景 | 无可靠首次公布时刻时不纳入精确历史信号；不用最终修订值冒充当时已知 |
| 强平观测（P1） | 官方公开 `forceOrder` stream | 连续采集、按 15m/1h 聚合 | 有推送采样限制、非完整全市场，记录断线/覆盖/去重；无历史不阻塞 MVP |

官方 USDⓈ-M REST 文档：<https://developers.binance.com/en/docs/catalog/core-trading-derivatives-trading-usd-s-m-futures/api/rest-api/market-data>；公开归档 <https://data.binance.vision/>，说明 <https://github.com/binance/binance-public-data>。接口上线前重新核对最新参数、限额、周期、标的类型、字段定义和实际样本；不要用 COIN-M 接口替代 USDⓈ-M。若有 contractType 参数，明确指定 PERPETUAL 并验证返回口径；若只能汇总多个期限合约且无法分离，标注口径并不用于 V1 独立永续判断。

### 3.2 归档扩展（P0）

现有 `hourlyOpenInterest(csv)` 仅提取 OI，当前 OI 回补用 `daily/metrics/{symbol}/{symbol}-metrics-{date}.zip`。扩展新的 `parsePerpMetrics`，按表头匹配、校验 symbol 和字段，不硬编码列位置；候选归档字段：

```
create_time,symbol,sum_open_interest,sum_open_interest_value,
count_toptrader_long_short_ratio,sum_toptrader_long_short_ratio,
count_long_short_ratio,sum_taker_long_short_vol_ratio
```

字段名和语义以真实下载文件、REST 对照为准。先抽查 BTC/ETH 的 2021、2022、2024、2026-08、2026-09、2026-11/12 多日文件（含新旧格式、缺失），给每个字段输出 first/last/有效覆盖率/缺失区间/接口对账。历史有缺失可能，禁止填零或插值制造真实观测。既有 OI 数据已满的一天仍须补多空比；独立 progress key 和日期/字段覆盖检查；不要复用旧 OI 完成标记作为新数据完成标记。优先补 BTC/ETH 2026-08-01 至最新，然后从最早实际可用日期回补（目标 2021 或更早，数据允许才做）。归档 ZIP 校验、超时重试、限速、断点续传、幂等、可取消、重启可继续；不要在 HTTP 请求中补全历史。真实 5m timestamp 保留，不把首条记录回写到更早整点。单独记录 interval、origin、quality。

### 3.3 持久化与数据质量

在 `src/lib/server/db.ts` 的 MIGRATIONS 末尾新增迁移，不修改旧 migration。建议 `pmi_metrics` 主键 `(source,symbol,metric,period_sec,observed_at)`；字段 `value`、可选原始 long/short、unit、event_at/observed_at、available_at、ingested_at、origin(rest/archive/ws)、quality(valid/partial/invalid)、schema_version、raw_ref/hash；若选择宽表，必须做到独立字段的时间/来源/质量可追踪。`pmi_sync_state` 保存字段级补齐进度、最后成功和失败原因；`pmi_events` 保存不可变历史信号（状态规则版本、输入摘要/哈希、时点、证据）；研究结果另表/文件含数据覆盖、版本、参数、时间和 provenance。现有 `funding_rates/open_interest/klines` 原始表可直接读，无须重复复制。必要时添加兼容的精确可用时间/字段，旧表历史时间不可靠则保守滞后并注明。

- `observed_at` 是指标实际采样/结算时刻，`available_at` 是最早可知时刻；live 保存实际首次接收时间，历史归档用经核实的公开采样时刻+预注册保守发布延迟，并标记 estimated；若无法确定，研究做 5/15/60m 延迟敏感性分析，或不纳入严格实时回放。不得使用归档下载时间代替事件时刻进行历史回测；不得声称估算发布时间是实际发布时间。
- 每次计算统一 `asOf`，只用 `available_at <= asOf` 的已完成 K 线、指标观测与已结算费率；对 1H 状态固定整点结束后按规则可得时点，回测入场用之后第一根可成交 bar。禁止 forward fill 跨长缺口、未来插值、跨交易所拼接、聚合未来 K 线、使用修订后的 ETF 值代替首次值。
- 采样 15m 多空比 30min 内有效；1h OI/价格最近 2h 内有效且 4h/24h 锚点容差分别不超 1h；闭合价格和成交量窗口必须完整；历史计算以相同口径/周期采样。生产显示精确更新时间、数据源和覆盖。失效/缺失返回 `null` 和 reason，不显示 0；断线不显示强平 0。
- 归档与 REST 重叠进行字段级对账（记录误差与舍入容差）；重复同一观测不累计；冲突保留来源和修订记录。实时 fetch 只更新变化，批量数据库 transaction，按 symbol 限速，失败相互隔离；按现有任务框架配置上限、退避和日志。参考现有 relay，若生产依赖转发先审查兼容性，不擅自重构。
- 历史目标保留 1h 5 年、15m 1 年（如数据/磁盘允许，按管理配置可调），原始归档 5m 是否保留由实测空间决定；不得剪掉原有模块使用的历史；DB 增长预算、索引查询和清理策略需报告。新数据库迁移必须向前兼容、备份/回滚路径明确。

## 4. 独立特征计算（纯函数、同一公式供回放/实时/研究）

统一约定：ratio 为正数原值；`longShare` 等占比为 [0,1]；return、funding、premium 为小数；百分比只在 UI 转换；OI 基础币数量；CVD base coin；时间内部 Unix seconds。分位和参数用 PMI 私有版本，不复用旧结论。

### 4.1 仓位拥挤与大小资金分歧

- 有可靠 long/short 原始百分比则保留两值并校验和≈1、R≈long/short（容差按官方精度）；否则 `p=R/(1+R), q=1/(1+R)`；零、负、NaN、Infinity 或分母非法不得当作有效 ratio。若官方给出 100%/0% 有效原始占比，专业 ratio 显示「未定义」，禁止 Infinity 污染统计。
- 三类独立序列 `allAccountShare, topAccountShare, topPositionShare`，同源同标的同时间；24h 变化以百分点 pp 计算，不能把 80%→83% 显示为 +3%。
- `D1=ln(R_all)-ln(R_topAccount)`（整体与大账户倾向差）；`D2=ln(R_topAccount)-ln(R_topPosition)`（大户人数与仓位倾向差）；`D=D1+D2`。UI 优先显示份额百分点差（例 83%-54%=29pp），专业显示 log ratio；不能将差值解释为精确散户净仓位。
- 如数据仅有 aggregate ratio，不可用 `all-top` 反推小账户比例；未来若能取得准确同口径账户数才单独研究。
- 历史分位 `rank=(#past<x+0.5*#past=x)/n`，过去样本严格早于当前；主窗口 365 天，最低 90 天覆盖且有效观测≥80%（分位不足返回 null）；可提供 90/180 天敏感性研究，勿在同一主结论中混合窗口。小时等间隔采样，缺失不重复填充；分位显示样本、实际跨度。候选多头高拥挤 `p>=0.8 AND rank>=0.90` 或 `rank>=0.95`，分别预注册测试，V1 默认主规则仅 `rank>=0.95`；低位对称 `rank<=0.05`。80% 是绝对读数，不等于历史极端。持续拥挤：连续有效小时满足条件，缺口即中断；显示 4/24/72h、首次进入与当前持续时间。

### 4.2 价格方向与响应（独立于旧趋势）

不使用原有 trend/vote/phase/level 的结果。用原始闭合价格 `P_t` 计算 `r_h=ln(P_t/P_(t-h))`（h=1/4/24/168h）；过去 30 天小时 log returns 的稳健波动 `sigma=1.4826*MAD(r_1h)`；当前收益 `z_h=r_h/(sigma*sqrt(h))`，用于尺度归一而非正态概率，sigma=0 或缺历史返回 null。过去 30 天窗口覆盖≥90% 且收益锚点齐全；不含未来数据。

价格背景：`z_24>=1 AND z_168>0` 为上行；`z_24<=-1 AND z_168<0` 为下行；`abs(z_24)<1 AND abs(z_168)<1` 为横盘；其余为混合/修复。4h 局部方向：z4≥0.75 上行，≤-0.75 下行，其余平稳。日线/4h/1h 背景分别按该周期原始窗口独立计算/展示；不得拿 1H 状态冒充日线反转。所有默认阈值须预注册并回测；实时只按已闭合 bar 生成 confirmed 状态。额外研究 7天此前低/高：只用决策点以前的完整已闭合 K 线的高低极值，扫低回收 `L_t<prev7dLow && C_t>=prev7dLow`，扫高对称；确认突破看收盘而不是盘中触碰；可选连续两根确认。任何未来确认的 pivot 必须以确认时间记录。

### 4.3 OI 与资金费率

`oiChange_h=OI_t/OI_(t-h)-1`；h=4/24/168h，主 BTC/ETH 基础币口径，USD 值只辅助；同源同期的滚动变化分位，V1 用 24h 变化过去 90 天、有效覆盖≥80%；OI 积累 `chg24>0 && rank>=0.70`，退出 `chg24<0 && rank<=0.30`，明显出清候选 `chg24<0 && rank<=0.10`；中间状态不强行分类。V1 方向判断与 OI 同时也展示 4h 变化，避免 24h 累计遮住最近出清。OI 增加不意味着杠杆倍数增加，不确定仓位方向；OI 下降只能确认未平仓规模减少，若无强平证据不称强平。

资金费率 `f8=f_settled*8/intervalHours` 为归一到8小时的线性估算；使用每次结算实际周期，不套用当前周期。过去已结算归一序列 90 天分位（覆盖合理且≥90 次结算，否则不分类；同时报告跨度及预期/实有条数）。正高分位 `f8>0 && rank>=0.90` 为正费率偏高；负低分位 `f8<0 && rank<=0.10` 为负费率偏低；其余为非极端，另显示实际付款方。结合交易所默认费率，正值不是天然看跌信号；不把当期预估用于历史。持仓成本：名义价值 N × 单次费率；24h 恒定估算 N×f×24/interval；例如 10000U、+0.008%/8h = 每日多付2.4U，空收2.4U；不能称固定保证金成本或实际未来支出。历史回测按持仓跨越的真实结算扣付/计收。

### 4.4 主动成交与现货需求

`buy=Σtbv, sell=Σ(v-tbv), delta=2*buy-Σv, buyShare=buy/(buy+sell), imbalance=delta/Σv`。窗口 4/24h/7d，`tbv` 缺失、负数、超过 v、K线缺口或总量0返回 null；若可确认仅浮点舍入误差，明确容差。绘制 CVD `Σdelta`，选择图表起点重置，跨现货/合约比较优先使用归一 imbalance 及自身历史分位，不直接比较两个累计绝对值。V1 主窗口 4h，过去90天同窗分位；主动买强 `imbalance>0 && rank>=0.80`；主动卖强 `imbalance<0 && rank<=0.20`，其余中性/普通（方向和强弱分别展示）。

价格响应背离：`buyAbsorbCandidate = perpBuyStrong4 && z4<=-0.75`，`sellAbsorbCandidate = perpSellStrong4 && z4>=0.75`；同时研究弱响应变体（`abs(z4)<0.35`）与价格创新低/高但 CVD 背离；后者用严格过去区间、同一时间尺度定义并预注册，不能临时选点。标记「疑似买盘被卖方吸收」或反向，不声称订单簿直接证实或庄家操控。现货同样独立计算。BTC Coinbase 修正溢价 `cb/(bn*usdt)-1`，报价时间一致且 USDTUSD>0；ETH 不使用 BTC 溢价替代 ETH，只能作为明确的 BTC 背景。BTC 现货需求强/弱以 spot flow 为核心，premium 同向才称「得到额外支持」；冲突标 mixed，缺 premium 不阻断核心订单流。ETF/稳定币仅日频背景，独立显示发布时间；不直接用于核心状态机。不要把 CVD 叫作实际净流入金额。

### 4.5 强平与溢价（P1）

强平订单 SELL 对应多仓被平、BUY 对应空仓被平；核查消息成交数量/均价，避免把未成交委托量计入；多次更新去重，以官方事件标识/可证明唯一键，不能简单累加重复快照。流中断时该窗口标 partial，UI「已观测到的强平」而非全市场实际强平；没有可靠历史不纳入 V1 回测。标记/指数价差 `mark/index-1` 与 premiumIndexKlines 指数分开，不混用；均作可选验证证据。

## 5. 市场状态引擎（多轴、可审计，不强制阶段顺序）

### 5.1 输出结构

```
PMIState {
  algorithmVersion, asOf, confirmedAt, symbol, source,
  background: up|down|range|mixed|unknown,
  accountCrowding: long|short|normal|unknown,
  positioningDivergence: longAccountTilt|shortAccountTilt|none|unknown,
  oiCycle: build|reduce|flushCandidate|normal|unknown,
  priceResponse: buyAbsorbed|sellAbsorbed|normal|unknown,
  spotFlow: strongBuy|strongSell|mixed|normal|unknown,
  primaryState, secondaryTags[], evidence[], conflicts[], missing[],
  invalidation[], nextObservations[], dataQuality, researchStatus
}
```

Evidence 逐项含 `ruleId, state(support/against/neutral/unknown), feature,value,unit,window,threshold,source,observedAt,availableAt,quality,explanation`，可追溯原始数据。研究证据另附 `studyId/version,n,baseline,CI,holdout,verdict`，不得以覆盖率当信号准确率。所有标签都要显示反向证据与失效条件。

### 5.2 预注册规则（研究假设，不是生产交易优势）

主周期 1H，以下 `up4/down4/flat4` 指第4节 z4 状态；`upBg/downBg` 独立价格背景；`longCrowd/shortCrowd` 为历史分位极端；`longRise/shortRise` 为全账户24h 变化≥+3pp/≤-3pp；`build/reduce/flush` 为 OI 分类；`perpBuy/perpSell/spotBuy/spotSell` 为订单流强弱。所有 AND 条件需有效数据；unknown 不当 false 或 neutral，必须独立处理。先以严格条件分类；二次标签允许同时出现，冲突记录。对称逻辑必须有镜像测试。P0 不依赖强平 feed。

| ID | 状态（显示用词） | 主条件/最小证据 |
|---|---|---|
| S01 | 逆势多头积累候选 | downBg AND down4 AND longCrowd AND longRise AND build；合约主动买入/买盘吸收或现货弱是增强证据，不作身份推断 |
| S02 | 逆势空头积累候选 | S01 方向镜像 |
| S03 | 下跌中的仓位退出 | down4 AND reduce（或 flush）；若真实观测强平支持才附「观测到多头强平」，否则仅称仓位退出 |
| S04 | 上涨中的仓位退出 | up4 AND reduce（或 flush）；可附可能空头回补，不确定全部退出方向 |
| S05 | 上行新增仓位、现货支持 | up4 AND build AND perpBuy AND spotBuy |
| S06 | 下行新增仓位、现货卖压 | down4 AND build AND perpSell AND spotSell |
| S07 | 合约买盘主导上涨候选 | up4 AND build AND perpBuy AND spotSell；现货仅普通时不归入主状态，显示弱确认标签 |
| S08 | 合约卖盘主导下跌候选 | S07 方向镜像 |
| S09 | 多头陷阱风险候选 | longCrowd AND build AND perpBuy AND (flat4 OR down4) AND spotSell；若满足 S01 同时附标签 |
| S10 | 空头陷阱风险候选 | shortCrowd AND build AND perpSell AND (flat4 OR up4) AND spotBuy；若满足 S02 同时附标签 |
| S11 | 下方反转候选 | (downBg OR 最近24h存在 downBg) AND spotBuy AND (sellAbsorbCandidate OR 独立扫低回收) AND (flush OR shortCrowd)；不要求所有底部都必须先洗多或转空 |
| S12 | 上方反转候选 | S11 方向镜像 |
| S00 | 未形成明确结构 / 证据不足 | 无完整组合；有关键数据缺失则显示缺项，不给伪方向 |

多轴不互斥：S11/S12 与 S03/S04 可以共存，代表出清与修复同时发生。主状态优先：确认的 S11/S12 > S01/S02 > S09/S10 > S03/S04 > S05/S06 > S07/S08 > S00；同等级冲突则主状态「证据分歧」，列出两个条件及缺失；状态排序只是 UI 优先级，不代表收益优势。事件记录只在首次进入/退出/显著改变时生成，连续状态不重复计样本；同状态再入事件须先退出至少4小时（预注册研究去重可更严格）。紧急状态允许下一确认时点跳变，禁止把“抄底→出清→空头积累→反转”当作必然线性流程。可显示不同轴的时间线。

状态 S11/S12 不是「底部/顶部确认」。确认候选额外检查：独立计算此前24h高/低突破、连续两根1h收盘维持突破、现货订单流未反向；该时点才能标局部结构转强/转弱，仍非长期趋势反转或开仓信号。失效条件：S01 若 OI 不再增加/账户拥挤缓解/下行背景改变，状态重新评估；S11 若价格重新收盘跌破独立扫低点（存在时）或候选以来最低已确认收盘、现货强买不再满足则降级。其余状态以主条件退出或对应镜像为准。所有阈值及含义由 `pmi/rules.ts` 管理并带版本，不在 React 内重复计算。

## 6. 新手看板产品规格（必须可读）

页面顶部：币种 BTC/ETH、周期、交易所、行情/最后确认时间、数据状态；大标题「当前合约市场：……」+ 一句不夸大的解释；分开显示「哪方仓位相对集中」「OI 在积累或退出」「价格响应」「反转候选/证据不足」。核心信息一屏先读懂（手机默认无需横向滑动）。不要用红绿暗示直接开仓，涨跌绿红继承现有主题；风险强调另外用橙/文字/图标，不能仅颜色表达。

### 6.1 强制展示标准

| 指标 | 新手默认显示 | 专业展开与误区 |
|---|---|---|
| 全账户多空比 4.88 | 多头账户83.0%、空头17.0%；双向比例条；每100个约83多17空；24h +x pp | 原始 ratio=4.88；账户数量而非资金，非散户精确比例，非新增开仓 |
| 大户账户多空比 | 72%净多/28%净空（示例）；大户账户定义 | 比率、时间、来源、头部账户定义 |
| 大户持仓多空比 | 大户持仓规模54%多/46%空（示例） | 持仓规模而非人数；同口径才能比较 |
| 人数/仓位分歧 | 全账户多头83%、大户持仓多头54%，相差29个百分点 | D1/D2/D、原始值、历史分位；不能直接推断小账户资金 |
| OI | 10万→10.86万 BTC，24h +8.6%，未平仓合约数量增加；4h变化 | BTC数量/美元名义价值分列，历史分位，不称新增多单/实际杠杆倍数 |
| 资金费率 | 多头付空头；+0.008%/8h；1万U名义仓位每次0.8U、每天约2.4U | 已结算/预估区分、周期、历史分位、成本假设 |
| 主动成交 | 主动买42%/卖58%；净主动卖出 x BTC；现货和合约两条比例条 | CVD、归一不平衡、时间范围/交易所/累计起点；不是人数/真实资金净流入 |
| 价格响应 | 买盘增加但价格未上涨/卖盘增加但价格未下跌；给出同期价格和流量 | z4、imbalance、原始价格、窗口、条件、失效情形 |
| Coinbase 溢价 | Coinbase 同期价格比币安修正后高/低0.12% | 公式、三报价、时间、来源，不称机构净买卖 |
| ETF | 最近已公布日净流入/流出 X 亿美元，公布日期 | 当日/累计/修订与发布时间，BTC背景，不当短线信号 |
| 强平 | 已观测到多头/空头强平金额、时间覆盖 | 采样与断线警示，不冒充全市场完整值；数据不可用显示未知 |
| 历史分位 | 历史第98百分位、实际样本数与跨度；高于大多数过去观测 | 中位秩公式；非跌/涨概率；缺少历史时不显示极端标签 |

每卡必须有：主语与单位、直观数字、变化、文字解释、数据来源/时间、缺失与误区、专业展开公式/历史依据。涨跌百分比与占比百分点明确区分；0 是真实 0，缺失显示「暂无/过期/数据不完整」，禁止展示 NaN 或空白无解释；所有示例/演示明确标「模拟」。所有颜色带文字、移动端可触达，深浅主题继承项目 CSS token；支持键盘操作、可访问图表摘要，不依赖 hover。不要用未经验证的「预测成功率」「筑底进度80%」。

### 6.2 页面顺序

1. 顶部市场状态：一句话结论（描述或候选），证据支持、冲突、缺失、何时失效；即时价格另列。
2. 谁在做多/空：三类比例条、24h/7d变化、历史分位和高拥挤持续时长、大小资金分歧。
3. 杠杆是否积累/退出：OI 数量变化、费率成本、可选强平观察；不把正常费率判成严重拥挤。
4. 现货 vs 合约主动成交：两条比例条、净主动成交、价格响应；BTC现货溢价和ETF背景独立。
5. 「反转条件观察」：底部/顶部双向证据，不是百分比进度；每项支持/反对/未知/不适用，注明非必要条件。包括账户拥挤变化、OI变化、费率、价格响应、现货承接、独立价格突破；允许反转时多头仍占80%以上。不能硬性要求全部条件通过。
6. 共享时间轴联动图：价格蜡烛、三类占比(0–100%)、OI基础币、已结算费率（真实结算标记）、现货/合约CVD 或 imbalance、状态事件、可选溢价；图上十字同步、缩放、区间 24h/7d/30d/90d、缺口断线而非连线；鼠标/触屏查看同一时刻的来源与值。专业模式可折叠副图，手机优先关键摘要。
7. 时光机：指定历史 asOf，计算独立状态，默认不显示未来；可显式开启「事后结果」用灰色区分；2026-08-19、9月约87k、11/12月下跌设为待核实案例快捷入口；实际日期、价格以下载数据核实，不能硬编码前文报道数字；异常/缺失如实显示。支持正常牛市、V形反转和失败信号案例。
8. 历史研究：本状态样本数、对照、4/24/72/168h 收益、区间、资金费和成本、MAE/MFE、样本外结论；没有优势则显式写「无可证明优势」，没有数据写「样本不足/待验证」，不以颜色伪装建议。

示例总览文案（模拟）：
> 当前：疑似逆势多头积累。全账户83%净多、17%净空，大户持仓54%多、46%空；多头账户相对集中，24h未平仓数量增加8.6%，价格仍下行，现货主动卖盘占优。市场存在多头清算压力，但不能凭这些确认还要跌。下一步观察：OI是否停止增加，价格能否停止创新低，现货需求是否改善。若核心条件消失，重新分类。数据：币安BTCUSDT永续，确认时点xx；策略优势：尚未验证。

## 7. 历史研究：先验证再赋予预测意义（P0）

### 7.1 研究问题与实验登记

| 编号 | 假设与对照 |
|---|---|
| PMI-01 | 多头≥75/80/85%（分别检验）及历史95%分位，未来是否更易下跌？与同币种、同趋势、同波动率/时段基准比较 |
| PMI-02 | 高多头持续4/24/72h、首次升过阈值、已经持续高位、开始回落，哪种信息具有增量？高位不代表正在抄底 |
| PMI-03 | D1/D2/D 与各自变化分位；对比只用全账户比，检验分歧的额外信息 |
| PMI-04 | 下跌+多头占比升+OI增，vs 只有下跌、下跌+OI增；镜像空头；判断未来延续/清算风险代理 |
| PMI-05 | 下跌+OI减少/极端减少+费率回落；比较高账户占比仍存与已缓解两组；有真实强平数据才加验证 |
| PMI-06 | 合约与现货 CVD 方向/强度背离、买/卖盘价格响应失效；控制同期收益、波动、成交量 |
| PMI-07 | 空头拥挤+价格不再下行+现货支持，vs 仅负费率、仅空头拥挤；对称多头陷阱 |
| PMI-08 | 12状态的增量价值；消融：价格基线→仓位→OI/费率→订单流→现货，按预注册顺序 |
| PMI-09 | 80% 高多头期间实际反转案例；统计高占比时继续上涨与先跌后涨的反例；检验「必须出清才见底」是否被反例否定 |
| PMI-10 | 独立价格确认后风险收益改善与否；不是调用原有转强信号；跨周期及执行成本敏感性 |

冻结 `research_spec_version` 与候选阈值/样本筛选/比较族，先写实验登记再跑，不根据 8月19日或87k后的结果临时改规则。上述案例是可视化案例研究，已知结果造成选择偏差，**不得作为训练/选参数或无偏样本外优势证明**；记录在方案形成时已知 2026-08 至 12 月，若纳入历史 holdout 只能称回顾性验证；冻结后新增数据做真正 forward/paper 验证。建议 2021起有效历史，按实际覆盖确定起点；BTC/ETH 分开及合并（币种相关不视为独立样本）。训练/验证/最后12个月冻结回顾性测试，滚动 walk-forward；事件跨边界 purge/embargo ≥最长观察期168h，阈值仅用过去可得数据。对多档阈值/窗口/方向/币种/收益期限按研究族 BH-FDR 校正，记录全部实验包括失败。阈值没有通过也保留描述性指标。

### 7.2 评价口径

- 每个事件从可知时间之后首个可执行价格入场（不在触发 bar 偷用收盘）；4h/24h/72h/168h horizon；固定方向、成本、假设与执行时间写入。事件连续高位只首次触发，按 horizon 非重叠采样或 block bootstrap/聚类稳健统计；不能把72h连续高位当72个独立事件。
- 对照至少无条件、同价格趋势/波动背景、价格-only 模型（用 PMI 独立价格特征）、funding-only、ratio-only；匹配过去信息、同时间范围、相似交易成本；不要只与随机涨跌50%比较。
- 输出收益均值/中位数、上涨下跌比例、净期望、95% CI、对照差异、FDR q、N与有效事件数量、覆盖、MAE/MFE（基于入场后 high/low）、资金费、手续费+滑点（默认复用仓库通用成本口径作为研究初始假设，另测低/高成本）、最大回撤（独立可执行策略资金曲线才有意义）、止盈止损首触。OHLC 同一根同时碰止损/止盈无法辨序，使用更细K线或保守不利/区间报告；不得假定完美成交。
- 合约收益以名义仓位为基准，不模拟高杠杆强平除非有真实交易所保证金/维持保证金/标记价模型；可选杠杆情景须明确假设，不当真实收益。强平风险代理如未来24h不利波动阈值、实际观测强平（覆盖可靠时），不可把未来价格下跌当已证实发生强平。
- 候选晋级：至少 100 个独立总体事件、最终回顾性 holdout 至少30个独立事件（每主方向报告）、校正 q<0.05、净收益差为正且区间下界>0、BTC/ETH 或相邻子期方向一致、不同合理成本/时间延迟下不崩溃；这是初始审查门槛，不是盈利保证。记录所有门槛，若未满足标无证据/样本不足，不放宽门槛追求好看结果。真实可交易结论还需冻结后的前瞻验证；不输出「下跌概率」除非明确事件标签、时间尺度、基准、校准、样本外和可靠区间。
- 输出机器可读 JSON + 中文 Markdown 报告，含数据版本/代码 commit/参数/缺口/时间对齐/样本范围/对照/全部结果；UI 与 CLI 读取同一研究结果，不写死胜率。历史回放与实时引擎同一 pure function；截断未来数据前后 `asOf` 输出完全一致。

## 8. 工程架构与 API（建议路径）

```
src/lib/pmi/
  types.ts        # 独立类型、单位、provenance、证据模型
  rules.ts        # 版本化参数与候选阈值
  adapters.ts     # 唯一数据接入层，只返回原始数据
  features.ts     # 特征与窗口对齐、完整性校验
  regime.ts       # 独立价格背景
  state.ts        # 多轴分类、优先级、冲突、退出
  evidence.ts     # 确定性中文解释、失效与观察条件
  page.ts         # 聚合/缓存/时点，缺失降级
  research.ts     # 独立实验定义/评估/结果加载
src/lib/data/pmi-metrics.ts # 新采集、归档解析与覆盖
src/app/perp/page.tsx
src/app/api/perp/dashboard/route.ts
src/app/api/perp/series/route.ts
src/app/api/perp/research/route.ts
src/components/perp/{PerpView,MarketState,CrowdingCard,LeverageCard,OrderFlowCard,
                      ReversalEvidence,LinkedChart,ResearchPanel,DataHealth}.tsx
scripts/research-data/pmi-*.ts
 tests/pmi-*.test.ts
 docs/PMI_DATA_AUDIT.md / PMI_RESEARCH.md / PMI_OPERATIONS.md
```

新 API 使用现有 `withRoute/limited/findCoin` 等通用 guard，校验 symbol 与 timeframe、asOf、区间和最大点数，防止任意 SQL/URL；默认 BTC/ETH allowlist；旧 `/api/perp?coin=...` 保留。所有接口只读且 server-side 计算；客户端不重复分类。建议 `GET /api/perp/dashboard?coin=BTC&tf=1h&asOf=...`（省略为最新），返回版本、源、asOf、confirmedAt、state/features/evidence/conflicts/missing/dataHealth/researchStatus。 `series` 同时基点的对齐序列，限制窗口与分页，`research` 返回已计算报告/研究状态，不在请求内跑回测。`status:ok|partial|unavailable|unsupported`；partial 允许原始卡展示，但核心数据不足时 main state=unknown；附结构化 reason（missing/stale/invalid/unsupported/sourceMismatch/insufficientHistory）。缓存按 symbol/source/tf/asOf/algorithmVersion/数据修订版本，限制回放缓存大小；后台预计算最新状态，数据变更后失效。新任务按现有日志/告警框架；可选增 `signallight pmi --sync/--status/--research`，实际 CLI 规范以项目当前实现为准，不改变现有命令。后台管理员可见覆盖、失败、最后成功、存储、研究版本；V1 不默认推送任何买卖告警。

## 9. 开发里程碑及交付验收

**M0 数据审计**：输出真实 ZIP/REST 样本和 schema，BTC/ETH 各字段覆盖与缺失、数据口径对账、时间可用性方案、现有服务器 DB/网络限制（若无法访问生产只做本地审计，不冒充生产）。明确最早可用时间和哪些实验能跑。  
**M1 采集与数据层**：独立迁移、历史回补、增量同步、健康检查、严格 source/timestamp/quality；保留旧 API。  
**M2 独立引擎**：纯函数、状态/证据、参数版本、回放一致性、依赖测试。  
**M3 研究**：PMI-01~10 可运行，真实数据允许的实验全部输出（缺数据记 blocker）；至少核查 2026-08-19、约87k至12月的历史案例，不强行解释。  
**M4 页面**：新手/专业模式、全部展示规范、图表联动、回放、研究状态、手机深浅色；数据不足时可读，未验证不展示预测评分。  
**M5 稳定化（P1）**：额外强平/溢价采集、更多交易所、跨平台一致性、多时框；不在 V1 扩大范围。实际可获得数据决定进度，不设虚假完成日期。

### 9.1 必须通过的测试

| 编号 | 测试与预期 |
|---|---|
| T01 | R=4.88 → 多83.0%/空17.0%；R=4 → 80%/20%；R=1 →50/50；反向、无效、0/100 边界；真实原始占比优先且校验 |
| T02 | 80→83% 显示+3个百分点；29pp与log背离分开；头部比例与人数不能互相冒充 |
| T03 | 100000→108600 BTC OI +8.6%；仅美元名义价值随价格变化不能判仓位增长；跨源/缺锚点返回null |
| T04 | 0.00008/8h 与10000U成本：每次0.8、每天2.4；4h周期归一、负费率、历史周期变化、当期未结算不可泄漏 |
| T05 | v=100,tbv=42 → 买42%、卖58%、delta=-16；缺失/不完整/无成交不造假；现货/永续分别统计 |
| T06 | 同一时点数据严格对齐，跨平台不能混接；archive 10:05样本不得作为10:00已知；未来添加后历史asOf哈希一致；ETF修订不泄漏 |
| T07 | 原始 fixture 生成 S01…S12 与 S00，方向镜像；输入冲突/缺失/过期/相同数值但不同价格背景给不同状态；83%多头且现货强、上涨不能自动看空 |
| T08 | 多头高占比+OI骤降分类为仓位退出候选而非持续开多；无强平feed不宣称强平；强平断线显示partial，不显示0 |
| T09 | 归档空字段、坏行、不同表头、重复/重启、历史已补OI仍需补多空比；REST/归档冲突记录；SQLite 新/旧 schema 升级与备份恢复 |
| T10 | PMI 无旧业务结论依赖；同一原始输入不受旧 trend 参数修改影响；独立规则版本、纯函数确定性 |
| T11 | 研究：非重叠、真实可知时间、下一bar入场、资金费、成本、MAE/MFE、同bar触碰歧义、样本外隔离、FDR、样本不足、无优势；禁止伪胜率 |
| T12 | UI 360/390/768/1280px、暗亮主题、键盘/触屏；所有比例正负单位与分位解释完整；缺失/失败/回放/模拟明显；同时间轴联动 |
| T13 | 原有 /api/perp、分析工作台、盯盘、ETF、滚仓、其他页面行为和历史测试无回归；旧安装更新回滚机制不受影响 |
| T14 | API 参数非法、超大区间、非支持币种、限流；缓存隔离、后台互斥、失败重试、数据库预算；记录性能实测，不虚构指标 |

命令：`npm test`、`npm run typecheck`、`npm run build`，并运行新增研究脚本、迁移测试与页面检查。以实际通过输出为准；失败列出原因与未解决风险。提交截图至少：新手桌面/手机、专业联动图、数据缺失、83%多头在不同市场背景、历史回放和研究无优势状态。交付清单：变更文件、迁移、数据源/覆盖、完整实验报告、未验证项目、实际测试日志、升级与回滚说明、PR链接。

## 10. 参考与决策记录

仓库相关路径（审查时 main；实现时固定 commit）：
- <https://github.com/linlea666/pro/blob/main/src/lib/data/perp.ts>
- <https://github.com/linlea666/pro/blob/main/src/lib/data/archive.ts>
- <https://github.com/linlea666/pro/blob/main/src/lib/data/klines.ts>
- <https://github.com/linlea666/pro/blob/main/src/lib/data/flows.ts>
- <https://github.com/linlea666/pro/blob/main/src/lib/data/footprint.ts>
- <https://github.com/linlea666/pro/blob/main/src/lib/types.ts>
- <https://github.com/linlea666/pro/blob/main/src/lib/server/db.ts>
- <https://github.com/linlea666/pro/blob/main/src/lib/server/jobs.ts>
- <https://github.com/linlea666/pro/blob/main/src/lib/research/engine.ts>
- <https://github.com/linlea666/pro/blob/main/src/lib/ta/funding.ts>

本方案明确由用户要求的约束：面向永续合约、所有指标通俗直观、共享原始数据但独立算法。本文建议的名称、路径、币种优先级、周期、规则与分位阈值、状态优先级、实验门槛和留存均为设计默认值，未经回测；Codex 应保留可配置性与版本记录，任何变更说明原因。未连接生产数据库、未实际下载归档样本、未执行回测/构建、未改仓库。历史案例日期和真实行情以原始数据重新核实，不依赖前文聊天中的价格或第三方摘要。首版目标是**可审计地识别市场结构，不承诺方向预测或盈利**。
