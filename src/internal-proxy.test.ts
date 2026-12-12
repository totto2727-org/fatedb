import { describe, expect, it } from '@effect/vitest'
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { Data, Effect, Predicate } from 'effect'
import type { ServiceEnv } from 'fatedb/server'

import { CONSOLE_HOSTNAME } from './config.ts'
import FateDBWorker, { InternalProxyEntrypoint } from './fatedb-worker.ts'

const HTTP_STATUS = {
  METHOD_NOT_ALLOWED: 405,
  OK: 200,
  UNAUTHORIZED: 401,
} as const

const INTERNAL_PROXY_ORIGIN = 'https://fatedb-api.totto2727.dev'
const PUBLIC_CONSOLE_ORIGIN = `https://${CONSOLE_HOSTNAME}`

class MissingServiceEnvError extends Data.TaggedError('MissingServiceEnvError')<{
  message: string
}> {}

const getServiceEnv = (): Effect.Effect<ServiceEnv, MissingServiceEnvError> => {
  const candidate = env as Partial<ServiceEnv>
  if (
    Predicate.isNullish(candidate.PARTITIONS) ||
    Predicate.isNullish(candidate.SHARDS) ||
    Predicate.isNullish(candidate.ROOTS) ||
    Predicate.isNullish(candidate.INDEX) ||
    Predicate.isNullish(candidate.LOADER)
  ) {
    return Effect.fail(new MissingServiceEnvError({ message: 'Missing FateDB Worker bindings in test environment' }))
  }
  return Effect.succeed({
    CONSOLE: candidate.CONSOLE,
    DEV_BOOTSTRAP: candidate.DEV_BOOTSTRAP,
    GRAPH_GRANTS: candidate.GRAPH_GRANTS,
    INDEX: candidate.INDEX,
    LOADER: candidate.LOADER,
    PARTITIONS: candidate.PARTITIONS,
    ROOTS: candidate.ROOTS,
    SHARDS: candidate.SHARDS,
    ...(Predicate.isNullish(candidate.PROJECTIONS) ? undefined : { PROJECTIONS: candidate.PROJECTIONS }),
    ...(Predicate.isNullish(candidate.TELEMETRY) ? undefined : { TELEMETRY: candidate.TELEMETRY }),
  })
}

const invokeInternalProxy = async (serviceEnv: ServiceEnv, request: Request): Promise<Response> => {
  const ctx = createExecutionContext()
  const entrypoint = new InternalProxyEntrypoint(ctx, serviceEnv)
  const response = await entrypoint.fetch(request)
  await waitOnExecutionContext(ctx)
  return response
}

const invokePublicWorker = async (serviceEnv: ServiceEnv, request: Request): Promise<Response> => {
  const ctx = createExecutionContext()
  const worker = new FateDBWorker(ctx, serviceEnv)
  const response = await worker.fetch(request)
  await waitOnExecutionContext(ctx)
  return response
}

describe('internal proxy entrypoint service binding', () => {
  it.live(
    'allows tokenless read/write via InternalProxyEntrypoint regardless of hostname while public default still requires Access',
    () =>
      Effect.gen(function* () {
        const serviceEnv = yield* getServiceEnv()
        const graphId = 'internal-proxy-graph'

        const publicWithoutAccess = yield* Effect.promise(async () =>
          invokePublicWorker(
            serviceEnv,
            new Request(`${PUBLIC_CONSOLE_ORIGIN}/api/graphs/${graphId}`, { method: 'PUT' }),
          ),
        )

        const createGraphResponse = yield* Effect.promise(async () =>
          invokeInternalProxy(
            serviceEnv,
            new Request(`${INTERNAL_PROXY_ORIGIN}/api/graphs/${graphId}`, { method: 'PUT' }),
          ),
        )

        const transactResponse = yield* Effect.promise(async () =>
          invokeInternalProxy(
            serviceEnv,
            new Request(`${INTERNAL_PROXY_ORIGIN}/api/graphs/${graphId}/transactions`, {
              body: JSON.stringify({
                facts: [
                  {
                    entity: 'proxy:item:1',
                    field: 'proxy:item:label',
                    source: 'test:internal-proxy',
                    value: { type: 'text', value: 'hello-service-binding' },
                  },
                ],
              }),
              headers: { 'content-type': 'application/json' },
              method: 'POST',
            }),
          ),
        )

        const queryResponse = yield* Effect.promise(async () =>
          invokeInternalProxy(
            serviceEnv,
            new Request(`${INTERNAL_PROXY_ORIGIN}/api/graphs/${graphId}/query`, {
              body: JSON.stringify({
                query: 'proxy:item:label(Item, Label)',
              }),
              headers: { 'content-type': 'application/json' },
              method: 'POST',
            }),
          ),
        )

        const listGraphsResponse = yield* Effect.promise(async () =>
          invokeInternalProxy(serviceEnv, new Request(`${INTERNAL_PROXY_ORIGIN}/api/graphs`, { method: 'GET' })),
        )

        const invalidTxMethodResponse = yield* Effect.promise(async () =>
          invokeInternalProxy(
            serviceEnv,
            new Request(`${INTERNAL_PROXY_ORIGIN}/api/graphs/${graphId}/transactions`, { method: 'GET' }),
          ),
        )

        expect(publicWithoutAccess.status).toBe(HTTP_STATUS.UNAUTHORIZED)
        expect([
          createGraphResponse.status,
          transactResponse.status,
          queryResponse.status,
          listGraphsResponse.status,
          invalidTxMethodResponse.status,
        ]).toStrictEqual([
          HTTP_STATUS.OK,
          HTTP_STATUS.OK,
          HTTP_STATUS.OK,
          HTTP_STATUS.OK,
          HTTP_STATUS.METHOD_NOT_ALLOWED,
        ])
      }),
  )
})
