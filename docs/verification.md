# 托管存储、定时同步与内存验证

2026-12-22 在独立测试账户完成。托管 D1 已通过分块读写和小样本查询，外部 Node CLI 已向真实 R2 发布完整句库。原生 Cron 的验证范围为首次推进，不涵盖连续全量构建、跨区延迟或免费档稳定性。部署选型见[同步指南](sync.md)。

## 托管 D1

临时 Worker 使用 `standard` 用量模式、兼容日期 `2026-09-01`，绑定独立 D1。受认证的测试入口依次调用 [D1 适配器](../packages/store-d1/index.ts)、同步步骤和生产 HTTP 处理器。路由刚启用时有 404，重试后完成。以下数据只反映功能验证。

| 场景 | 实测结果 |
| --- | --- |
| 将 131,089 字节的确定性序列按原始文件路径写入 | 三块长度分别为 65,536、65,536、17 字节 |
| 查询首块 `first('data')` 并读回整份数据 | 托管绑定返回数字数组，重组长度和 SHA-256 与写入前一致。ArrayBuffer 路径由[本地测试](../tests/adapters.test.ts)覆盖 |
| 同步仓库中的 v1.0.1 夹具 | 15 次推进后进入 idle，`/ready` 返回 200，`/status` 报告 43 条，`/?c=k` 返回 id 4850 |

## 托管 Cron

在空的独立前缀上初始化 head。测试 Worker 以 `SYNC_MODE=worker` 调用生产 [scheduled](../apps/worker/index.ts)，使用真实 HTTPS 清单。为观察首次调用，临时配置[每分钟触发](https://developers.cloudflare.com/workers/configuration/cron-triggers/)。下表取自 Workers Logs 中的 scheduled 事件，时间为 UTC。手动调用处理器的冒烟测试使用另一前缀，不计入定时结果。

| 时间 | outcome | CPU | 实际耗时 | 持久化结果 |
| --- | --- | ---: | ---: | --- |
| 15:46:05 | exception | 3 ms | 116 ms | generation 保持 1，上游请求被运行时拒绝 |
| 15:58:30 | ok | 8 ms | 1,149 ms | generation 从 1 变为 2，候选版本 1.0.1437，已完成分类数为 0，未隔离或暂停 |

两次触发分别使用修复前后的独立临时部署。成功样本只覆盖清单和分类列表校验、首次写入候选进度，未执行后续分片构建。

首次触发暴露了兼容性问题。根据[Cloudflare 兼容性说明](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#reject-redirects-in-fetch)，在早于 2026-12-22 的兼容日期下，要使用 `redirect: 'error'` 需要显式启用 `fetch_redirect_error`。本次未启用，Worker 在发送请求前拒绝 `redirect: 'error'`。改为 `manual` 后，显式拒绝非成功响应，不跟随 Location。[端到端测试](../tools/e2e.mjs) 在本地 workerd 调用同一个定时入口，只替换出站响应。另有 301、302、303、307、308 拒绝测试。

## 本地 workerd 内存采样

托管调用日志提供 CPU、实际耗时和执行结果，没有给出每次调用的内存峰值。下表来自本地 V8 Inspector。每种存储分别启动四次新进程，取各阶段观测到的最大值，单位 MiB。

| 目标存储 | d 类构建 | 完整同步 | 并发读取 |
| --- | ---: | ---: | ---: |
| R2 | 7.96 | 11.60 | 12.35 |
| D1 | 29.09 | 38.36 | 47.90 |

输入为 1.0.1437 版 12 类共 11,375 条句子。Node 26.12.1 和 Miniflare 5.20261217.1 在环回地址运行。先预置原始文件，再采样 27 次分步同步和 16 轮每轮 12 个分类并发读取。d 类构建单独统计，不含下载。每次采样相加同一时刻的 `usedSize`、`backingStorageSize`、`embedderHeapUsedSize`。四次运行中 d 类构建各采到 106 至 135 个样本。

```sh
node tools/heap.mjs .data/full
node tools/heap.mjs .data/full --d1
```

目录中须有对应的 version.json、categories.json 和 sentences 文件。采样会受垃圾收集和调试器影响，可能漏掉短时峰值，也不包含全部原生开销或独立存储进程。两种存储的 d 类单步样本都低于 32 MiB 设计目标，D1 在完整同步和并发读取时均超过 32 MiB。不能据此认定托管实例达到目标或推算[平台隔离实例内存限额](https://developers.cloudflare.com/workers/platform/limits/)的剩余额度。

## Actions 工作流演练

在独立目录按 [sync.yml](../.github/workflows/sync.yml) 安装生产依赖，使用 Node 26 的环境代理和临时私有 R2。执行以下命令，未指定输入目录，以便实际访问上游。

```sh
pnpm install --prod --ignore-scripts --frozen-lockfile
node apps/server/sync-cli.ts init --r2
node apps/server/sync-cli.ts sync --r2
node apps/server/sync-cli.ts status --r2
```

初始化后 generation 为 1，同步和状态读取均报告 generation 16、版本 1.0.1437、11,375 条。工作流通过 actionlint。本轮没有配置仓库密钥，也没有在 GitHub 托管 runner 上触发 sync.yml。线上运行还需按[配置步骤](sync.md)提供三个变量和两项限桶密钥，在默认分支手动执行上述三个操作。定时开关可保持关闭。

结束后移除临时 Cron、Worker、D1 数据库及 R2 对象和桶，按资源清单复查本轮临时资源均为零。
