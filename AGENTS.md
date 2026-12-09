# FateDB contributor guidance

This repository hosts a self-hosted [FateDB](https://github.com/leostera/fatedb) instance on Cloudflare Workers as a shared semantic memory and knowledge base, configured with an R2 projection for Cloudflare AutoRAG (AI Search) and a Worker projection sink for asynchronous curation.

## Scope and commands

- Use `vp run check`, `vp run test`, `vp run dev`, and `vp run ci` as the task runner entry points defined in `vite.config.ts`.
- Keep the FateDB Worker instance configuration in `cloudflare.config.ts` and shared grants/projection definitions in `src/config.ts`.
- Keep `src/index.ts` as a thin re-export of `fatedb/server` so FateDB upgrades remain a version bump.
- Never deploy or create remote Cloudflare resources (`cf deploy`) without explicit operator approval.

## Effect-first and lint policy

- Follow `@totto2727/oxlint/preset/application` (`0.7.x`) without project-specific lint rule overrides.
- Import test APIs from `@effect/vitest` (`it.effect`, `describe`, `expect`) and run Worker integration tests via `fatedb/vitest`.
- Keep writes simple without premature decomposition; let R2 and Worker projections handle indexing and curation asynchronously.
- Avoid synchronous `crypto.randomUUID()` calls in domain logic; pass explicit entity IDs and idempotency tokens (`clientRequestToken`).
