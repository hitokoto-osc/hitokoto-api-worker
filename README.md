# Hitokoto API Worker

Serve a random quote on **Node.js**, **Bun** or **Cloudflare Workers**.
A Hono server reads a verified snapshot while a separate sync job prepares
the next one. After the first sync, local reads work offline.

[Quick start](#quick-start) · [Cloudflare deployment](#deploy-on-cloudflare) · [API](#http-api) · [Configuration](#configuration) · [Rust v3 differences](#differences-from-rust-v3)

## Quick start

Use Node.js 26 and pnpm 10.17.1. Run these commands from the repository root.
The included sample has 43 quotes and needs no upstream connection.

```sh
pnpm install --frozen-lockfile
node apps/server/sync-cli.ts init .data/local
node apps/server/sync-cli.ts sync .data/local tests/fixtures/bundle/v1.0.1
node apps/server/index.ts serve .data/local
```

For **Bun**, run the same install command and use `bun` in place of `node`
for all three commands. Run `init` only once per new directory.
The two runtimes can share the same data on a local volume.

In another terminal, check readiness and request a quote.

```sh
curl -fsS 'http://127.0.0.1:3000/ready'
curl -fsS 'http://127.0.0.1:3000/?c=k&encode=text'
```

To fetch the full upstream collection, omit the sample directory. Schedule
this command for subsequent updates. Readers normally see changes within
30 seconds. During storage outages the server may use a previously verified
snapshot for up to five minutes.

```sh
node apps/server/sync-cli.ts sync .data/local
```

### Runtime and storage

| Runtime | Storage | When to use it |
| --- | --- | --- |
| Node.js or Bun | Local files and SQLite | Use a private, writable directory on a persistent local disk. SQLite locks protect publication. |
| Cloudflare Workers | **R2 (recommended)** | Keep snapshots in a private bucket. Use GitHub Actions, your own scheduler or a Worker Cron Trigger. |
| Cloudflare Workers | **D1 (experimental)** | For small deployments. Requires the [objects table](packages/store-d1/index.ts) and separate initialization. The CLI cannot initialize or sync D1. |

The [package](package.json) declares Node.js `^22.19.0 || ^24.0.0 || >=26.0.0`.
CI uses Node.js 26 and Bun 1.4.4. The local sample also works on Node.js 22.13.0
with [`--experimental-strip-types`](https://nodejs.org/download/release/v22.13.0/docs/api/typescript.html)
after `node` in each command, outside the declared range.

We recommend **Workers Paid** with standard pricing. Even with an external
sync job, cold reads can reach the [Workers Free 10 ms CPU limit](https://developers.cloudflare.com/workers/platform/limits/).
We cannot guarantee operation on Free. In local workerd tests, concurrent
reads peaked at 12.35 MiB for R2 and 47.90 MiB for D1 in sampled heap and
buffer usage. Hosted logs did not report peak memory.
See [CPU measurements](docs/profile.md) and [D1, Cron and memory tests](docs/verification.md).

## Deploy on Cloudflare

1. Create a private R2 bucket and an [Object Read & Write key pair](https://developers.cloudflare.com/r2/api/tokens/)
   scoped to that bucket. Keep the keys with the sync job.
2. Copy [wrangler.example.jsonc](wrangler.example.jsonc) to `wrangler.jsonc`.
   Set the Worker name and the bucket name for the `BUCKET` binding.
   Choose a fresh `PREFIX` such as `hitokoto/v1/`. Use exactly the same
   value for the writer's `R2_PREFIX`, including the trailing slash.
3. Choose **one writer per prefix** below. Initialize the empty prefix
   and publish the first snapshot. Never reinitialize a store that lost
   its control record.
4. With dependencies installed and Wrangler authenticated, preview the
   deployment. Remove `--dry-run` to publish. Check `/ready` and verify
   the version and count at `/status`.

```sh
pnpm exec wrangler deploy --config wrangler.jsonc --dry-run
```

### GitHub Actions (recommended)

Keep `SYNC_MODE=external` and leave Worker Cron Triggers disabled.
Enable the [Sync sentences workflow](.github/workflows/sync.yml) on your
repository's default branch.

- Set four Actions **secrets** for `R2_ACCOUNT_ID`, `R2_BUCKET`,
  `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` so GitHub can mask them
  in logs. Set `R2_PREFIX` as an Actions **variable**. Protect the default
  branch and restrict who can edit workflows.
- From **Actions → Sync sentences → Run workflow**, choose the default
  branch. Run `init` once for a new prefix, then `sync`, then `status`.
  Wait for each run to succeed before starting the next.
- Set the variable `R2_SYNC_ENABLED` to `true` to schedule updates at
  minute 17 of every hour (UTC). Manual runs work with the schedule off.

### Self-hosted Node.js or Bun

Set the five R2 values above in the CLI environment. Keep the Worker in
external mode. Run these commands for a new prefix, then schedule only
`sync` with cron or a system timer.

```sh
node apps/server/sync-cli.ts init --r2
node apps/server/sync-cli.ts sync --r2
node apps/server/sync-cli.ts status --r2
```

### Worker Cron Trigger

On a paid Worker, use the CLI above to seed R2 once. Stop external writers.
Set `SYNC_MODE` to `worker` in Wrangler's `vars` and add a top-level
`"triggers": { "crons": ["*/5 * * * *"] }`. Deploy the updated configuration.
Each invocation advances one step using the R2 binding. A full update can
take multiple invocations.

See the [sync and recovery guide](docs/sync.md) for switching writers,
retry behavior, rollback and quarantine management. Sync and maintenance
commands have no public HTTP endpoints.

## HTTP API

All four endpoints accept `GET` and `HEAD`.

| Path | Response |
| --- | --- |
| `/` | A random quote, as JSON by default. |
| `/ping` | Liveness. Works before the first sync. |
| `/ready` | HTTP 200 when the active snapshot is available and healthy, otherwise 503. |
| `/status` | Bundle version and count in `server_status.hitokoto`, progress in `server_status.sync`. |

| Query parameter for `/` | Behavior |
| --- | --- |
| `c` | Category key. Repeat to include multiple categories. With `c=a&c=a&c=k`, category `a` gets twice the weight of `k` if both have matches. |
| `min_length`, `max_length` | Inclusive stored length, default 0–30. A maximum above 1000 or no greater than the minimum falls back to 30. |
| `encode` | `json`, `text` or `js`. |
| `select` | CSS selector for `encode=js`, default `.hitokoto`. Use `select=%23quote` for `#quote`. |
| `callback` | JSONP callback, for example `page.show`. The quote endpoint passes the rendered body as a string. |
| `charset` | UTF-8 by default. Set `gbk` for GBK. |

A valid query with no matches returns **400**. If a selected row is unreadable
or malformed, the reader retries once against the previous snapshot with the
same filters. If no snapshot can serve the request, the response is **503**
with UTF-8 JSON and `Retry-After: 60`, even for JSONP or GBK requests.

## Configuration

| Name | Where | Purpose or default |
| --- | --- | --- |
| `HOST`, `PORT` | Local server | Listen on `127.0.0.1` and port `3000` by default. |
| `BUCKET`, `DB` | Worker bindings | Bind one private R2 bucket or one experimental D1 database. |
| `PREFIX` | Worker variable | Required storage namespace, unique per deployment. |
| `SYNC_MODE` | Worker variable | `external` in the template. Only `worker` enables the scheduled handler. |
| `R2_ACCOUNT_ID`, `R2_BUCKET` | CLI or Actions | Cloudflare account ID and bucket name. Actions prefers secrets, with a fallback to same-name variables. |
| `R2_PREFIX` | CLI or Actions variable | Match `PREFIX`. Use slash-separated segments of letters, digits, underscores or hyphens and end with `/`. |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | CLI or Actions secrets | Bucket-scoped S3 credentials. |
| `R2_SESSION_TOKEN` | Self-hosted CLI | Required only for temporary S3 session credentials. |
| `R2_SYNC_ENABLED` | Actions variable | Scheduled sync stays off until set to `true`. |

## Differences from Rust v3

When moving from [Hitokoto API v3](https://github.com/hitokoto-osc/hitokoto-api),
check these client-visible changes.

- **Methods.** `/` accepts `GET`, `HEAD` and `OPTIONS`. Other methods such
  as `POST` return 405. CORS preflight advertises only `GET` and `HEAD`.
- **JSONP.** Use one ASCII identifier or dotted path of at most 128 characters.
  Repeated or invalid callbacks return HTTP 400 with UTF-8 JSON.
- **Health.** Use `/ready` for readiness. With no snapshot, `/` and `/ready`
  return 503 while `/status` returns 200 with `server_status.hitokoto` set to `null`.
- **Statistics.** `/status` adds the bundle version and sync progress. Its
  `now` field uses ISO 8601. `requests`, `server_status.memory` and
  `server_status.load` are `null`. `coverage=1` does not return traffic history.
- **Headers.** The server echoes `X-Request-Id` only for 1–128 ASCII letters,
  digits or `._:-` characters. Otherwise it generates a UUID. The hosting
  platform or reverse proxy handles compression.

## Development

With Node.js and Bun installed, run the same checks as CI.

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm boundaries
pnpm e2e
```

The [design](docs/design.md) describes the snapshot format and publication
rules. The [HTTP tests](tests/http.test.ts) include response examples.
To regenerate the GBK table, run `node tools/gbk.mjs PATH` with the
[WHATWG index](https://encoding.spec.whatwg.org/index-gb18030.txt) listed in
[NOTICE](NOTICE). The generator checks its digest. Keep the upload-capable
benchmark harness out of production.

## License

The code is licensed under [Apache-2.0](LICENSE). Quotes belong to their
respective authors. See [NOTICE](NOTICE) for data and encoding credits.
