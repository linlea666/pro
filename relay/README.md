# KOLCue 远程数据源插件（kolcue-relay/1）

独立部署的插件服务：轮询 cryptostrategyget.com 公开展示的币安带单员数据（持仓、逐笔成交、历史仓位），整理成 `kolcue-relay/1` 协议，由 KOLCue 主动来调。协议规格以 KOLCue 提供的 `RELAY-PLUGIN.md` 为准。

和信号灯网站**完全分开**：代码只在 `relay/`，自己的 `package.json`、依赖、测试、数据库、systemd 服务和管理命令；网站的类型检查、测试和构建都不包含这个目录（根目录 `tsconfig.json` 排除了 `relay`）。两边互不 import。

## 结构

| 文件 | 内容 |
|---|---|
| `src/main.ts` | 入口：读环境变量、开数据库、启动采集和 HTTP 服务 |
| `src/upstream.ts` | 上游接口和解析（字段不对就整页失败，不猜） |
| `src/limiter.ts` | 全局限速（默认 3 次/秒），优先级 热 > 常 > 冷 > 历史 > 目录 |
| `src/collector.ts` | 分级轮询、追快照、历史追查、退避与健康状态、快照发送 |
| `src/ledger.ts` | 仓位轮次：`opened_ms` / `position_id` 的推演（纯函数） |
| `src/snapshot.ts` | 快照组装和发送规则（纯函数） |
| `src/events.ts` | 事件表（先落库再下发）和 SSE 长连接 |
| `src/server.ts` | 签名校验、IP 白名单、各接口 |
| `src/marks.ts` | 币安合约标记价（每 10 秒一次 premiumIndex） |
| `src/db.ts` | SQLite 表结构；迁移只能追加 |
| `deploy/relay.sh` | 服务器安装 / 更新 / 管理命令（装好后是 `kolcue-relay`） |

## 本地开发

需要 Node 22.6 以上（直接运行 TypeScript：`--experimental-strip-types`）。规则同网站：内部 import 用相对路径带 `.ts`，不用 enum 和参数属性。

```bash
cd relay
npm install
npm test             # 不联网，用假上游
npx tsc --noEmit
RELAY_SECRET=$(openssl rand -hex 32) RELAY_LISTEN=127.0.0.1:7600 RELAY_DB=./dev.db npm start
```

## 部署（和信号灯同一台服务器）

```bash
# 没有域名：插件自己用自签名证书提供 HTTPS，端口 7600
curl -fsSL https://raw.githubusercontent.com/linlea666/pro/main/relay/deploy/relay.sh | sudo bash -s -- install --allow-ip <KOLCue 服务器 IP>
# 有域名：装 Caddy 自动申请证书（安全组放行 80 / 443），插件只听 127.0.0.1
curl -fsSL https://raw.githubusercontent.com/linlea666/pro/main/relay/deploy/relay.sh | sudo bash -s -- install --allow-ip <KOLCue 服务器 IP> --domain relay.example.com
```

装完会打印要填到 KOLCue 后台「配置 → 数据源 · 远程插件」的地址和密钥（之后可用 `sudo kolcue-relay secret` 再看）。云服务器安全组要放行插件端口（最好只对 KOLCue 的 IP）。

服务器上的位置：代码 `/opt/kolcue-relay/current`、数据库 `/var/lib/kolcue-relay/relay.db`、配置 `/etc/kolcue-relay/relay.env`、服务 `kolcue-relay`。

常用命令：

```
sudo kolcue-relay status     运行状态、健康检查、上游和币安连通性、内存、最近的警告、成交延迟统计
sudo kolcue-relay logs       实时日志（JSON 行）
sudo kolcue-relay update     更新（版本号是 relay/ 目录的 git 树哈希：只改网站的提交不会重启插件；失败自动回滚）
sudo kolcue-relay config     编辑配置，之后 restart
sudo kolcue-relay secret     打印地址、密钥、自签名证书指纹
```

`signallight update` 不会动插件，`kolcue-relay update` 也不会动网站。

### 资源优先级

服务器只有 2 核 / 1.6 GB。插件的 systemd 服务设了 `CPUWeight=500`、`IOWeight=500`（网站是默认的 100）、`Nice=-5`、`MemoryLow=128M`、`OOMScoreAdjust=-800`：争抢时插件先拿到 CPU 和磁盘，内存不够时系统先杀网站。插件本身很轻：堆上限 160 MB，空载 RSS 约 40 MB（本地实测），每秒最多 3 个上游请求；跟满 20 个交易员时的实际内存部署后用 `kolcue-relay status` 看。

### 环境变量

