# Hitokoto API Worker

A private preview of the Hitokoto read API for Node.js, Bun and Cloudflare Workers. Hono serves a pinned snapshot while the synchronizer prepares a new one. The storage adapters share an immutable block format and publish by changing one control record.

[Design and validation plan](docs/design.md) · [Hosted CPU measurements](docs/p2.md)

## Local setup

Use Node.js 26, Bun 1.4.4 and pnpm 10.17.1. Each data directory must be private, writable and on a local volume. The two runtimes share a SQLite control row and immutable files.

```sh
pnpm install --frozen-lockfile
node apps/server/index.ts init .data/local
node apps/server/index.ts sync .data/local tests/fixtures/bundle/v1.0.1
node apps/server/index.ts serve .data/local
```

Open [a sample sentence](http://127.0.0.1:3000/?c=k) or [readiness](http://127.0.0.1:3000/ready). The sample has 43 rows. To run on Bun, replace `node` with `bun`. Set HOST and PORT to change the listener. Schedule `node apps/server/index.ts sync .data/local` without the fixture path for upstream updates. Production input requires protocol 1.0.1, checksums and canonical paths. Only use trusted local input directories.

- Run `init` once. An empty directory returns 503 for reads. Never recreate a lost head in a previously populated directory.
- `rollback DIR` verifies and restores the previous snapshot, clears the fallback and pauses sync. `resume DIR` permits only a newer version than the highest ever published. `clear DIR MANIFEST_SHA256` clears one quarantine entry.
- Readers may retain the last validated view for 30 seconds or, during storage failure, up to five minutes. Drain readers before maintenance. There is no online garbage collection.

## HTTP

GET and HEAD support `/`, `/ping`, `/ready` and `/status`. Repeated `c` values weight category selection. Length windows use the stored length. Text, JS, callback and GBK examples are in [the HTTP tests](tests/http.test.ts).

This version restricts callbacks to a single ASCII identifier or dotted path of at most 128 characters, allows only read methods in preflight and leaves transport compression to the host. It does not implement write requests, Rust history statistics or a public synchronization endpoint. System statistics that are unavailable are null. Health and progress responses omit object keys and source URLs.

## Cloudflare

`pnpm build` creates the Worker module in `dist/worker.js`. It expects a private BUCKET (R2), or DB (D1), and a unique PREFIX per deployment and storage namespace. Select only one store. D1 needs the [schema](packages/store-d1/index.ts). The scheduled handler advances one step against an explicitly initialized store. Keep schedules disabled until the deployment passes the CPU gate. The benchmark harness is separate, accepts test uploads and must never be exposed as a production service.

Cloud installation, external scheduling, durable retry policy and hosted D1 qualification remain follow-up work. A local workerd pass does not qualify a hosted deployment.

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
