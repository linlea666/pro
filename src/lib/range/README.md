# 震荡智能 V4.0 内核

研究和页面共用这一份（同 `ta/watch.ts`、`ta/patterns.ts` 的约定）：服务器的实时计算、命令行、回测都只调用 `engine.ts` 的 `step` / `replay`，前端不另算。

- `rules.ts`：全部参数（`RANGE_RULES`）、`configHash`、版本号；
- `series.ts`：逐根递推的 RMA（同 Pine `ta.rma` 的种子）和小工具；
- `footprint.ts`：5 分钟分档足迹的拼接、校验、按箱体固定分桶、POC / VA、堆叠失衡；
- `box.ts`：R0–R3 箱体引擎；
- `warn.ts`：首次冻结预警状态机（J0 用足迹，J0t 用 K 线的主动买入量 tbv）；
- `follow.ts`：突破后跟踪；
- `lux.ts`：LuxAlgo 原版独立数值基准；
- `engine.ts`：把以上串起来，逐根 `step`，状态可序列化（checkpoint），`replay` = 从头 fold。

和 Pine V3.3 的差别（都在测试里锁定）：
1. 只处理已收盘 K 线，等同 Pine 的 `barstate.isconfirmed` 恒为真；
2. 足迹来自币安永续 aggTrades，按 5 USDT（BTC）分档，Pine 是平台足迹 100 tick 一行；
3. 堆叠失衡的“对角 300%”按 TradingView 文档的定义独立实现（平台的 `has_buy_imbalance` 不可见）；
4. 新增 `M2t` / `J0t`：用 K 线自带的主动买入量（交易所按逐笔汇总的真实数，没有价格分档），单独命名，不冒充足迹；
5. 研究统计（成箱 / 破前 / 固定时点 / 冻结预警 / 原版三种口径）不在逐根状态里累计，改在 `research.ts` 按箱体记录计算。
