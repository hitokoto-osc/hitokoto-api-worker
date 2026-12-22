# Hitokoto API Worker 设计与执行计划

**评审稿 v2 · 2026-12-22**　目标仓库 `hitokoto-osc/hitokoto-api-worker`，首发支持 Node.js、Bun 和 Cloudflare Workers。

**同步器发布完整、可查询的句库快照。Hono 入口只读快照，每次请求重新抽句。** 更新句库无需发布代码。默认部署一个服务，读写模块可以独立运行。用户不需要自建数据库。

适用范围为自托管的一言语句 API v1。以 [Rust 主线 9e2e005](https://github.com/hitokoto-osc/hitokoto-api/tree/9e2e005699f8f9af206a673e47a1b7879a0be6f6) 的查询行为为基准。本文定义实施目标，本机已验证最小 HTTP 适配和实库索引尺寸，云端性能待测。

## 1. 两条路径，一个版本边界

```text
上游清单和分类文件
       ↓
定时器 / sync 命令 → 同步器 → 校验、建索引、暂存
                                  ↓ 条件发布
                           IndexableStore
                                  ↑ 固定快照、读取命中行
GET / → 平台入口 → Hono → 查询与抽样 → 编码 → Response
```

例如 [1.0.1436](https://cdn.jsdelivr.net/gh/hitokoto-osc/sentences-bundle@v1.0.1436/version.json) 更新到 [1.0.1437](https://cdn.jsdelivr.net/gh/hitokoto-osc/sentences-bundle@v1.0.1437/version.json) 时，12 类中只有 g 文件摘要变化。同步器复用其余 11 类，重建 g 的索引和正文。最后一次条件写成功前，API 继续读旧版。已取得旧索引的请求即使在切换后才读取 g，也按旧对象键取值。

| 所有者 | 负责 | 边界 |
| --- | --- | --- |
| 同步器 | 发现版本、拉取、校验、构建、断点续跑 | 不响应抽句请求 |
| IndexableStore | 持久化索引和正文、隔离版本、条件切换 | 不解析 URL，不决定随机分布 |
| 查询核心 | 按长度确定可选行、按分类票数与行号抽样 | 不依赖文件系统、云 SDK 或 Hono |
| HTTP 入口 | 平台请求转换、参数、状态码、响应字节 | 不回源下载句库，公开请求不执行同步 |

### 必须保持的行为

1. **完整发布。** 只允许完整、通过校验且至少有一句的快照成为活动版本。暂存数据对查询不可见。
2. **一次抽样固定一个版本。** 索引、行位置、正文与句库元数据来自同一快照。允许短暂读取完整旧版，禁止拼接新旧数据。
3. **失败可恢复。** 进度丢失可重建，重复唤醒可重试，落后的写者不能覆盖已发布版本。可用性优先于追新。
4. **热路径有界。** 请求不扫描全库，不为全部候选句建数组。默认不缓存随机响应。读缓存限于快照视图和不可变正文。

## 2. IndexableStore 接口

HTTP 只拿到运行时只读门面。同步器拿到写接口。ID、引用与 Base 均为存储域内的不透明值。下面省略错误分支和具体编码。

```ts
type Head = Readonly<{
  generation: bigint
  nonce: string
  active: Snapshot | null
  previous: SnapshotRef | null
  floorVersion: BundleVersion | null
  pending: Progress | null
  quarantined: readonly QuarantineEntry[]
  paused: boolean
  health: SyncHealth
}>
type Base = Readonly<{ head: Head | null, etag?: string }>
type PartId = Readonly<{ format: number, key: string, sourceDigest: Digest }>

interface SnapshotReader {
  open(): Promise<PublicView | null>
  resolve(ref: SnapshotRef): Promise<Snapshot>
  readRow(view: Snapshot, at: RowRef): Promise<Uint8Array>
}

type Change =
  | { kind: 'init' }
  | { kind: 'checkpoint', progress: Progress, health: SyncHealth }
  | { kind: 'publish', ready: SnapshotRef }
  | { kind: 'rollback', target: SnapshotRef }
  | { kind: 'resume' }
  | { kind: 'observe', health: SyncHealth }
  | { kind: 'quarantine', entry: QuarantineEntry }
  | { kind: 'clear_quarantine', manifestDigest: Digest }

interface IndexableStore extends SnapshotReader {
  readHead(): Promise<Base>
  stageRaw(id: PartId, bytes: Uint8Array): Promise<RawRef>
  readRaw(ref: RawRef): Promise<Uint8Array>
  probePart(id: PartId): Promise<PartRef | null>
  readPartIndex(ref: PartRef): Promise<PartIndex>
  stage(part: VerifiedPart): Promise<PartRef>
  seal(candidate: Candidate): Promise<SnapshotRef>
  commit(base: Base, change: Change): Promise<'applied' | 'conflict'>
}
```

- **读视图。** `open()` 返回同一代的 active、previous 和脱敏状态。只有确定无控制记录才返回 null。存储异常单独报错。尚在初始化的记录可以有 pending 而没有 active。快照含格式号、协议与句库版本、清单摘要、上游更新时间、总数、各类引用和索引。保留两套顺序，抽样的 queryOrder 取自 version.json 的 sentences，状态的 statusOrder 取自 categories.json。校验分类集合一致、各自无重复。只暴露只读方法，不泄漏可变数组。
- **读正文。** 同步纯函数 `pick(view, query, draw)` 返回绑定快照 ID、分类键和类内行号的 RowRef。readRow 验证归属、范围和块摘要，复制出一行紧凑 UTF-8 JSON。默认 JSON 可直接输出，text 和 js 只需解析命中行。损坏和零候选分开处理。
- **准备对象。** stageRaw 与 readRaw 供分步构建，两端均核对原始字节。probePart 以三元组探查正文与索引，验证格式、摘要、长度及配对关系。未完成返回 null，冲突或损坏报错，成功返回含两个对象长度和摘要的 PartRef。readPartIndex 按引用验证并解码小索引。stage 验证产物，先写正文再写索引，探查通过才返回。所有写入均可幂等重试。
- **封存。** seal 对照固定清单和分类表，逐类 probePart、比对已提交引用、读取片段，合并索引并核对顺序、总数与完整性。只要整库非空就允许单类为空。写成不可变快照后返回引用。resolve 按引用读取，核对快照 ID 和格式。发布和回滚的校验走存储直读。
- **控制记录。** readHead 绕开缓存，一次取得内容及其存储令牌。commit 以同一个 Base 校验状态转换并构造新值，仅作一次条件提交。仅首次安装命令可对空基线执行 init，建立空记录。日常任务禁止自动重建丢失的 head。每次成功 generation 递增且生成独立的随机 128 位 nonce，两者共同构成 revision，禁止溢出和复用。冲突必须重新决策。超时结果未知则先回读核对，不能把错误当成空基线。

### 2.1 可寻址布局

所有对象位于独立环境前缀下。摘要键用小写十六进制。确定性编码固定字段顺序、字符转义和小端字节序。更改排序、校验规则或布局须升格式号。

| 相对路径或记录 | 内容 |
| --- | --- |
| `raw/<format>/<key>/<sourceDigest>` | 可选的已核验原文件，进度通过 RawRef 引用 |
| `parts/<format>/<key>/<sourceDigest>.bin` | 同类连续的完整行块。空类为零字节 |
| 同前缀的 `.idx` | PartId、正文长度及 SHA-256、条数、长度表、块目录和片段校验和 |
| `indexes/<snapshotId>` | 完整快照的确定性编码，ID 为其 SHA-256。包含分类片段与引用，排除检查时间、写者和 nonce |
| `head` | 唯一可变记录。内联活动快照字节，previous 仅存引用。R2 为对象，本地为单行记录 |

**长度与块。** 按包内 `(length, id)` 稳定排序。每类取 M = min(最大长度, 1000)，空类 M = 0。保存 M+2 个 uint32 起点，start[i] 为长度至少 i 的第一行，无则取 N，超过 M+1 的下标按 M+1 取值。查询闭区间对应 `[start[min], start[max+1])`。长度大于 1000 的行留在总数内，不能进入窗口。

每块不超过 65,536 B。块头是行数 n 和 n+1 个相对正文起点的 uint32 偏移，随后为 n 行无分隔符的 JSON。按顺序尽量装满，禁止跨块，单行上限 65,524 B。块目录每项 44 B，包括首行号、文件偏移、块长及 32 B SHA-256。全局索引不存行字节偏移。二分目录后做一次 Range，验证长度、摘要、计数和首尾偏移，再用相邻偏移切行。构建和加载均检查单调性、边界、连续性、哨兵和整数溢出。越界或未知格式一律拒绝。

**封装与尺寸。** head 依次存 4 B 魔数、uint32 格式号、两个 uint32 区长、紧凑 UTF-8 JSON 控制区、二进制活动快照和前述全部字节的 SHA-256。generation 在 JSON 内用十进制字符串。活动索引为空时区长为 0。禁止将数组编码为 JSON 或 Base64。控制区上限 16 KiB，活动区上限 32 KiB，超限停止推进并告警。进度仅记录摘要、阶段、位图和紧凑引用，源清单和分类表可按固定摘要重新读取。

以 [1.0.1437](https://cdn.jsdelivr.net/gh/hitokoto-osc/sentences-bundle@v1.0.1437/version.json) 的 12 类 11,375 行实测排布。逐文件核验清单大小与 SHA-256，用 Python 紧凑 UTF-8 JSON 模拟上述算法，最长 255。长度表 6,276 B，60 个块的目录 2,640 B，**合计 8,916 B**。正文含块头共 3,565,741 B。此数不含快照元数据、引用和控制区，P2 须记录真实 head 字节和每次重写成本。

### 2.2 抽样规则

先过滤不存在的分类和长度窗口为空的分类。未指定 c 时各有效类一票，有 c 时逐项保留重复票。先等概率选一票，再在命中窗口内等概率选一行。随机源注入 `draw(upperExclusive)`，实现应避免取模偏差。即使只剩一类也先 draw(1)，再 draw(窗口行数)。无有效票时不抽。测试注入固定序列。

| 请求 | 必须满足 |
| --- | --- |
| `/?c=a&c=a&c=k` | 两类均有效时三票依次为 a、a、k，与各类行数无关 |
| `/?c=a&c=b&min_length=35&max_length=40` | 在 Rust 测试包中 b 的最小、最大值跨过区间但没有合格行，必选 a |
| `/?c=l` | 在含空 l 的 1.0.1 测试包中返回 400，其他分类仍可用 |

参照 [index.rs](https://github.com/hitokoto-osc/hitokoto-api/blob/9e2e005699f8f9af206a673e47a1b7879a0be6f6/crates/hitokoto-api/src/index.rs)。使用包内 length，不以 JavaScript 字符串长度重算。


## 3. 包拆分与平台入口

采用一个 TypeScript ESM monorepo。建议用 pnpm workspace 管理依赖，锁定编译器、Hono 和适配器版本。启动和测试显式选择运行时，Bun 与 Node.js 使用同一份源码。首版工作区包均为私有，不发布 npm 包。

```text
packages/
  core/          模型、IndexableStore、查询、二进制布局
  sync/          来源、校验、构建、状态推进
  http/          Hono 应用、v1 参数与输出、GBK 表
  store-fs/      Node.js 和 Bun 的持久目录和本地 SQLite 控制行
  store-r2/      绑定适配器，可选独立 S3 子入口
apps/
  server/        node.ts、bun.ts、sync-cli.ts
  worker/        fetch、scheduled、可选认证唤醒
tests/
  contract/      存储与 HTTP 共用验收
  fixtures/      固定来源、授权说明、合成故障样本
  e2e/           真实监听器、workerd、部署后验证
tools/           生成 GBK 表、固定基线、测量产物
```

**依赖方向。** core 仅用 Web 标准与纯函数。sync、http、store-fs、store-r2 分别只依赖 core 的内部契约，禁止横向导入。apps 负责组装，测试工具不能进入产品包。CI 检查依赖图、循环依赖与 Worker 产物，禁止将 node:fs、Node 监听器、Bun 全局或测试数据打进 Worker。

**按请求注入。** [Hono app.fetch](https://hono.dev/docs/api/hono) 在模块级复用同一棵路由树。createApp 只接收无状态配置。Bindings 是自定义能力集合，handler 从 c.env 取本次请求的 reader、时钟、抽签、日志和可选管理能力。不同入口示意如下。

```ts
// apps/server，Node 和 Bun 分别选择一个启动器
const app = createApp()
const fetchHandler = (req: Request) => app.fetch(req, servicesForServer())
serve({ fetch: fetchHandler, port })
Bun.serve({ fetch: fetchHandler, port })

// apps/worker，原生同步模式
const app = createApp()
export default {
  fetch(req, env) {
    return app.fetch(req, servicesForRequest(env))
  },
  async scheduled(event, env) {
    await syncStep(sourceFor(env), storeFor(env))
  }
}
```

reader 只导出 open、resolve、readRow 三个方法，平台对象留在适配器内。管理子路由接收独立的鉴权、限流和 `onSync(): Promise<SyncStepResult>` 回调，不导入 sync。外部写者模式省略 scheduled 和管理能力。S3 SDK、node:sqlite、bun:sqlite 走分离入口，Worker 构建不得包含它们。

| 级别 | 接入方式 | 存储和调度 | 交付承诺 |
| --- | --- | --- | --- |
| Tier 1 · [Node.js](https://hono.dev/docs/getting-started/nodejs) | @hono/node-server | 持久目录和独立 sync 命令 | 具备内置 SQLite 的受支持 LTS、容器、真实端口回归 |
| Tier 1 · [Bun](https://hono.dev/docs/getting-started/bun) | Bun.serve | 同一文件实现和 sync 命令 | 独立运行 CI，覆盖重启、替换及字节输出 |
| Tier 1 · [Cloudflare Workers](https://hono.dev/docs/getting-started/cloudflare-workers) | 原生 fetch 与 scheduled | R2、Cron，单 Worker 为默认 | Wrangler 与部署按钮，验证首次加载、回滚和资源限制 |
| Tier 2 候选 | Vercel Node.js、腾讯 CloudBase HTTP，后续 Cloud Run、AWS Lambda Web | 按厂商接持久化和定时任务 | 仅在通过平台验证后提供示例，不保证每版同时发布 |
| 暂缓 | EdgeOne、ESA、Lambda Event/Edge、Fastly 等 | 另测绑定、网关和存储语义 | 不将 Hono 能启动等同于整套功能可用 |

[Vercel Schedules](https://vercel.com/docs/schedules/limits) 与旧 Cron 限额不同。[CloudBase V2](https://docs.cloudbase.net/cloud-function/v2) 可复用 Node.js 服务，但需外部调度。无条件写或事务时，不承诺并发发布。D1 可后续用事务实现，最终一致 KV 暂不直接充当控制记录。[Deno Deploy](https://docs.deno.com/deploy/) 已公告 2027 年 4 月停服，不安排模板。

## 4. 同步、并发与恢复

### 4.1 一次推进做什么

```text
发现 → 固定清单 → 逐类探查 → 复用或构建 → 封存 → 发布
                    ↑            ↓
                    └── 存进度 ──┘
       瞬时错误 → 延迟重试      确认损坏 → 隔离
```

每步先 readHead，再计算，最后最多提交一次 head。仅在未暂停、到达重试时间且目标未隔离时推进候选。正常路径不持跨请求租约。两个写者可重复计算，冲突后丢弃原决定，按新记录重新选择动作。

1. **发现。** 从[上游](https://sentences-bundle.hitokoto.cn/version.json)读取清单。生产只接受协议 1.0.1、全部文件均有 size 和 SHA-256 的包。用 SemVer 比较 bundle_version，时间只作展示。floorVersion 为历史最高已发布版本，仅允许严格更高版本首次进入 pending。相同版本与同一摘要无需操作，同版异摘要或降级报警。无变更时 observe 只更新健康信息，状态稳定时每小时最多写一次。
2. **固定。** 用 files_url 的版本标签回读清单，核对原始字节摘要。标签 404、5xx、短期清单不同步先按传播延迟处理。无版本占位符的镜像在每次恢复及发布前复核清单。镜像切版则丢弃过时计算，验证更新版本后用 checkpoint 替换候选。checkpoint 固定来源配置 ID、目标版本、格式、清单摘要、分类表摘要、阶段、完成引用、重试次数和下次执行时间。新标签通常等当前候选完成后再处理。持续不可达时允许通过条件提交用更高的已验证候选替代。
3. **逐类准备。** 仅允许配置内 HTTPS 主机和受控相对路径，限制大小、超时与重定向，拒绝路径越界、别名、重复分类及重复记录路径。先校验 categories.json。逐类按 PartId 探查可复用对象。缺失时取原始字节，比对长度和 Base64 SHA-256，按需暂存。严格解码 UTF-8，验证完整 JSON、字段类型、数值范围、分类归属和计数。所有包、片段、块校验使用原生异步 `crypto.subtle.digest('SHA-256', bytes)`。构建并 stage 后才将 PartRef 提交至进度。中断遗留的完整对象可复用。
4. **封存和发布。** seal 完成后可用 checkpoint 固定 ready 引用。publish 直读 resolve(ready)，核对其与 pending 的引用、清单、目标版本、格式、分类、完整分片列表及总量。再次检查未暂停、未隔离和版本高于 floorVersion。单次提交将旧 active 变成 previous，替换 active、floorVersion、健康信息，清空 pending。无需重新解析整库。
5. **隔离。** 确认清单或已固定文件损坏时，quarantine 按清单摘要写入原因码、版本和时间，清掉匹配的 pending。瞬时错误只退避。保持最多 16 项，成功发布时可清掉已被版本下限永久排除的旧项。满时暂停并告警，禁止挤出仍可能重试的条目。维护命令 clear_quarantine 只删指定项，不重置版本下限或暂停标记。

### 4.2 两种存储如何兑现契约

**本地目录。** 绝大多数数据是不可变文件。为避免残留锁，唯一 head 存在同卷 control.db 单行中，使用 [Node 内置 SQLite](https://nodejs.org/api/sqlite.html) 或 [Bun 内置 SQLite](https://bun.com/docs/runtime/sqlite)，无需外部数据库。使用本机支持文件锁的持久卷，排除网络共享盘。

- 初始化启用回滚日志 DELETE 与 synchronous=EXTRA。在[短事务](https://www.sqlite.org/lang_transaction.html) BEGIN IMMEDIATE 内比较是否为空或 generation 与 nonce 是否都一致，再写入新行并 COMMIT。冲突回滚，忙时限时重试，不在事务内等待网络。崩溃后由操作系统释放锁并由 SQLite [恢复日志](https://sqlite.org/atomiccommit.html)。打开者须具备完成恢复的目录权限。
- 不可变文件先在同目录写唯一临时文件并 fsync。所有本地写者在同一数据库写锁内重新检查目标，存在则查验一致，不存在才原子改名。POSIX 同步父目录及新建目录链，必要时对崩溃后复用的文件补刷。Windows 的 EPERM、EBUSY、EACCES 释放锁后有限退避再检查。失败不删除已发布文件，不能用超时强抢锁。先完成文件持久化，再单独提交 head。测试断电恢复和 Windows 重启前不承诺对应耐久等级。

**R2 绑定。** 私有桶[强一致读写](https://developers.cloudflare.com/r2/reference/consistency/)。readHead 保存同一次 GET 返回的 ETag。创建用 `onlyIf: { etagDoesNotMatch: '*' }`，更新用 `onlyIf: { etagMatches: base.etag }`，直接提交已读基线推导的新字节。控制写返回 null 或 412 视为冲突。不同 revision 保证重发相同快照时控制字节也不同。

- 不可变对象只允许条件创建。使用 [put 的 sha256 校验及 head 元数据](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)。已有、并发落败、超时或 429 后查验服务端 size 和 checksums.sha256，二者匹配才算幂等成功。缺对象时退避，内容不符则阻断发布。复用读取小 .idx 并核对 .bin 元数据，不全量回读正文。只存在 .bin 可按确定性产物补齐 .idx。已有索引却无正文视为损坏。缺服务端摘要时转离线完整校验，不信任用户元数据或以 ETag 代替 SHA-256。
- 依照 [R2 单键限速](https://developers.cloudflare.com/r2/platform/limits/)，同一写者对同键相隔至少 1.1 秒，CLI 可合批进度。多个入口限制并发，跨实例仍可能碰撞。429 按 Retry-After 和指数退避加抖动延后，控制写先回读判定是否已提交。Cron 每次只推进一步，不忙等。观察和进度更新会重写 head，但不可变索引缓存按快照 ID 复用。

### 4.3 回滚、故障与清理

**回滚只接受当前 previous。** 维护命令先直读并完整核验目标引用及全部正文，再用原 Base 提交。将目标置为 active，清空 previous 与 pending，保留 floorVersion，暂停同步，记录撤回摘要和原因。resume 仅解除暂停。比如 1437 回到 1436，读失败不能回退到 1437。恢复同步后，自动发布最早只能是 1438 或其他严格高于原上限的版本。无安全上版时拒绝回滚，需修复数据或发布更高版本。旧写者与管理命令均须通过同一 CAS。

| 情况 | 查询行为 | 恢复方式 |
| --- | --- | --- |
| 没有快照 | /ping、/status 可用，/ready 与抽句 503 | 手动初始化与定时推进共用流程 |
| 上游失败或写者中断 | 已提交视图继续服务 | 重读控制记录，按进度恢复或隔离 |
| 活动索引有效但窗口为空 | 400，不回退 | 正常业务结果 |
| 活动版有候选但读块失败 | 放弃本次选择，按 previous 重抽一次。无上版、上版无命中或再失败均为 503 | 标记降级，通知修复，禁止混用行号或临时覆盖在用对象 |
| head 读取异常 | 仅允许最近验证视图在宽限期内服务，否则 503 | 校验成功才刷新。缺失曾存在的 head 须停写并恢复备份，禁止自动清零历史 |

**缓存与时效。** 按环境、桶或目录、前缀、格式隔离。head 正常 TTL 30 秒，异常宽限截止最后成功验证后 5 分钟，命中不续期。已知坏块或撤回不得用旧缓存复活。只在当前视图仍引用时使用 previous，解析结果按快照 ID 缓存 30 秒。校验后的块按 PartId 和块摘要存进 8 MiB LRU。进程内合并 Node/Bun 并发读。Worker 仅在单请求合并 I/O，跨请求只复用已完成的只读值，不共享绑定、流或未完成 Promise，避免[跨请求 I/O](https://developers.cloudflare.com/workers/observability/errors/)。不依赖 caches.default。对同一实例乱序返回的旧代不得覆盖已知新代。

**清理。** 旧实例在回滚后仍有上述缓存窗口。紧急撤回须先停入口、排空请求、轮换缓存域并验证新视图后再放量。首版仅生成清理清单，禁在线 GC 和桶自动过期。维护期停写、停入口，确认所有在途任务结束，清缓存并自最后读者退出后等待超过 5 分钟。重读并保留 active、previous、保留点、备份、pending 及其全部引用，再核对未引用对象。无法确认排空时不删除。

## 5. 部署、触发与资源预算

### 5.1 部署方式

- **Node.js / Bun。** 初始化持久卷并执行一次 sync，之后启动 serve。初始化失败允许进程处于未就绪态。系统定时任务调用同一 CLI，可连续推进至完成，有总时限。一个卷指定一个常规发布者。手动命令也遵循条件提交。
- **Cloudflare。** 按[开通说明](https://developers.cloudflare.com/r2/get-started/)完成 R2 订阅结账，准备支付方式并按账户要求绑定。优先一个 Worker 加一个私有桶，按环境隔离前缀。[Cron](https://developers.cloudflare.com/workers/configuration/cron-triggers/) 每 5 分钟推进一步，空闲时每小时查版本。安装命令初始化 head，可分步预热。需要独立部署时再拆两个 Worker。桶绑定本身不能保证只读权限隔离。
- **外部唤醒。** 默认关闭。原生写者模式可挂载 `POST /internal/sync`。路由独立于公开 CORS，含错误与 OPTIONS 均不放行跨域。使用平台 Secret、固定格式认证头、平台提供的恒定时间比较和限流，缺能力时禁用。拒绝 URL 密钥与外部指定源或版本。未开启返 404，未授权 401，限流 429。持久化后有后续工作返 202，已完成或无变化返 200，异常返非 2xx。全部 no-store。仅支持 GET 的探针访问 /ping 或 /ready。
- **观测。** 记录 request_id、版本、阶段、耗时、操作次数、失败码和回退次数。检查逾期、重试耗尽、降级、空间增长均告警。禁止记录原始密钥、认证头和用户完整查询。

### 5.2 免费档验证与退出条件

按 [Workers 限制](https://developers.cloudflare.com/workers/platform/limits/)，免费档 HTTP 与 Cron 各 10 ms CPU，单 isolate 共享 128 MB，启动上限 1 秒。当前文档给出的 Worker 大小上限为 64 MiB。下列 gzip 指标是本项目预算。外部 POST 唤醒不能提高 CPU 配额。

**最重分类。** [d.json](https://cdn.jsdelivr.net/gh/hitokoto-osc/sentences-bundle@v1.0.1437/sentences/d.json) 源文件 828,362 B、2,044 行。模拟生成 11 块、675,133 B。分别测单次完整构建和分步构建。A 下载、校验、暂存原始字节并提交 RawRef。B 读回核验、解码、整数组 JSON.parse、验证、排序、序列化、哈希、写片及提交。单一 JSON 数组不能借断点续跑拆开一次 JSON.parse。B 或封存、发布仍超限时不再靠增加触发次数解决。

| P2 观测 | 通过目标 |
| --- | --- |
| 最小 Hono 与真实读路径 | 包含冷启动 GBK、UTF-8、JSONP、随机跨类与并发。正常冷查 R2 B 类操作 ≤ 2，head 与块均命中时为 0 |
| 构建与切换 | 测整库初始化、d、增量、封存、发布、回滚和竞争触发。同键写入按 1 次/秒节流，未处理 429 为 0，记录重写字节 |
| CPU、内存、体积 | 各模式分开统计，CPU p99 < 8 ms，零配额超限。d 单步峰值目标 < 32 MiB，另测并发共享内存。启动 < 1 秒，gzip < 500 KiB |
| 可复查记录 | 固定版本、配置、地区、样本量和冷热判据，记录 CPU、墙钟 p50/p95/p99、错误、操作数与出站量。云端与本地剖析分列，无法取得的指标标未验证 |

**由 P2 决定 P3 和 P5。**

1. 读写均通过，执行原生 Worker + R2 + Cron 方案。P5 在完整产物上重测。
2. 读通过、同步超限，P3 增加 **GitHub Actions 定时或手动运行 sync-cli 直写 R2**。P5 部署只提供读取功能的 Worker，关闭 Cron 和写路由。句库更新无需重新部署代码。固定工具版本，只在可信工作流使用限定桶权限的 Secret，限制并发并允许手动补跑。
3. 外部 CLI 复用相同布局和状态机。单次 [S3 PutObject](https://developers.cloudflare.com/r2/api/s3/api/) 用 If-None-Match 或 If-Match，412 处理同第 4 节。S3 的 FULL_OBJECT SHA-256 支持与绑定不同。无服务端整对象摘要时由 CLI 回读对象校验长度和 SHA-256，包含并发碰撞和复用路径。切换写者前先停旧写者，核验既有对象与检查和可用性，必要时在新前缀重建。P3 须验证 CLI 写、绑定读、条件竞争和回滚。
4. 读路径不通过或证据不足，暂停免费档承诺。先优化并复测，仍超限则只交付验证过的付费方案或其他运行时。内置整库随代码重发仅为另选方案。

每天 10 万次冷查询按每次两读估算，31 天约 620 万次 B 类操作。另留定时唤醒、回退、CI、存储和重试余量。仅在 [R2](https://developers.cloudflare.com/r2/pricing/)、Workers 与 CI 均未超过各自免费配额时才可能零费用。后续 D1 可把 head 与每块分别存一行，均小于[单行 2,000,000 B 限制](https://developers.cloudflare.com/d1/platform/limits/)。按主键定位目标为每查 1–2 行，实际计费读行数另测。

## 6. HTTP 兼容边界

对齐 [查询解析](https://github.com/hitokoto-osc/hitokoto-api/blob/9e2e005699f8f9af206a673e47a1b7879a0be6f6/crates/hitokoto-api/src/http/query.rs) 与 [响应格式](https://github.com/hitokoto-osc/hitokoto-api/blob/9e2e005699f8f9af206a673e47a1b7879a0be6f6/crates/hitokoto-api/src/http/response.rs)。首发聚焦读取接口，以下差异须写入 README 并显式测试。

### 6.1 参数和字节

`/`、`/ping`、`/status` 共用 Query。原始 URL 通过 URLSearchParams 表单解码，保留重复键及顺序。先判非法 charset，再判非法 callback，根路由随后判长度范围、可用快照和命中。/ready 独立处理。以下“单假值”专指单个 `""`、`"0"`、`"false"`、`"null"` 或 `"undefined"`，区分大小写。

| 参数 | 实现与测试 |
| --- | --- |
| c | 缺失或单假值按 queryOrder。多值原样保留，交抽样器过滤无效票 |
| min_length、max_length | 首值去前导空白、BOM 和一个可选加号，支持 0x/0X。取数字前缀，负值或无效为 0，饱和至 1001。仅 min < max ≤ 1000 接受上限，否则回退 30。之后 min > max 才报范围错误 |
| encode | 仅单个 text、js 选择 text/plain、application/javascript。其余 application/json。固定 Rust 字段顺序、空值与转义，保留尖括号与 & 原字面值 |
| select | 缺失或单值 null、undefined 回退 .hitokoto。空字符串保留，多值用逗号连接。js 逐字复用基线模板，正文和选择器均用 JSON 字符串转义 |
| callback | 缺失或单假值忽略。其余仅接受一个 ASCII 点分路径，每段完整匹配 `[A-Za-z_$][A-Za-z0-9_$]*`，单段也允许。重复或非法值统一 400，message 为 Invalid callback，UTF-8 JSON，不套回调。这是有意收紧 |
| charset | 重复必定 500。单假值忽略。其余单值若为 true 或 Rust 十进制 i64 可解析值也返回 500，包括 1、-5、00、-0、%2B0。超界整数按普通未知编码处理。仅 gbk 忽略 ASCII 大小写，其他默认 UTF-8 |

- **响应顺序。** 成功语句的回调参数是字符串，包含 JSON 正文或 js 脚本文本。查询范围错误、无候选、ping、status 则传对象。包装为 `;cb(arg);` 后转义 U+2028、U+2029，类型变为 text/javascript。最后才编码并设置相符的 charset。固定异常响应不套回调。
- **GBK。** 构建期固定 [WHATWG 索引](https://encoding.spec.whatwg.org/index-gb18030.txt) 版本和摘要，首次 GBK 请求才展开 128 KiB 的 Uint16Array(65536)。按 Unicode 标量 for..of 遍历，无法映射的每个标量只给一个问号。覆盖 ASCII、欧元、映射例外和 emoji，与 encoding_rs 字节对比。NOTICE 记录来源、改动、作者和 [WHATWG 许可](https://github.com/whatwg/encoding/blob/main/LICENSE)，按 CC BY 4.0 署名，纳入代码时另保留相应 BSD 条款。发布前核对[语句包许可](https://github.com/hitokoto-osc/sentences-bundle/blob/v1.0.1437/README.md)，首版不复制整库。

### 6.2 状态码和公开字段

| 场景 | 响应 |
| --- | --- |
| /ping | 无需存储。200，status=200、message=ok、data={}、ts 为毫秒 |
| /ready | 忽略 Query，固定 UTF-8 JSON。有可用活动索引且无已知未恢复的存储故障返 200，结构同 ping。无版本、已知损坏或依赖故障返 503。探针不全库扫描 |
| /status | Query 合法时总为 200。保留 name、version、message、website、server_id、feedback、copyright、now、ts、server_status。version 为服务版本。server_status.memory、load 和顶层 requests 不可用时为 null，coverage=1 不虚构历史 |
| /status 句库 | server_status.hitokoto 含 category、total、last_updated 和 bundle_version。category 按 statusOrder，未加载时整个 hitokoto 为 null。server_status.sync 只允许 state、target_version、completed、total、checked_at、degraded，未知值为 null。state 限 idle、syncing、paused、quarantined、error。禁止对象键、私有 URL、原始异常或堆栈 |
| 查询 400 | status=400、message、data=[]、ts。范围错误与无候选逐字采用基线消息，支持合法 callback 与 charset。非法回调按 6.1 的例外处理 |
| charset 500 | 固定 UTF-8 JSON，name=TypeError、status=500、message 为 `ctx.query.charset.toLocaleLowerCase is not a function` |
| /、/ready 无服务能力 | 503，Retry-After 为 60 秒，固定 UTF-8 JSON，status=503、message=Service Unavailable、data=[]、ts。忽略已通过检查的 callback、charset |

### 6.3 方法和响应头

- HEAD 同 GET 状态与响应头，空体。公开 OPTIONS 携带非空 Access-Control-Request-Method 时为预检，204 空体，无 Content-Length，允许来源 *、回显请求头、Vary 含 Origin。仅声明 GET,HEAD，收紧 Rust 的写方法列表。普通 OPTIONS / 按根查询处理，只追加 Vary: Origin，不加预检方法头或跨域许可头。
- 其他公开普通响应允许来源 *，Vary 含 Origin，并公开 X-Request-Id。只透传单个符合 `[A-Za-z0-9._:-]{1,128}` 的 ID，缺失、空串或非法值生成 UUID v4。未知路由按基线 404。已知公开路由不支持的方法返 405 和 Method Not Allowed，Allow 在根为 GET, HEAD, OPTIONS，其他为 HEAD, GET。首版不复制请求体中间件。响应均 no-store。压缩交给平台或反向代理，Node/Bun 不复刻 Rust 的明文压缩阈值。
- 全部应用响应保留 [test_headers 的 12 项原值](https://github.com/hitokoto-osc/hitokoto-api/blob/9e2e005699f8f9af206a673e47a1b7879a0be6f6/tests/test_http.py#L82-L103)。逐项断言 CSP、COOP、Cross-Origin-Resource-Policy: cross-origin、Origin-Agent-Cluster、Referrer-Policy、HSTS、X-Content-Type-Options: nosniff、X-DNS-Prefetch-Control、X-Download-Options、X-Frame-Options、X-Permitted-Cross-Domain-Policies、X-XSS-Protection。禁止额外注入 COEP、X-Powered-By 或 Expect-CT。部署说明须提醒 HSTS 覆盖子域。

## 7. 分阶段执行计划

**交付顺序。** 先确定快照契约和资源可行性。存储与 HTTP 可在契约固定后分别实施，最后以同一组已知输入验收三个运行时。每个阶段按可独立回退的 PR 交付，设计稿本身不代表已经完成实现。

| 阶段 | 交付物 | 通过条件 |
| --- | --- | --- |
| P0 · 评审和基线 | 设计决议、工作区骨架、依赖边界、固定测试数据来源、CI | 确认兼容差异、许可、R2 订阅与支付前提，评审收敛后建仓，三端最小应用可重复启动 |
| P1 · core 和内存实现 | IndexableStore、确定性布局、窗口和抽签、内存故障注入 | 两套有效样本的抽样、两名写者竞态、旧读者跨发布、断点恢复和回滚均通过 |
| P2 · 资源验证 | 最小 Hono、懒加载 GBK、真实 R2、固定全库与计量脚本 | 目标账户验证条件创建、冲突与 Range，按 5.2 记录读写门槛，明确选择原生、外部 CLI 或暂停免费档 |
| P3 · sync 和 store-fs | 可信来源、分阶段构建、持久目录、独立 CLI。按 P2 结论纳入 S3 写入和 Actions | 六套坏包均按预期拒绝。断网、崩溃、持锁进程被终止、降级、同版本变更不会破坏旧快照。Node 与 Bun 交叉读写同一格式 |
| P4 · http 和 server | 共享 Hono 应用、GBK、探活、Node 与 Bun 启动器 | 固定快照字节、边界参数、预检、异常响应和热更新端到端通过。对照清单逐项标明有意差异 |
| P5 · store-r2 和 worker | 正式 R2 存储、按 P2 选择触发方式、部署模板及预算复测 | 全新环境首版、无变化、增量更新、重复触发、缺片、回滚及目录清理预演通过。无密钥进入产物或日志 |
| P6 · 发布 | 三端安装、升级、回退和监控文档，支持矩阵与发布记录 | 三端共同验收，无未解释的协议差异。明确免费与付费边界，之后再独立验证 Tier 2 模板 |

### 验收清单

- [ ] 以 [Rust 测试目录](https://github.com/hitokoto-osc/hitokoto-api/tree/9e2e005699f8f9af206a673e47a1b7879a0be6f6/tests) 为参照，按字节固定 112 个样本 JSON。协议 1.0.0 的 46 句包仅通过测试装载器用于兼容回归，协议 1.0.1 的 43 句包含空 l。6 套坏包按各自错误原因验收，旧协议样例须进入对应解析层，不能仅因生产版本过滤就算通过。12 组响应快照按字节或结构比对，固定时钟和随机源，保留差异清单。
- [ ] 对每种存储复用同一套契约测试。覆盖仅写完 .bin、对象损坏、双写者竞争、429、隔离及解除、回滚后旧写者晚到、恢复时坏版仍是最新、错误版本、无活动记录、缓存过期和一次回退失败。
- [ ] 模拟读者取得 A 版后切换至 B 版，验证它读到 A 的正文。强制 B 版缺片后验证重新从 A 版抽样，无新旧混读。
- [ ] 真实 Node、Bun、workerd 及托管 Worker 验收 GET、HEAD、OPTIONS、GBK、JSONP、CORS、长查询和 503 恢复。记录版本、地区、冷暖请求延迟、CPU、峰值内存、单次存储操作数与出站量。
- [ ] 免费档以实测零超限为发布前提，按第 5 节的目标逐项给出结果。若无法达标，不宣称免费档支持，保留已验证的其他部署路径。
- [ ] 用两套顺序不同的清单验证抽签和状态，单类断言两次 draw。模拟旧版无候选的回退 503、过期视图乱序返回、回滚后清缓存、暂停与维护清单。
- [ ] 本地在写入临时文件、原子改名、持有事务和提交后分别终止写者，验证下次启动自动恢复。注入 Windows 共享冲突，检查 POSIX 父目录同步，交叉验证 Node 写 Bun 读及反向路径。

**已有证据。** Hono 5.0.4 的同一路由在 Node.js 26.12.1、Bun 1.4.4 和本地 workerd 1.20261217.1 保留了重复参数 a、a、k 与预置响应字节，HEAD 和手写预检为空体。该验证没有运行完整抽样、GBK 编码器、持久存储或真实云端任务。

**复验重点。** 第 2 节定义片段与索引，第 4 节约束并发和回滚，第 5 节决定免费档部署分支，第 6 节列出兼容差异。设计评审通过后再建仓，真实部署和性能结论以 P2、P5 记录为准。
