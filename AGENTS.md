# FateDB contributor guidance

This repository hosts a self-hosted [FateDB](https://github.com/leostera/fatedb) (`0.12.0`) instance on Cloudflare Workers.

## Scope and commands

- Use `vp run check`, `vp run test`, `vp run dev`, and `vp run ci` as the task runner entry points defined in `vite.config.ts`.
- Keep the FateDB Worker instance configuration in `cloudflare.config.ts` and shared instance constants/grants in `src/config.ts`.
- Keep `src/fatedb-worker.ts` minimal on top of `fatedb/server` so FateDB upgrades remain a version bump. It currently extends `FateDBService` for the temporary service-token-only HTTP write bridge (`PUT /api/graphs/:id`, `POST /api/graphs/:id/transactions` via native `ctx.access` under `app` permissions, while `console` remains read-only) until upstream RFD0012 support lands or a dedicated app Worker is split out, and re-exports the `FateIndexShardDO` subclass from `src/index-shard-do.ts` until upstream `fatedb` fixes `nextRetiredDeleteAt()` for partially retired packed L0 segments.
- Never deploy or create remote Cloudflare resources (`cf deploy`) without explicit operator approval.

## Lint and test policy

- Follow `@totto2727/oxlint/preset/application` (`0.7.x`) without project-specific lint rule overrides.
- Import test APIs from `@effect/vitest` (`it.effect`, `it.live`, `describe`, `expect`) and run Worker integration tests via `fatedb/vitest`.
