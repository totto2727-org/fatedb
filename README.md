# `@totto2727/fatedb`

A self-hosted [FateDB](https://github.com/leostera/fatedb) (`0.12.0`) semantic graph database instance on Cloudflare Workers, protected by Cloudflare Access on `fatedb.totto2727.dev`.

## Structure

- `cloudflare.config.ts`: FateDB Worker instance definition (`fatedb({ name, entrypoint, grants, console })`).
- `src/fatedb-worker.ts`: Thin re-export of `fatedb/server` so FateDB upgrades remain a version bump.
- `src/config.ts`: Instance name, default graph grants, and Cloudflare Access / custom domain resolver (`resolveConsoleConfig`).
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
| Variable | `FATEDB_CONSOLE_HOSTNAME`       | No       | Optional hostname override (defaults to `fatedb.totto2727.dev`)       |

In PR CI and local builds, `CLOUDFLARE_ACCESS_TEAM_DOMAIN` and `CLOUDFLARE_ACCESS_AUD` may be omitted so `vp run ci` and `cf build` pass without production values. Production deploys set `FATEDB_REQUIRE_CONSOLE_ACCESS=1` to prevent deploying without Cloudflare Access protection.
