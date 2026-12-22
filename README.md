# Hitokoto API Worker

A private, pre-release Hono implementation of the Hitokoto read API for Node.js, Bun and Cloudflare Workers. See [the design and validation plan](docs/design.md). The repository stays private pending review and hosted performance validation.

## Development

Use Node.js 26 and pnpm 10.17.1.

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
```

Source code is licensed under Apache-2.0, following [hitokoto-api](https://github.com/hitokoto-osc/hitokoto-api). Sentence data is separate and is not relicensed here.
