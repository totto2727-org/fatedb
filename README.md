# `@totto2727/fatedb`

A self-hosted [FateDB](https://github.com/leostera/fatedb) (`0.12.0`) semantic graph database instance on Cloudflare Workers, protected by Cloudflare Access on `fatedb.totto2727.dev`.

## Structure

- `cloudflare.config.ts`: FateDB Worker instance definition (`fatedb({ name, entrypoint, grants, console })`).
- `src/fatedb-worker.ts`: Thin `FateDBService` subclass wiring Effect `HttpRouter` (`src/write-bridge.ts`) into `fetch` via `Layer.provideMerge` and `HttpEffect.toWebHandler`.
- `src/write-bridge.ts` & `src/write-bridge-error.ts`: Declarative Effect `HttpRouter` + `Schema` routes and `Data.TaggedError` mapping for the temporary service-token-only HTTP write bridge (`PUT /api/graphs/:id`, `POST /api/graphs/:id/transactions` under `app` permissions) and fallback delegation to `super.fetch`.
- `src/console-access.ts`: Unified Effect `Schema` for console binding config, Cloudflare Workers native `ctx.access` verification (`aud` matching and Service Token vs human session classification via `ctx.access.getIdentity()`), and cross-site write protection.
- `src/config.ts`: Instance name, default graph grants (`app: { '*': ['read', 'write'] }`, `console: { '*': ['read'] }`), and Cloudflare Access / custom domain resolver (`resolveConsoleConfig`).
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

## Production deployment and Cloudflare Access

The Cloudflare Access application for `fatedb.totto2727.dev` is managed in `totto2727-org/infra` (`cloudflare/src/access-application.ts`, exporting `fatedbAccessDomain` and `fatedbAccessAudience`).

Before deploying via `.github/workflows/deploy.yml` (`environment: production`), configure these GitHub Actions environment variables and secrets on `totto2727-org/fatedb`:

| Kind     | Name                            | Required | Description                                                           |
| -------- | ------------------------------- | -------- | --------------------------------------------------------------------- |
| Secret   | `CLOUDFLARE_API_TOKEN`          | Yes      | Cloudflare API token with Workers/R2/DO deploy permissions            |
| Variable | `CLOUDFLARE_ACCOUNT_ID`         | Yes      | Target Cloudflare Account ID                                          |
| Variable | `CLOUDFLARE_ACCESS_TEAM_DOMAIN` | Yes      | Cloudflare Access team domain (e.g. `<team>.cloudflareaccess.com`)    |
| Variable | `CLOUDFLARE_ACCESS_AUD`         | Yes      | Access Application AUD tag from `infra` output `fatedbAccessAudience` |

In PR CI and local builds, `CLOUDFLARE_ACCESS_TEAM_DOMAIN` and `CLOUDFLARE_ACCESS_AUD` may be omitted so `vp run ci` and `cf build` pass without production values. Production deploys always bind the console custom domain to `fatedb.totto2727.dev` and set `FATEDB_REQUIRE_CONSOLE_ACCESS=1` to prevent deploying without Cloudflare Access protection.

## Temporary HTTP write API (`PUT /api/graphs/:id`, `POST /api/graphs/:id/transactions`)

> **Temporary bridge**: Upstream FateDB currently keeps the console `/api` and `/mcp` read-only (except `PUT /api/graphs/:id` when `console` has write grants) while fact writes (`transact`) are Workers RPC only (RFD0012 Open). Until upstream adds an HTTP write endpoint or a dedicated application Worker is split out, `src/fatedb-worker.ts` exposes a temporary write bridge on the console hostname while keeping `console` strictly read-only (`console: { '*': ['read'] }`) and executing writes under `app` (`app: { '*': ['read', 'write'] }`):

- Endpoints:
  - `PUT https://fatedb.totto2727.dev/api/graphs/:id` (graph creation under `app` permissions)
  - `POST https://fatedb.totto2727.dev/api/graphs/:id/transactions` (fact writes under `app` permissions)
- Authentication & Authorization:
  - Uses Cloudflare Workers native `ctx.access` (`ctx.access.aud` matched against `CONSOLE.aud` and `await ctx.access.getIdentity()`), console `hostname` validation, and cross-site write (`Origin` / `Sec-Fetch-Site`) rejection. Requests without `ctx.access` are refused with `401`.
  - Only Cloudflare Access Service Tokens (`non_identity` / `viewer.kind === 'service'`) are permitted to call write endpoints; human browser sessions (`viewer.kind === 'person'`) are rejected with `403`. Local development and tests exercise the same `ConsoleBindingConfig` and `ctx.access` path (e.g. via `access.dev` or test fixtures) without environment branching in business logic.
- Transaction request body (JSON, up to 1,000 facts / 1 MB): `{ facts: FactInput[], clientRequestToken?: string, readToken?: string }`
- Transaction responses:
  - `200 OK`: `{ txId, readToken, replayed }`
  - `400` (`invalid`), `403` (`denied`), `409` (`conflict`), `413` (`too-large`), `503` (`unavailable`)
- All other paths (`GET /api/*`, `POST /api/graphs/:id/query`, `/mcp`, console UI) are delegated directly to `FateDBService.prototype.fetch`.
