# `@totto2727/fatedb`

A self-hosted [FateDB](https://github.com/leostera/fatedb) (`0.12.0`) semantic graph database instance on Cloudflare Workers, protected by Cloudflare Access on `fatedb.totto2727.dev`.

## Structure

- `cloudflare.config.ts`: FateDB Worker instance definition (`fatedb({ name, entrypoint, grants, console })`).
- `src/fatedb-worker.ts`: Extends `FateDBService` from `fatedb/server` with a temporary HTTP write bridge (`POST /api/graphs/:id/transactions`) and delegates all other routes to `super.fetch`.
- `src/console-access.ts`: Cloudflare Access RS256 JWKS verification, hostname check, `local-dev` loopback guard, and cross-site write protection shared with the temporary write bridge.
- `src/config.ts`: Instance name, default graph grants (`console` temporarily includes `write`), and Cloudflare Access / custom domain resolver (`resolveConsoleConfig`).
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

## Temporary HTTP write API (`POST /api/graphs/:id/transactions`)

> **Temporary bridge**: Upstream FateDB currently keeps the console `/api` and `/mcp` read-only (except `PUT /api/graphs/:id`) while fact writes (`transact`) are Workers RPC only (RFD0012 Open). Until upstream adds an HTTP write endpoint or a dedicated application Worker is split out, `src/fatedb-worker.ts` exposes a temporary write bridge on the console hostname:

- Endpoint: `POST https://fatedb.totto2727.dev/api/graphs/:id/transactions`
- Authentication: Enforces the same Cloudflare Access RS256 JWT + JWKS + `aud` + `teamDomain` + console `hostname` + cross-site write (`Origin` / `Sec-Fetch-Site`) checks as the FateDB console (`local-dev` mode restricts access to loopback hosts). Both interactive user tokens (`email`) and Cloudflare Access service tokens (`common_name`) are accepted.
- Request body (JSON, up to 1,000 facts / 1 MB): `{ facts: FactInput[], clientRequestToken?: string, readToken?: string }`
- Responses:
  - `200 OK`: `{ txId, readToken, replayed }`
  - `400` (`invalid`), `403` (`denied`), `409` (`conflict`), `413` (`too-large`), `503` (`unavailable`)
- All other paths (`GET /api/*`, `PUT /api/graphs/:id`, `POST /api/graphs/:id/query`, `/mcp`, console UI) are delegated directly to `FateDBService.prototype.fetch`.
