# SJC 冷读分段复测与同步验证

**2026-12-22 · 本轮冷读的 p99 为 5–7 ms，原生同步仍超 10 ms。** 推荐用 GitHub Actions 或自建定时任务运行同一个 Node CLI。希望在 Worker 内完成同步的部署应使用已验证预算的付费档。暂不承诺免费档。

测试在独立的 standard Worker 和私有 R2 桶进行。客户端记录的 820 次测试请求均为 SJC、HTTP 200。下表采用 [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) 的整毫秒计数，分位数取第 ceil(p × n) 个样本。GBK 最大值为 10 ms，向下取整后的值不足以证明未超过 10 ms。没有使用强制 Free 配额，没有测真实 Cron 调度、其他地区、托管 D1 或隔离实例峰值内存。

[逐请求 CSV](profile.csv) 含 818 条脱敏记录。808 条查询及分段样本、9 条分步同步和 1 条条件写。另 2 个请求为 CLI 互通检查与初始化，不进入统计。上传和路由就绪检查也已排除。

## 读取成本

每组 101 次，先请求一次，再以三个并发客户端发 100 次。冷读每次创建新的数据缓存，允许 Worker 复用运行实例和 GBK 表。每个阶段独立请求，表中各行的 p99 不能直接相减。所有阶段都包含测试入口认证开销。

| 阶段 | CPU p50 / p95 / p99 / 最大 (ms) | 平台墙钟 p50 / p95 / p99 (ms) |
| --- | --- | --- |
| Hono /ping，无存储读 | 0 / 1 / 9 / 9 | 1 / 3 / 9 |
| 仅获取 head 字节 | 0 / 1 / 2 / 4 | 66 / 83 / 98 |
| 获取、校验 head 并抽样 | 1 / 3 / 5 / 8 | 77 / 113 / 129 |
| 再取块、校验并切出正文 | 2 / 4 / 5 / 6 | 146 / 203 / 233 |
| 完整冷 GBK | 2 / 5 / 7 / 10 | 147 / 185 / 218 |
| 完整冷 JSON | 2 / 4 / 5 / 6 | 133 / 163 / 175 |
| 完整冷 JSONP 文本 | 2 / 3 / 5 / 6 | 141 / 168 / 192 |
| 固定 k 类热 JSON | 0 / 1 / 2 / 3 | 0 / 2 / 146 |

303 次完整冷读各取两次 R2。热读 97 次零读，4 次读取两次。与[上轮](p2.md)相比，GBK、JSON、JSONP 冷读 CPU p99 分别从 11、7、8 降到 7、5、5 ms，最大值从 17、14、11 降到 10、6、6 ms。本次没有记录到大于 10 的冷读样本。连无存储的 /ping 也有 9 ms 尾部，不能把跨时段的变化全部归因于代码。

本版保留 head 校验和及完整快照 ID 校验，省去内嵌快照的第三次摘要计算。独立索引、封存和回滚仍验证 SNAP 自身校验和。每类复用 DataView，按长度窗口只读取两个端点，选中后才展开对应块目录。各类票数、重复 c 和类内抽样规则保持不变。

## 写入和互通

- Node CLI 通过 S3 条件写初始化并同步 1.0.1437 的 11,375 句，达到第 16 代。原生绑定读回 d 类 2,044 句的索引与元数据，随后执行一次 CAS。CLI 读回第 17 代。桶与 Worker 已删除，复查测试前缀下两类资源均为零。
- 构建时复用 64 KiB 编码缓冲区。与旧实现比对 12 份 .bin 和 12 份 .idx，全部逐字节相同。
- 原生写入另用 build/ 前缀，复跑发现清单及 a 至 d 类的暂存、构建共 9 步。a、b、c、d 的构建 CPU 分别为 24、7、34、22 ms。d 暂存 5 ms，构建从上轮 28 ms 降至 22 ms。c 从 17 升至 34 ms。每步仅一次，不能推断稳定收益或总体加速比例。本轮没有复跑完整封存和回滚。
- 上传测试产物 220,059 B，gzip 68,534 B，平台启动时间 1 ms。SHA-256 为 `fcec0114fee84f0350bdda1c6e5f2d6257fe1a6e0c056e2ea4850dec96e7a296`。业务入口 gzip 67,768 B。

## 复现

依赖 Node 26、Bun、pnpm 10.17.1、Python 3 与 requests。在干净检出目录执行下列命令。云端脚本仅限已授权、开通 R2 与 workers.dev 的单账户测试环境，会创建临时资源并消耗配额。凭据管理器只为该进程提供 CLOUDFLARE_API_TOKEN，要求账户级令牌具备 Workers 与 R2 编辑、账户与日志读取权限。脚本按 [R2 认证说明](https://developers.cloudflare.com/r2/api/tokens/) 在内存中准备 S3 凭据。生产部署应使用限桶凭据，详见[部署指南](sync.md)。

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm boundaries
pnpm e2e
pnpm bench:build
python tools/bundles.py
node tools/local.ts
python tools/hosted.py --profile
python tools/report.py .data/hosted-RUN.json docs/profile.csv
```

最后一行替换为本次实际文件名。检查每组样本数、地区、HTTP 状态、计时日志完整性和清理结果。中途强制终止进程时，按输出的精确临时资源名核对并清理，避免误删其他资源。SJC 由测试客户端路由决定，复测时可能落在其他地区。
