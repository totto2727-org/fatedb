import { describe, expect, it } from '@effect/vitest'
import { env } from 'cloudflare:workers'
import { Data, Effect, Option, Predicate } from 'effect'
import type FateDBService from 'fatedb/server'

import { DEFAULT_GRAPH_ID, FATEDB_CONSOLE_HOSTNAME, resolveConsoleConfig } from './config.ts'

interface TestEnv {
  FATEDB: Service<FateDBService>
}

class MissingFateDBBindingError extends Data.TaggedError('MissingFateDBBindingError')<{
  message: string
}> {}

const getFateDB = (): Effect.Effect<Service<FateDBService>, MissingFateDBBindingError> => {
  const candidate = env as Partial<TestEnv>
  if (Predicate.isNullish(candidate.FATEDB)) {
    return Effect.fail(new MissingFateDBBindingError({ message: 'Missing FATEDB service binding in test environment' }))
  }

  return Effect.succeed(candidate.FATEDB)
}

describe('console and cloudflare access configuration', () => {
  it.effect('omits console config when Access env vars are unset in local/CI builds', () =>
    Effect.sync(() => {
      const resolved = resolveConsoleConfig({ FATEDB_REQUIRE_CONSOLE_ACCESS: undefined })

      expect(Option.isNone(resolved)).toBe(true)
    }),
  )

  it.effect('resolves custom domain and Access config with default hostname', () =>
    Effect.sync(() => {
      const aud = 'a'.repeat(64)
      const resolved = resolveConsoleConfig({
        CLOUDFLARE_ACCESS_AUD: aud,
        CLOUDFLARE_ACCESS_TEAM_DOMAIN: 'totto2727.cloudflareaccess.com',
      })

      expect(Option.getOrUndefined(resolved)).toStrictEqual({
        access: {
          aud,
          teamDomain: 'totto2727.cloudflareaccess.com',
        },
        hostname: FATEDB_CONSOLE_HOSTNAME,
      })
    }),
  )

  it.effect('throws when production requires Access or Access variables are partially set', () =>
    Effect.sync(() => {
      expect(() => resolveConsoleConfig({ FATEDB_REQUIRE_CONSOLE_ACCESS: '1' })).toThrow(
        'required for production deploy',
      )
      expect(() => resolveConsoleConfig({ CLOUDFLARE_ACCESS_TEAM_DOMAIN: 'totto2727.cloudflareaccess.com' })).toThrow(
        'must be configured together',
      )
    }),
  )
})

describe('fatedb default instance', () => {
  it.live('writes facts idempotently, queries via datalog, and enforces graph grants', () =>
    Effect.gen(function* () {
      const fatedb = yield* getFateDB()
      const graph = yield* Effect.promise(async () => fatedb.getGraph({ graphId: DEFAULT_GRAPH_ID }))
      const facts = [
        {
          entity: 'app:item:hello',
          field: 'app:item:status',
          source: 'test:smoke',
          value: { type: 'text' as const, value: 'ready' },
        },
      ]
      const written = yield* Effect.promise(async () => graph.transact(facts, { clientRequestToken: 'smoke:hello:v1' }))
      const replayed = yield* Effect.promise(async () =>
        graph.transact(facts, { clientRequestToken: 'smoke:hello:v1' }),
      )
      const queried = yield* Effect.promise(async () => graph.query('app:item:status(Item, Status)'))
      const denied = yield* Effect.promise(async () =>
        fatedb.query({ graphId: 'ungranted-graph', query: 'app:item:status(Item, Status)' }),
      )

      expect(written.ok && written.value.txId).toMatch(/^fatedb:tx:[0-9A-Za-z]{22}$/u)
      expect(replayed.ok && replayed.value.replayed).toBe(true)
      expect(queried.ok ? queried.value.rows : []).toStrictEqual([{ Item: 'app:item:hello', Status: 'ready' }])
      expect(denied.ok ? undefined : denied.error.kind).toBe('denied')
    }),
  )
})
