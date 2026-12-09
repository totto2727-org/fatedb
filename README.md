# `@totto2727/fatedb`

A self-hosted [FateDB](https://github.com/leostera/fatedb) (`0.12.0`) semantic graph database instance on Cloudflare Workers.

## Structure

- `cloudflare.config.ts`: FateDB Worker instance definition (`fatedb({ name, entrypoint, grants })`).
- `src/fatedb-worker.ts`: Thin re-export of `fatedb/server` so FateDB upgrades remain a version bump.
- `src/config.ts`: Instance name and default graph grants.
- `vite.config.ts` / `vitest.config.ts`: Vite+ toolchain (`@totto2727/oxlint/preset/application`), `fatedb/vite`, and `fatedb/vitest` smoke tests.

## Local development and verification

```sh
pnpm install
vp run check
vp run test
vp run ci
```

To start the local FateDB Worker with its Control Plane and `/mcp` endpoint:

```sh
vp run dev
```

> Deployment (`cf deploy`) is intentionally manual and requires explicit operator approval.
