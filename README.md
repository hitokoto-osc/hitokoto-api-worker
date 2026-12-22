# Hitokoto API Worker

A private preview of the Hitokoto read API for Node.js, Bun and Cloudflare Workers. Hono serves a pinned snapshot while the synchronizer prepares a new one. The storage adapters share an immutable block format and publish by changing one control record.

[Design and validation plan](docs/design.md) · [Synchronization guide](docs/sync.md) · [Initial CPU measurements](docs/p2.md) · [Cold read profiling](docs/profile.md)

## Local setup

Use Node.js 26, Bun 1.4.4 and pnpm 10.17.1. Each data directory must be private, writable and on a local volume. The two runtimes share a SQLite control row and immutable files.

```sh
pnpm install --frozen-lockfile
node apps/server/sync-cli.ts init .data/local
node apps/server/sync-cli.ts sync .data/local tests/fixtures/bundle/v1.0.1
node apps/server/index.ts serve .data/local
```

Open [a sample sentence](http://127.0.0.1:3000/?c=k) or [readiness](http://127.0.0.1:3000/ready). The sample has 43 rows. To run on Bun, replace `node` with `bun`. Set HOST and PORT to change the listener. Schedule `node apps/server/sync-cli.ts sync .data/local` without the fixture path for upstream updates. Production input requires protocol 1.0.1, checksums and canonical paths. Only use trusted local input directories.

- Run `init` once. An empty directory returns 503 for reads. Never recreate a lost head in a previously populated directory.
- `rollback DIR` verifies and restores the previous snapshot, clears the fallback and pauses sync. `resume DIR` permits only a newer version than the highest ever published. `clear DIR MANIFEST_SHA256` clears one quarantine entry.
- Readers may retain the last validated view for 30 seconds or, during storage failure, up to five minutes. Drain readers before maintenance. There is no online garbage collection.

## HTTP

GET and HEAD support `/`, `/ping`, `/ready` and `/status`. Repeated `c` values weight category selection. Length windows use the stored length. Text, JS, callback and GBK examples are in [the HTTP tests](tests/http.test.ts).

The synchronizer and HTTP reader use the same [Valibot schema](packages/core/schema.ts) for sentences. Before rendering any format, the reader checks the decoded row and its category. If the row is malformed, the reader tries the previous snapshot once with the same filters. If that fails, it returns UTF-8 JSON with HTTP 503 and `Retry-After: 60`, even for callback or GBK requests. A valid snapshot with no matching sentence still returns HTTP 400.

This version restricts callbacks to a single ASCII identifier or dotted path of at most 128 characters, allows only read methods in preflight and leaves transport compression to the host. It does not implement write requests, Rust history statistics or a public synchronization endpoint. System statistics that are unavailable are null. Health and progress responses omit object keys and source URLs.

## Cloudflare

`pnpm build` creates the Worker module in `dist/worker.js`. It expects a private BUCKET (R2), or DB (D1), and a unique PREFIX per deployment and storage namespace. Select only one store. D1 needs the [schema](packages/store-d1/index.ts). **Upgrade note** — Native scheduling now requires both a Cron trigger and `SYNC_MODE=worker`. With an external writer leave the mode set to `external` and remove triggers. The benchmark harness is separate, accepts test uploads and must never be exposed as a production service.

Choose one writer per prefix. [GitHub Actions](.github/workflows/sync.yml) and self-hosted timers run the same Node or Bun CLI. For remote writes use `node apps/server/sync-cli.ts sync --r2` with bucket-scoped credentials. Actions scheduling is opt-in via `R2_SYNC_ENABLED=true`. Paid Workers can advance the same state machine one step per Cron invocation. See [setup, permissions and recovery](docs/sync.md) and the [Wrangler example](wrangler.example.jsonc).

External synchronization does not guarantee that cold reads meet the Workers Free CPU budget. Hosted D1 and native Cron remain unqualified.

## Verification

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm boundaries
pnpm e2e
```

The end-to-end test starts real loopback listeners, including workerd through Miniflare. The test-only loader adds digests to legacy samples in memory. Fixture bytes under tests/fixtures come from the pinned upstream revision in [NOTICE](NOTICE). To regenerate the GBK table, provide the pinned [WHATWG index](https://encoding.spec.whatwg.org/index-gb18030.txt) to `node tools/gbk.mjs PATH`. The generator checks its digest.

Code is licensed under Apache-2.0, following [hitokoto-api](https://github.com/hitokoto-osc/hitokoto-api). Sentence data is separate and is not relicensed here. See [NOTICE](NOTICE).
