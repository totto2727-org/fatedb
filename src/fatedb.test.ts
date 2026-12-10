import { describe, expect, it } from '@effect/vitest'
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { Array, Data, Effect, Option, Predicate, String } from 'effect'
import type FateDBService from 'fatedb/server'
import type { ServiceEnv } from 'fatedb/server'

import { CONSOLE_HOSTNAME, DEFAULT_GRAPH_ID, resolveConsoleConfig } from './config.ts'
import { authenticateConsoleRequest } from './console-access.ts'
import FateDBWorker from './fatedb-worker.ts'

const TEST_ACCESS_TEAM_DOMAIN = 'totto2727.cloudflareaccess.com'
const AUD_HEX_LENGTH = 64
const TEST_ACCESS_AUD = 'a'.repeat(AUD_HEX_LENGTH)
const OTHER_ACCESS_AUD = 'b'.repeat(AUD_HEX_LENGTH)
const CONSOLE_ORIGIN = `https://${CONSOLE_HOSTNAME}`
const LOCAL_DEV_ORIGIN = 'http://localhost'
const MAX_TRANSACTION_FACTS = 1000
const OVER_LIMIT_FACT_COUNT = MAX_TRANSACTION_FACTS + 1
const MAX_POLL_ATTEMPTS = 20
const LAST_POLL_ATTEMPT = 1

const HTTP_STATUS = {
  BAD_REQUEST: 400,
  CONFLICT: 409,
  FORBIDDEN: 403,
  METHOD_NOT_ALLOWED: 405,
  NOT_FOUND: 404,
  OK: 200,
  PAYLOAD_TOO_LARGE: 413,
  UNAUTHORIZED: 401,
} as const

interface TestBindings {
  FATEDB: Service<FateDBService>
  FATEDB_CONSOLE: Service<FateDBService>
}

interface TestEnv {
  bindings: TestBindings
  serviceEnv: ServiceEnv
}

interface TransactionReceiptResponse {
  readToken: string
  replayed: boolean
  txId: string
}

interface InstanceInfoResponse {
  clientId: string
  grants: Record<string, Record<string, string[]>>
}

interface QueryRow {
  Name: { type: string; value: string }
  Row: { type: string; value: string }
}

class MissingFateDBBindingError extends Data.TaggedError('MissingFateDBBindingError')<{
  message: string
}> {}

const getTestEnv = (): Effect.Effect<TestEnv, MissingFateDBBindingError> => {
  const candidate = env as Partial<ServiceEnv & TestBindings>
  if (
    Predicate.isNullish(candidate.FATEDB) ||
    Predicate.isNullish(candidate.FATEDB_CONSOLE) ||
    Predicate.isNullish(candidate.PARTITIONS) ||
    Predicate.isNullish(candidate.SHARDS) ||
    Predicate.isNullish(candidate.ROOTS) ||
    Predicate.isNullish(candidate.INDEX) ||
    Predicate.isNullish(candidate.LOADER)
  ) {
    return Effect.fail(
      new MissingFateDBBindingError({ message: 'Missing FATEDB service bindings in test environment' }),
    )
  }

  return Effect.succeed({
    bindings: { FATEDB: candidate.FATEDB, FATEDB_CONSOLE: candidate.FATEDB_CONSOLE },
    serviceEnv: {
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
    },
  })
}

const createAccessContext = (aud: string, identity: CloudflareAccessIdentity | undefined): CloudflareAccessContext => ({
  aud,
  getIdentity: async (): Promise<CloudflareAccessIdentity | undefined> => {
    await Promise.resolve()
    return identity
  },
})

const createWorkerExecutionContext = (
  baseCtx: ExecutionContext,
  access: CloudflareAccessContext | undefined,
): ExecutionContext =>
  new Proxy(baseCtx, {
    get(target, property, receiver): unknown {
      if (property === 'access') {
        return access
      }
      if (property === 'props') {
        return undefined
      }
      const value: unknown = Reflect.get(target, property, receiver)
      if (Predicate.isFunction(value)) {
        return (...args: unknown[]): unknown => Reflect.apply(value, target, args)
      }
      return value
    },
  })

