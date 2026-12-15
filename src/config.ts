import { Data, Option, Predicate, String } from 'effect'
import type { ConsoleOptions, FateDBOptions, GraphGrants } from 'fatedb/cloudflare'

export const FATEDB_WORKER_NAME = 'fatedb'
export const CONSOLE_HOSTNAME = 'fatedb.totto2727.dev'
export const DEFAULT_GRAPH_ID = 'default'
export const WRITE_BRIDGE_CLIENT_ID = 'app'

export const defaultGrants: GraphGrants = {
  // Grant `app` read/write across all graphs for Workers RPC and the temporary
  // Service-token-only HTTP write bridge (`PUT /api/graphs/:id`, `POST /api/graphs/:id/transactions`).
  app: { '*': ['read', 'write'] },
  console: { '*': ['read'] },
}

const FULL_SAMPLE_RATE = 1

// Keep structured console.error/console.info logs and uncaught exceptions at 100%.
// Disable per-invocation logs so routine Durable Object alarms and RPCs do not flood Workers Observability.
export const defaultObservability: NonNullable<FateDBOptions['observability']> = {
  enabled: true,
  headSamplingRate: FULL_SAMPLE_RATE,
  logs: {
    enabled: true,
    headSamplingRate: FULL_SAMPLE_RATE,
    invocationLogs: false,
    persist: true,
  },
}

export class ConsoleAccessConfigError extends Data.TaggedError('ConsoleAccessConfigError')<{
  message: string
}> {}

interface ConsoleEnvInput {
  CLOUDFLARE_ACCESS_AUD?: string | undefined
  CLOUDFLARE_ACCESS_TEAM_DOMAIN?: string | undefined
  FATEDB_REQUIRE_CONSOLE_ACCESS?: string | undefined
}

const readNonEmpty = (value: string | undefined): Option.Option<string> => {
  if (Predicate.isNullish(value)) {
    return Option.none()
  }
  const trimmed = value.trim()
  return String.isNonEmpty(trimmed) ? Option.some(trimmed) : Option.none()
}

// Resolves FateDB custom-domain console and Cloudflare Access settings from environment variables.
// Returns Option.none() during local dev or PR CI when Access variables are unset unless
// FATEDB_REQUIRE_CONSOLE_ACCESS=1 is set (as in production deploy).
export const resolveConsoleConfig = (env: ConsoleEnvInput): Option.Option<ConsoleOptions> => {
  const teamDomain = readNonEmpty(env.CLOUDFLARE_ACCESS_TEAM_DOMAIN)
  const aud = readNonEmpty(env.CLOUDFLARE_ACCESS_AUD)
  const requireAccess = env.FATEDB_REQUIRE_CONSOLE_ACCESS === '1'

  if (Option.isNone(teamDomain) && Option.isNone(aud)) {
    if (requireAccess) {
      throw new ConsoleAccessConfigError({
        message: 'CLOUDFLARE_ACCESS_TEAM_DOMAIN and CLOUDFLARE_ACCESS_AUD are required for production deploy',
      })
    }
    return Option.none()
  }

  if (Option.isNone(teamDomain) || Option.isNone(aud)) {
    throw new ConsoleAccessConfigError({
      message: 'Both CLOUDFLARE_ACCESS_TEAM_DOMAIN and CLOUDFLARE_ACCESS_AUD must be configured together',
    })
  }

  return Option.some({
    access: {
      aud: aud.value,
      teamDomain: teamDomain.value,
    },
    hostname: CONSOLE_HOSTNAME,
  })
}