| 变量 | 说明 |
|---|---|
| `RELAY_LISTEN` | 监听地址，默认 `127.0.0.1:7600`；自签名模式安装脚本设为 `0.0.0.0:7600` |
| `RELAY_SECRET` | 签名共享密钥（≥ 32 字节），安装脚本自动生成 |
| `RELAY_ALLOW_IPS` | 允许的来源 IP，逗号分隔；留空不限 |
| `RELAY_TRUST_PROXY` | 在 Caddy / nginx 后面时为 1（来源 IP 取 `X-Forwarded-For` 最后一个） |
| `RELAY_DB` | SQLite 路径 |
| `RELAY_MAX_RPS` | 上游全局限速，默认 3 |
| `RELAY_TLS_CERT` / `RELAY_TLS_KEY` | 设了就由插件直接提供 HTTPS |
| `RELAY_LOG_LEVEL` | `debug` / `info`（默认）/ `warn` / `error` |

## 实现要点（和规格对照）

- **页大小 50**：上游四个分页接口实测都接受 `pageSize: 50`，比网站用的 10 少 4/5 的请求；翻页逻辑照旧。
- **快照必须完整**：持仓翻完所有页、每页 `total` 一致、条数等于 `total`、所有持仓 `ctime` 相同（翻页途中上游刷新了就重拉一次，还不一致就丢弃），任何字段非法整份丢弃。
- **空仓快照的时间**：上游空仓时没有任何 `ctime`。`taken_at_ms` 用估算值：紧跟在一份有持仓的快照后面时取它的 `ctime + 1`，否则取“抓取时间 − 75 秒”按整分钟取整，保证不晚于上游真实的快照时间、并且单调递增。这类快照在库里标 `estimated`。部署后可以观察几个交易员的 `ctime` 是否全站统一，统一的话可以改成借用其他交易员的 `ctime`。
- **opened_ms / position_id**（§5.1）：
  - 订阅后第一次只把成交第 1 页记为基线（不推演），由第一份快照对齐：快照里台账没有的持仓，从成交第 1 页往回翻（最多 20 页 × 50 条），按“开仓减、平仓加”倒推到从空仓起的第一笔开仓；翻到上游最早的成交还不够，就取能看到的最早一笔开仓；都找不到才用首次看到它的快照 `ctime`（记警告日志）。
  - 之后每笔新成交实时推演：空仓后的第一笔“开”开新一轮，“开”加仓、“平”减仓，减到 0（容差为该笔成交的 1%）这一轮结束；快照里消失也结束（快照时间晚于这一轮最后一笔开仓才算）。看似全平但更新的快照里还在，说明没平完，这一轮继续，ID 不变。
  - 历史仓位：同 symbol + 方向、`opened_ms` 与 `createTime` 相差 ≤ 2 秒的那一轮复用 ID。另外，对“用首次看到时间”定下的轮次，如果历史记录的 [createTime, utimeFmt] 包含它，也复用它的 ID（同一 symbol + 方向的仓位不会重叠，一定是同一仓位）。
  - 停机很久、成交超过 20 页没接上时，重新按快照对齐（还开着的仓位会从成交里倒推出同一个 opened_ms）。
- **标记价**：币安拿不到的 symbol，`mark_px`、`upl` 填 0，快照照发。
- **健康**：按交易员计。成交、持仓、历史任一类请求从第一次失败起连续失败 2 分钟发 `backoff`，10 分钟发 `down`，全部恢复发 `ok`；只在变化时发，状态存库，重启不重发。
- **事件流**：同一时间一条；新连接关掉旧连接；`after_seq` 早于保留范围或大于库里发过的最大 seq 时先发 `reset`。
- **延迟观测**（§4.3）：每 10 分钟一行 `成交延迟` 日志：发现新成交比成交时间晚多久、反映它的快照 `ctime` 比成交晚多久、插件拿到这份快照比成交晚多久（P50 / P90）。

## 验收清单对照（§8）

| 项 | 怎么验证 |
|---|---|
| 签名 / 测试向量 | `tests/units.test.ts`、`tests/server.test.ts` |
| meta、目录、订阅、快照、历史翻页 | `tests/server.test.ts` |
| 翻页失败 / 条数不符不发 | `tests/collector.test.ts`「拉不全不发」 |
| 同一 ctime 不重发、90 秒心跳 | `tests/collector.test.ts` |
| §5.1 验收向量 | `tests/ledger.test.ts`、`tests/collector.test.ts` 第一个用例 |
| 事件流续传、reset、ping、新连接关旧连接 | `tests/server.test.ts` |
| 重启后状态都在 | `tests/collector.test.ts`「重启」 |
| 退避与 backoff / down / ok | `tests/collector.test.ts`「健康」 |
| 真实上游（mark_px、翻页、延迟） | 部署后看 `sudo kolcue-relay status` 和日志 |