const fetchWithAccess = async (
  workerEnv: ServiceEnv,
  request: Request,
  access: CloudflareAccessContext | undefined,
): Promise<Response> => {
  const rawCtx = createExecutionContext()
  const ctx = createWorkerExecutionContext(rawCtx, access)
  const worker = new FateDBWorker(ctx, workerEnv)
  const response = await worker.fetch(request)
  await waitOnExecutionContext(rawCtx)
  return response
}

const fetchLocalConsole = async (workerEnv: ServiceEnv, path: string, init?: RequestInit): Promise<Response> => {
  const localEnv: ServiceEnv = {
    ...workerEnv,
    CONSOLE: {
      bucket: 'fatedb-index',
      clientId: 'console',
      hostname: 'localhost',
      mode: 'local-dev',
      name: 'fatedb',
    },
  }
  return fetchWithAccess(localEnv, new Request(`${LOCAL_DEV_ORIGIN}${path}`, init), undefined)
}

const pollQueryRows = (workerEnv: ServiceEnv, graphId: string, attemptsLeft: number): Effect.Effect<QueryRow[]> =>
  Effect.gen(function* () {
    const queried = yield* Effect.promise(async () =>
      fetchLocalConsole(workerEnv, `/api/graphs/${graphId}/query`, {
        body: JSON.stringify({ query: 'migration:row:name(Row, Name)' }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      }),
    )
    const body = yield* Effect.promise(async () => queried.json<{ rows: QueryRow[] }>())
    if (Array.isArrayNonEmpty(body.rows) || attemptsLeft <= LAST_POLL_ATTEMPT) {
      return body.rows
    }
    yield* Effect.sleep('150 millis')
    return yield* pollQueryRows(workerEnv, graphId, attemptsLeft - LAST_POLL_ATTEMPT)
  })

describe('console and cloudflare access configuration', () => {
  it.effect('omits console config when Access env vars are unset in local/CI builds', () =>
    Effect.sync(() => {
      const resolved = resolveConsoleConfig({ FATEDB_REQUIRE_CONSOLE_ACCESS: undefined })

      expect(Option.isNone(resolved)).toBe(true)
    }),
  )

  it.effect('resolves fixed custom domain and Access config', () =>
    Effect.sync(() => {
      const resolved = resolveConsoleConfig({
        CLOUDFLARE_ACCESS_AUD: TEST_ACCESS_AUD,
        CLOUDFLARE_ACCESS_TEAM_DOMAIN: TEST_ACCESS_TEAM_DOMAIN,
      })

      expect(Option.getOrUndefined(resolved)).toStrictEqual({
        access: {
          aud: TEST_ACCESS_AUD,
          teamDomain: TEST_ACCESS_TEAM_DOMAIN,
        },
        hostname: CONSOLE_HOSTNAME,
      })
    }),
  )

  it.effect('throws when production requires Access or Access variables are partially set', () =>
    Effect.sync(() => {
      expect(() => resolveConsoleConfig({ FATEDB_REQUIRE_CONSOLE_ACCESS: '1' })).toThrow(
        'required for production deploy',
      )
      expect(() => resolveConsoleConfig({ CLOUDFLARE_ACCESS_TEAM_DOMAIN: TEST_ACCESS_TEAM_DOMAIN })).toThrow(
        'must be configured together',
      )
    }),
  )

  it.live('allows loopback hosts and rejects non-loopback hosts in local-dev mode', () =>
    Effect.gen(function* () {
      const localDevConfig = {
        bucket: 'fatedb-index',
        clientId: 'console',
        hostname: 'localhost',
        mode: 'local-dev' as const,
        name: 'fatedb',
      }
      const allowed = yield* authenticateConsoleRequest(
        new Request('http://127.0.0.1:8787/api/graphs/g/transactions'),
        localDevConfig,
        undefined,
      )
      const refused = yield* authenticateConsoleRequest(
        new Request('https://evil.example/api/graphs/g/transactions'),
        localDevConfig,
        undefined,
      ).pipe(Effect.flip)

      expect(allowed).toStrictEqual({ email: 'local@dev', kind: 'person' })
      expect({ reason: refused.reason, status: refused.status }).toStrictEqual({
        reason: 'Local dev console is restricted to loopback hosts',
        status: HTTP_STATUS.FORBIDDEN,
      })
    }),
  )
})

describe('fatedb default instance', () => {
  it.live('grants app read/write, keeps console read-only, and reports grants on GET /api/instance', () =>
    Effect.gen(function* () {
      const { bindings, serviceEnv } = yield* getTestEnv()
      const appGraph = yield* Effect.promise(async () => bindings.FATEDB.getGraph({ graphId: DEFAULT_GRAPH_ID }))
      const consoleGraph = yield* Effect.promise(async () =>
        bindings.FATEDB_CONSOLE.getGraph({ graphId: DEFAULT_GRAPH_ID }),
      )
      const facts = [
        {
          entity: 'app:item:hello',
          field: 'app:item:status',
          source: 'test:smoke',
          value: { type: 'text' as const, value: 'ready' },
        },
      ]
      const written = yield* Effect.promise(async () =>
        appGraph.transact(facts, { clientRequestToken: 'smoke:hello:v1' }),
      )
      const replayed = yield* Effect.promise(async () =>
        appGraph.transact(facts, { clientRequestToken: 'smoke:hello:v1' }),
      )
      const queried = yield* Effect.promise(async () => appGraph.query('app:item:status(Item, Status)'))
      const consoleWrite = yield* Effect.promise(async () => consoleGraph.transact(facts))
      const instanceResponse = yield* Effect.promise(async () => fetchLocalConsole(serviceEnv, '/api/instance'))
      const instanceInfo = yield* Effect.promise(async () => instanceResponse.json<InstanceInfoResponse>())

      expect(written.ok && written.value.txId).toMatch(/^fatedb:tx:[0-9A-Za-z]{22}$/u)
      expect(replayed.ok && replayed.value.replayed).toBe(true)
      expect(queried.ok ? queried.value.rows : []).toStrictEqual([{ Item: 'app:item:hello', Status: 'ready' }])
      expect(consoleWrite.ok ? undefined : consoleWrite.error.kind).toBe('denied')
      expect(instanceInfo.grants).toStrictEqual({
        app: { '*': ['read', 'write'] },
        console: { '*': ['read'] },
      })
    }),
  )
})

describe('temporary HTTP write API (service token via ctx.access)', () => {
  it.live('creates a graph, writes facts idempotently as app via service token, and reads them back via query', () =>
    Effect.gen(function* () {
      const { serviceEnv: testEnv } = yield* getTestEnv()
      const serviceAccess = createAccessContext(TEST_ACCESS_AUD, undefined)
      const graphId = 'http-write-smoke'
      const headers = { 'content-type': 'application/json' }
      const facts = [
        {
          entity: 'migration:row:1',
          field: 'migration:row:name',
          source: 'turso:export',
          value: { type: 'text', value: 'alpha' },
        },
      ]

      const created = yield* Effect.promise(async () =>
        fetchWithAccess(
          testEnv,
          new Request(`${CONSOLE_ORIGIN}/api/graphs/${graphId}`, { body: '{"partitions":1}', headers, method: 'PUT' }),
          serviceAccess,
        ),
      )
      const firstWrite = yield* Effect.promise(async () =>
        fetchWithAccess(
          testEnv,
          new Request(`${CONSOLE_ORIGIN}/api/graphs/${graphId}/transactions`, {
            body: JSON.stringify({ clientRequestToken: 'http-write:row:1', facts }),
            headers,
            method: 'POST',
          }),
          serviceAccess,
        ),
      )
      const firstReceipt = yield* Effect.promise(async () => firstWrite.json<TransactionReceiptResponse>())
      const replayedWrite = yield* Effect.promise(async () =>
        fetchWithAccess(
          testEnv,
          new Request(`${CONSOLE_ORIGIN}/api/graphs/${graphId}/transactions`, {
            body: JSON.stringify({
              clientRequestToken: 'http-write:row:1',
              facts,
              readToken: firstReceipt.readToken,
            }),
            headers,
            method: 'POST',
          }),
          serviceAccess,
        ),
      )
      const replayedReceipt = yield* Effect.promise(async () => replayedWrite.json<TransactionReceiptResponse>())
      const rows = yield* pollQueryRows(testEnv, graphId, MAX_POLL_ATTEMPTS)

      expect([created.status, firstWrite.status, replayedWrite.status]).toStrictEqual([
        HTTP_STATUS.OK,
        HTTP_STATUS.OK,
        HTTP_STATUS.OK,
      ])
      expect(firstReceipt.txId).toMatch(/^fatedb:tx:[0-9A-Za-z]{22}$/u)
      expect(String.isNonEmpty(firstReceipt.readToken)).toBe(true)
      expect({ replayed: replayedReceipt.replayed, txId: replayedReceipt.txId }).toStrictEqual({
        replayed: true,
        txId: firstReceipt.txId,
      })
      expect(rows).toStrictEqual([
        {
          Name: { type: 'text', value: 'alpha' },
          Row: { type: 'reference', value: 'migration:row:1' },
        },
      ])
    }),
  )
})

describe('temporary HTTP write API conflicts', () => {
  it.live('returns 409 conflict when reusing a clientRequestToken with different facts', () =>
    Effect.gen(function* () {
      const { serviceEnv: testEnv } = yield* getTestEnv()
      const serviceAccess = createAccessContext(TEST_ACCESS_AUD, {
        service_token_id: 'fatedb-migration-service',
        service_token_status: true,
      })
      const graphId = 'http-write-conflict'
      const headers = { 'content-type': 'application/json' }

      yield* Effect.promise(async () =>
        fetchWithAccess(
          testEnv,
          new Request(`${CONSOLE_ORIGIN}/api/graphs/${graphId}`, { body: '{"partitions":1}', headers, method: 'PUT' }),
          serviceAccess,
        ),
      )
      const first = yield* Effect.promise(async () =>
        fetchWithAccess(
          testEnv,
          new Request(`${CONSOLE_ORIGIN}/api/graphs/${graphId}/transactions`, {
            body: JSON.stringify({
              clientRequestToken: 'conflict:token:1',
              facts: [
                {
                  entity: 'migration:row:1',
                  field: 'migration:row:name',
                  source: 'turso:export',
                  value: { type: 'text', value: 'first' },
                },
              ],
            }),
            headers,
            method: 'POST',
          }),
          serviceAccess,
        ),
      )
      const conflict = yield* Effect.promise(async () =>
        fetchWithAccess(
          testEnv,
          new Request(`${CONSOLE_ORIGIN}/api/graphs/${graphId}/transactions`, {
            body: JSON.stringify({
              clientRequestToken: 'conflict:token:1',
              facts: [
                {
                  entity: 'migration:row:1',
                  field: 'migration:row:name',
                  source: 'turso:export',
                  value: { type: 'text', value: 'second' },
                },
              ],
            }),
            headers,
            method: 'POST',
          }),
          serviceAccess,
        ),
      )

      expect(first.status).toBe(HTTP_STATUS.OK)
      expect(conflict.status).toBe(HTTP_STATUS.CONFLICT)
    }),
  )
})

describe('temporary HTTP write API validation', () => {
  it.live('rejects malformed, invalid, over-limit, and unsupported method requests', () =>
    Effect.gen(function* () {
      const { serviceEnv: testEnv } = yield* getTestEnv()
      const serviceAccess = createAccessContext(TEST_ACCESS_AUD, undefined)
      const headers = { 'content-type': 'application/json' }
      const url = `${CONSOLE_ORIGIN}/api/graphs/http-write-invalid/transactions`
      const invalidFactBody = JSON.stringify({
        facts: [{ entity: 'bad', field: 'bad', source: 'bad', value: 'not-tagged' }],
      })
      const overLimitBody = JSON.stringify({
        facts: globalThis.Array.from({ length: OVER_LIMIT_FACT_COUNT }, (_item, index) => ({
          entity: `migration:bulk:${index}`,
          field: 'migration:bulk:ok',
          source: 'test:bulk',
          value: { type: 'boolean', value: true },
        })),
      })

      const responses = yield* Effect.promise(async () =>
        Promise.all([
          fetchWithAccess(testEnv, new Request(url, { headers, method: 'GET' }), serviceAccess),
          fetchWithAccess(testEnv, new Request(url, { body: '{not-json', headers, method: 'POST' }), serviceAccess),
          fetchWithAccess(testEnv, new Request(url, { body: '[]', headers, method: 'POST' }), serviceAccess),
          fetchWithAccess(
            testEnv,
            new Request(url, { body: '{"clientRequestToken":"t"}', headers, method: 'POST' }),
            serviceAccess,
          ),
          fetchWithAccess(testEnv, new Request(url, { body: invalidFactBody, headers, method: 'POST' }), serviceAccess),
          fetchWithAccess(testEnv, new Request(url, { body: overLimitBody, headers, method: 'POST' }), serviceAccess),
        ]),
      )

      expect(responses.map((response) => response.status)).toStrictEqual([
        HTTP_STATUS.METHOD_NOT_ALLOWED,
        HTTP_STATUS.BAD_REQUEST,
        HTTP_STATUS.BAD_REQUEST,
        HTTP_STATUS.BAD_REQUEST,
        HTTP_STATUS.BAD_REQUEST,
        HTTP_STATUS.PAYLOAD_TOO_LARGE,
      ])
    }),
  )
})

describe('temporary HTTP write API ctx.access authentication', () => {
  it.live('rejects missing ctx.access (401), mismatched aud (403), and human sessions (403)', () =>
    Effect.gen(function* () {
      const { serviceEnv: testEnv } = yield* getTestEnv()
      const personAccess = createAccessContext(TEST_ACCESS_AUD, { email: 'owner@totto2727.dev' })
      const wrongAudAccess = createAccessContext(OTHER_ACCESS_AUD, undefined)
      const headers = { 'content-type': 'application/json' }
      const txBody = JSON.stringify({
        facts: [
          {
            entity: 'security:item:1',
            field: 'security:item:ok',
            source: 'test:security',
            value: { type: 'boolean', value: true },
          },
        ],
      })
      const graphUrl = `${CONSOLE_ORIGIN}/api/graphs/security-test`
      const txUrl = `${CONSOLE_ORIGIN}/api/graphs/security-test/transactions`

      const responses = yield* Effect.promise(async () =>
        Promise.all([
          fetchWithAccess(testEnv, new Request(graphUrl, { body: '{}', headers, method: 'PUT' }), undefined),
          fetchWithAccess(testEnv, new Request(txUrl, { body: txBody, headers, method: 'POST' }), undefined),
          fetchWithAccess(testEnv, new Request(graphUrl, { body: '{}', headers, method: 'PUT' }), wrongAudAccess),
          fetchWithAccess(testEnv, new Request(txUrl, { body: txBody, headers, method: 'POST' }), wrongAudAccess),
          fetchWithAccess(testEnv, new Request(graphUrl, { body: '{}', headers, method: 'PUT' }), personAccess),
          fetchWithAccess(testEnv, new Request(txUrl, { body: txBody, headers, method: 'POST' }), personAccess),
        ]),
      )

      expect(responses.map((response) => response.status)).toStrictEqual([
        HTTP_STATUS.UNAUTHORIZED,
        HTTP_STATUS.UNAUTHORIZED,
        HTTP_STATUS.FORBIDDEN,
        HTTP_STATUS.FORBIDDEN,
        HTTP_STATUS.FORBIDDEN,
        HTTP_STATUS.FORBIDDEN,
      ])
    }),
  )
})

describe('temporary HTTP write API CSRF and hostname protection', () => {
  it.live('rejects cross-site writes and wrong console hostnames', () =>
    Effect.gen(function* () {
      const { serviceEnv: testEnv } = yield* getTestEnv()
      const serviceAccess = createAccessContext(TEST_ACCESS_AUD, undefined)
      const validBody = JSON.stringify({
        facts: [
          {
            entity: 'security:item:1',
            field: 'security:item:ok',
            source: 'test:security',
            value: { type: 'boolean', value: true },
          },
        ],
      })
      const url = `${CONSOLE_ORIGIN}/api/graphs/security-test/transactions`

      const responses = yield* Effect.promise(async () =>
        Promise.all([
          fetchWithAccess(
            testEnv,
            new Request(url, {
              body: validBody,
              headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
              method: 'POST',
            }),
            serviceAccess,
          ),
          fetchWithAccess(
            testEnv,
            new Request(url, {
              body: validBody,
              headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
              method: 'POST',
            }),
            serviceAccess,
          ),
          fetchWithAccess(
            testEnv,
            new Request('https://other.example/api/graphs/security-test/transactions', {
              body: validBody,
              headers: { 'content-type': 'application/json' },
              method: 'POST',
            }),
            serviceAccess,
          ),
        ]),
      )

      expect(responses.map((response) => response.status)).toStrictEqual([
        HTTP_STATUS.FORBIDDEN,
        HTTP_STATUS.FORBIDDEN,
        HTTP_STATUS.NOT_FOUND,
      ])
    }),
  )
})
