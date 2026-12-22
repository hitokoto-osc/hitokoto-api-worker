# 句库同步部署指南

三种入口调用 [packages/sync](../packages/sync/index.ts)。每次推进先校验上游清单，再复用或写入不可变分片，最后通过条件写切换 head。更新句库不需要重新发布 Worker。每个目录或桶前缀只配置一个常规写者。

| 场景 | 写者 | 读取端 | 运行方式 |
| --- | --- | --- | --- |
| GitHub Actions | 托管 runner 上的 Node CLI | R2 上的 API Worker | 手动启动或每小时同步 |
| 自建环境 | 自有主机的 Node 或 Bun CLI | 持久目录上的 Node/Bun，或 R2 上的 API Worker | cron、systemd timer 等 |
| Worker 内同步 | 付费 Worker 的 scheduled 入口 | 同一个 Worker | Cron 每 5 分钟推进一个阶段 |

外部写者可以移走同步 CPU 成本。API 冷读仍受平台配额约束，不能据此承诺免费档。托管 D1 已通过[分块读写和小句库查询验证](verification.md)。外部同步 CLI 的远端目标仅支持 R2。

## 准备 R2 和读取端

1. 在测试或生产账户开通 R2，使用私有桶。复制 [wrangler.example.jsonc](../wrangler.example.jsonc) 为 wrangler.jsonc，设置服务名、桶名和 PREFIX。默认不运行定时写入。每个部署使用独立前缀，例如 `hitokoto/v1/`。前缀由字母、数字、下划线和连字符组成的路径段及末尾斜杠构成。
2. 按 [R2 凭据说明](https://developers.cloudflare.com/r2/api/tokens/) 创建仅限目标桶的 Object Read & Write 凭据。只在执行 CLI 的环境提供下表变量。不要把 S3 密钥写入 Worker 配置、仓库或命令参数。
3. 在**全新空前缀**执行一次 init，再执行 sync 或启用一个原生写者。已有 head 不要再次 init。若旧存储丢失 head，应先从备份恢复，避免重置历史最高版本。未发布时 /ready 和 / 返回 503。
4. 部署前完成依赖安装与本地验证。使用已登录的 Wrangler 运行 `pnpm exec wrangler deploy --config wrangler.jsonc`。切换存储后检查 /ready、/status 和 /?c=k。即使没有定时器，绑定本身仍具备写能力。

| CLI 变量 | 说明 |
| --- | --- |
| R2_ACCOUNT_ID | Cloudflare 账户 ID，32 位小写十六进制 |
| R2_BUCKET | 与 BUCKET 对应的桶名 |
| R2_PREFIX | 与 Worker PREFIX **逐字符相同**，包含尾部斜杠 |
| R2_ACCESS_KEY_ID、R2_SECRET_ACCESS_KEY | S3 密钥对，仅放在受信任的密钥管理器中 |
| R2_SESSION_TOKEN | 自建环境临时 S3 会话使用，长期密钥对留空 |

当前使用标准 R2 端点和 auto 区域，未覆盖司法辖区专用域名。

## 方式一 · GitHub Actions

将 [同步工作流](../.github/workflows/sync.yml) 连同本项目代码和 lockfile 一起放在自己的仓库默认分支。工作流只安装生产依赖并调用 `node apps/server/sync-cli.ts "$COMMAND" --r2`。没有第二份下载器或发布逻辑。

- 在 Actions Variables 设置 `R2_PREFIX`，将 `R2_ACCESS_KEY_ID` 和 `R2_SECRET_ACCESS_KEY` 放入 Actions Secrets。公开仓库建议将 `R2_ACCOUNT_ID` 和 `R2_BUCKET` 也设为 Secrets，避免在步骤日志中显示账户 ID 和桶名。工作流优先读取这两项 Secrets，缺失时分别回退到同名 Variables。工作流只向同步步骤传递 S3 凭据。
- 在默认分支手动运行 **Sync sentences**。空前缀先选 init，完成后选 sync。若已初始化，选 status 检查后直接 sync。验证 /status 中的版本和条数。
- 确认成功后将变量 R2_SYNC_ENABLED 设置为字符串 `true`。此时每小时第 17 分钟 UTC 触发。未开启时计划任务跳过。关闭该变量并等待正在执行的任务结束后才能更换写者。手动执行功能仍保留。
- 默认分支和工作流修改权限等同于访问写者的能力。保护默认分支，限制 Actions 权限，定期轮换密钥。任务按同一并发组串行执行，超时 20 分钟，失败后可重跑。定时任务可能延迟。

### 失败告警

建议为 `Sync sentences` 的失败运行开启通知。手动 `status` 只读取状态，成功退出不代表能同步。执行 `sync` 时，以下状态均使 CLI 非零退出，Actions 会将该次任务标为失败。已有快照仍可提供读取服务。

| 日志 | 含义与处理 |
| --- | --- |
| `paused` | 回滚或隔离容量耗尽使写者暂停。先检查原因并处理异常，再从受信任的管理机执行 `resume`。 |
| `quarantined` | 当前候选的清单摘要已隔离。首次发现损坏时日志可能直接显示校验失败原因。先核实上游版本，优先发布更高的修正版。确需重试同一摘要时再执行 `clear`。 |
| `deferred` | 已记录一次文件大小或摘要不符。至少等 60 秒再尝试，或等下次定时执行。反复出现时检查 CDN 与源站的一致性。 |

## 方式二 · 自建定时同步

安装 Node.js 26 和 pnpm 10.17.1，执行 `pnpm install --frozen-lockfile`。下列命令中的 node 也可换成 bun。测试包只用于本地验证，正常追新省略最后的输入目录。

```sh
node apps/server/sync-cli.ts init .data/local
node apps/server/sync-cli.ts sync .data/local tests/fixtures/bundle/v1.0.1
node apps/server/index.ts serve .data/local
```

自建机器的定时器固定工作目录，定期运行 `node apps/server/sync-cli.ts sync .data/local`。本地目录要求 SQLite 文件锁和持久卷。要写入远端 R2，请注入上表变量并改用以下命令。

```sh
node apps/server/sync-cli.ts init --r2
node apps/server/sync-cli.ts sync --r2
node apps/server/sync-cli.ts status --r2
```

只把 sync 放入定时任务。初始化、手工管理命令和服务进程无需一直运行在一起。保留原 `apps/server/index.ts` 本地管理命令，内部转发至相同代码。

## 方式三 · 付费 Worker 内同步

**升级注意**：本版把原生定时写入改为显式启用。已有部署如需保留原生同步，必须同时配置 `SYNC_MODE = "worker"` 与 Cron。停用外部任务后，在 wrangler.jsonc 的 vars 中设置 SYNC_MODE 为 worker，添加顶层字段 `"triggers": { "crons": ["*/5 * * * *"] }`。确认该账户与 CPU 配置有充足余量。先用 CLI 初始化 head，可以先执行一次完整 sync 预热，再移除安装端凭据。Worker 只使用私有桶绑定。

每次触发推进一个持久步骤。下载校验与分类构建拆开，空闲时检查清单，心跳最多每小时落盘一次。失败可在下次触发重试。首次构建 12 类需要多个周期。若改回外部模式，移除 triggers，设置 SYNC_MODE 为 external 并确认旧写者停止。

## 维护命令的边界

工作流只开放 `init`、`sync`、`status`。回滚、解除暂停和清除隔离必须由有存储权限的操作员在受信任的机器运行。先停用自动写者，确认当前目标目录或 R2 前缀，等在途任务结束后再执行。公开 HTTP 接口没有这些操作。

```sh
node apps/server/sync-cli.ts status .data/local
node apps/server/sync-cli.ts rollback .data/local
node apps/server/sync-cli.ts clear .data/local "$MANIFEST_SHA256"
node apps/server/sync-cli.ts resume .data/local
```

以上命令按需单独使用。目录参数只操作该本地目录。要管理远端 R2，把目录换成 `--r2` 并注入目标桶凭据。两种写法都不能管理 D1。`clear` 接受被隔离的原始 version.json 完整 SHA-256 十六进制摘要，只清除该项，不会解除暂停。`resume` 不会清除隔离，也不会降低版本下限。确认状态后再恢复自动写者。

## 一致性与恢复

- 使用 [R2 S3 条件 PutObject](https://developers.cloudflare.com/r2/api/s3/api/) 创建对象时传 If-None-Match 星号，修改 head 时传上次 GET 的原始带引号 ETag 作为 If-Match。412 触发重新读取。对 429、5xx 和传输中断做有限退避，同一 CLI 的控制写间隔至少 1.1 秒。数字形式的 Retry-After 按秒处理，含抖动的单次等待上限为 60 秒。其余形式使用本地指数退避。
- 类别清单或句子文件首次校验失败时，将清单摘要、文件路径、实际内容摘要和下次重试时间一起写入 head。重启进程也会遵守等待时间。在同一清单下，至少间隔 60 秒再次取得同一文件的相同错误内容才会隔离。内容变化会重新计时，校验成功并推进进度后会清除该记录。新清单独立处理。原生 Cron 遇到等待状态会结束本轮，下次触发再检查。
- S3 的整对象 SHA-256 能力与原生绑定有差异。CLI 会回读不可变对象验证长度与摘要。Worker 接手时若绑定没有 SHA-256 元数据，也会回读对应对象。这增加同步读量，不改变正常 API 的范围读取。ETag 只用于并发控制。
- `rollback`、`resume`、`clear` 的参数位置与 sync 一致，clear 还需指定完整清单摘要。例 `node apps/server/sync-cli.ts rollback --r2`。回滚验证上一版并暂停同步，恢复后只允许发布高于历史最高版本的候选。不得删除仍被读者、候选或回滚引用的对象。
