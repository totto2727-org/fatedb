import { describe, expect, it, vi } from '@effect/vitest'
import { env, exports } from 'cloudflare:workers'
import { Array, Data, DateTime, Effect, Option, Predicate, String } from 'effect'
import type FateDBService from 'fatedb/server'

import { CONSOLE_HOSTNAME, DEFAULT_GRAPH_ID, resolveConsoleConfig } from './config.ts'
import { authenticateConsoleRequest, clearAccessKeyCache } from './console-access.ts'

const TEST_ACCESS_TEAM_DOMAIN = 'totto2727.cloudflareaccess.com'
const AUD_HEX_LENGTH = 64
const TEST_ACCESS_AUD = 'a'.repeat(AUD_HEX_LENGTH)
const OTHER_ACCESS_AUD = 'b'.repeat(AUD_HEX_LENGTH)
const CONSOLE_ORIGIN = `https://${CONSOLE_HOSTNAME}`
const MILLISECONDS_PER_SECOND = 1000
const TOKEN_TTL_SECONDS = 300
const EXPIRED_OFFSET_SECONDS = 120
const RSA_MODULUS_LENGTH = 2048
const RSA_EXPONENT_FIRST = 0x01
const RSA_EXPONENT_MIDDLE = 0x00
const RSA_EXPONENT_LAST = 0x01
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

interface TestEnv {
  FATEDB: Service<FateDBService>
}

interface SignedAccessFixture {
  jwk: JsonWebKey & { kid: string }
  privateKey: CryptoKey
}

interface SignJwtInput {
  aud?: string
  commonName?: string
  email?: string
  expOffsetSeconds?: number
  iss?: string
  kid?: string
  privateKey: CryptoKey
}

interface TransactionReceiptResponse {
  readToken: string
  replayed: boolean
  txId: string
}

interface QueryRow {
  Name: { type: string; value: string }
  Row: { type: string; value: string }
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

interface TestExports {
  default: Fetcher
}

const workerFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const worker = (exports as Partial<TestExports>).default
  if (Predicate.isNullish(worker)) {
    throw new MissingFateDBBindingError({ message: 'Missing default Worker export in test environment' })
  }
  return worker.fetch(input, init)
}

const encodeBase64Url = (bytes: Uint8Array): string => {
  const binary = globalThis.Array.from(bytes, (byte) => globalThis.String.fromCodePoint(byte)).join('')
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

const encodeJsonBase64Url = (value: Record<string, unknown>): string =>
  encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)))

const createAccessFixture = async (kid: string): Promise<SignedAccessFixture> => {
  // oxlint-disable-next-line rules/no-raw-crypto -- Test helper generates an ephemeral RSA keypair for RS256 Access JWT verification.
  const pair = await crypto.subtle.generateKey(
    {
      hash: 'SHA-256',
      modulusLength: RSA_MODULUS_LENGTH,
      name: 'RSASSA-PKCS1-v1_5',
      publicExponent: new Uint8Array([RSA_EXPONENT_FIRST, RSA_EXPONENT_MIDDLE, RSA_EXPONENT_LAST]),
    },
    true,
    ['sign', 'verify'],
  )
  // oxlint-disable-next-line rules/no-raw-crypto -- Test helper exports the public JWK to serve from mocked Cloudflare Access certs.
  const exported = await crypto.subtle.exportKey('jwk', pair.publicKey)
  return {
    jwk: { ...exported, alg: 'RS256', kid, kty: 'RSA' },
    privateKey: pair.privateKey,
  }
}

const signAccessJwt = async (input: SignJwtInput): Promise<string> => {
  const nowSeconds = Math.floor(DateTime.toEpochMillis(DateTime.nowUnsafe()) / MILLISECONDS_PER_SECOND)
  const header = encodeJsonBase64Url({ alg: 'RS256', kid: input.kid ?? 'test-kid-1', typ: 'JWT' })
  const payload = encodeJsonBase64Url({
    aud: [input.aud ?? TEST_ACCESS_AUD],
    ...(Predicate.isNotNullish(input.commonName) ? { common_name: input.commonName } : undefined),
    ...(Predicate.isNotNullish(input.email) ? { email: input.email } : undefined),
    exp: nowSeconds + (input.expOffsetSeconds ?? TOKEN_TTL_SECONDS),
    iat: nowSeconds,
    iss: input.iss ?? `https://${TEST_ACCESS_TEAM_DOMAIN}`,
  })
  const signingInput = `${header}.${payload}`
  // oxlint-disable-next-line rules/no-raw-crypto -- Test helper signs RS256 JWTs for Access verification tests.
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    input.privateKey,
    new TextEncoder().encode(signingInput),
  )
  return `${signingInput}.${encodeBase64Url(new Uint8Array(signature))}`
}

const requestUrl = (input: RequestInfo | URL): string => {
  if (Predicate.isString(input)) {
    return input
  }
  if (input instanceof URL) {
    return input.href
  }
  return input.url
}

const setupAccessJwksMock = (fixture: SignedAccessFixture): void => {
  clearAccessKeyCache()
  vi.restoreAllMocks()
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    await Promise.resolve()
    return requestUrl(input) === `https://${TEST_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`
      ? Response.json({ keys: [fixture.jwk] })
      : new Response('Not found', { status: HTTP_STATUS.NOT_FOUND })
  })
}

const pollQueryRows = (
  graphId: string,
  headers: Record<string, string>,
  attemptsLeft: number,
): Effect.Effect<QueryRow[]> =>
  Effect.gen(function* () {
    const queried = yield* Effect.promise(async () =>
      workerFetch(`${CONSOLE_ORIGIN}/api/graphs/${graphId}/query`, {
        body: JSON.stringify({ query: 'migration:row:name(Row, Name)' }),
        headers,
        method: 'POST',
      }),
    )
    const body = yield* Effect.promise(async () => queried.json<{ rows: QueryRow[] }>())
    if (Array.isArrayNonEmpty(body.rows) || attemptsLeft <= LAST_POLL_ATTEMPT) {
      return body.rows
    }
    yield* Effect.sleep('150 millis')
    return yield* pollQueryRows(graphId, headers, attemptsLeft - LAST_POLL_ATTEMPT)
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
      const allowed = yield* Effect.promise(async () =>
        authenticateConsoleRequest(new Request('http://127.0.0.1:8787/api/graphs/g/transactions'), localDevConfig),
      )
      const refused = yield* Effect.promise(async () =>
        authenticateConsoleRequest(new Request('https://evil.example/api/graphs/g/transactions'), localDevConfig),
      )

      expect(allowed).toStrictEqual({ email: 'local@dev', kind: 'person' })
      expect(refused).toStrictEqual({
        kind: 'refusal',
        reason: 'Local dev console is restricted to loopback hosts',
        status: HTTP_STATUS.FORBIDDEN,
      })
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

describe('temporary HTTP write API (POST /api/graphs/:id/transactions)', () => {
  it.live('creates a graph, writes facts idempotently via Access service token, and reads them back via query', () =>
    Effect.gen(function* () {
      const fixture = yield* Effect.promise(async () => createAccessFixture('test-kid-1'))
      setupAccessJwksMock(fixture)
      const serviceJwt = yield* Effect.promise(async () =>
        signAccessJwt({ commonName: 'fatedb-migration-service', privateKey: fixture.privateKey }),
      )
      const graphId = 'http-write-smoke'
      const headers = {
        'cf-access-jwt-assertion': serviceJwt,
        'content-type': 'application/json',
      }
      const facts = [
        {
          entity: 'migration:row:1',
          field: 'migration:row:name',
          source: 'turso:export',
          value: { type: 'text', value: 'alpha' },
        },
      ]

      const created = yield* Effect.promise(async () =>
        workerFetch(`${CONSOLE_ORIGIN}/api/graphs/${graphId}`, { body: '{"partitions":1}', headers, method: 'PUT' }),
      )
      const firstWrite = yield* Effect.promise(async () =>
        workerFetch(`${CONSOLE_ORIGIN}/api/graphs/${graphId}/transactions`, {
          body: JSON.stringify({ clientRequestToken: 'http-write:row:1', facts }),
          headers,
          method: 'POST',
        }),
      )
      const firstReceipt = yield* Effect.promise(async () => firstWrite.json<TransactionReceiptResponse>())
      const replayedWrite = yield* Effect.promise(async () =>
        workerFetch(`${CONSOLE_ORIGIN}/api/graphs/${graphId}/transactions`, {
          body: JSON.stringify({
            clientRequestToken: 'http-write:row:1',
            facts,
            readToken: firstReceipt.readToken,
          }),
          headers,
          method: 'POST',
        }),
      )
      const replayedReceipt = yield* Effect.promise(async () => replayedWrite.json<TransactionReceiptResponse>())
      const rows = yield* pollQueryRows(graphId, headers, MAX_POLL_ATTEMPTS)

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
      const fixture = yield* Effect.promise(async () => createAccessFixture('test-kid-1'))
      setupAccessJwksMock(fixture)
      const jwt = yield* Effect.promise(async () =>
        signAccessJwt({ commonName: 'fatedb-migration-service', privateKey: fixture.privateKey }),
      )
      const graphId = 'http-write-conflict'
      const headers = { 'cf-access-jwt-assertion': jwt, 'content-type': 'application/json' }

      yield* Effect.promise(async () =>
        workerFetch(`${CONSOLE_ORIGIN}/api/graphs/${graphId}`, { body: '{"partitions":1}', headers, method: 'PUT' }),
      )
      const first = yield* Effect.promise(async () =>
        workerFetch(`${CONSOLE_ORIGIN}/api/graphs/${graphId}/transactions`, {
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
      )
      const conflict = yield* Effect.promise(async () =>
        workerFetch(`${CONSOLE_ORIGIN}/api/graphs/${graphId}/transactions`, {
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
      )

      expect(first.status).toBe(HTTP_STATUS.OK)
      expect(conflict.status).toBe(HTTP_STATUS.CONFLICT)
    }),
  )
})

describe('temporary HTTP write API validation', () => {
  it.live('rejects malformed, invalid, over-limit, and unsupported method requests', () =>
    Effect.gen(function* () {
      const fixture = yield* Effect.promise(async () => createAccessFixture('test-kid-1'))
      setupAccessJwksMock(fixture)
      const jwt = yield* Effect.promise(async () =>
        signAccessJwt({ email: 'owner@totto2727.dev', privateKey: fixture.privateKey }),
      )
      const headers = { 'cf-access-jwt-assertion': jwt, 'content-type': 'application/json' }
      const url = `${CONSOLE_ORIGIN}/api/graphs/http-write-invalid/transactions`
      const overLimitFacts = globalThis.Array.from({ length: OVER_LIMIT_FACT_COUNT }, (_item, index) => ({
        entity: `migration:bulk:${index}`,
        field: 'migration:bulk:ok',
        source: 'test:bulk',
        value: { type: 'boolean', value: true },
      }))

      const responses = yield* Effect.promise(async () =>
        Promise.all([
          workerFetch(url, { headers, method: 'GET' }),
          workerFetch(url, { body: '{not-json', headers, method: 'POST' }),
          workerFetch(url, { body: '[]', headers, method: 'POST' }),
          workerFetch(url, { body: '{"clientRequestToken":"t"}', headers, method: 'POST' }),
          workerFetch(url, {
            body: JSON.stringify({ facts: [{ entity: 'bad', field: 'bad', source: 'bad', value: 'not-tagged' }] }),
            headers,
            method: 'POST',
          }),
          workerFetch(url, { body: JSON.stringify({ facts: overLimitFacts }), headers, method: 'POST' }),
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

describe('temporary HTTP write API Access and CSRF protection', () => {
  it.live('rejects unauthenticated and invalid Access tokens with 401/403', () =>
    Effect.gen(function* () {
      const fixture = yield* Effect.promise(async () => createAccessFixture('test-kid-1'))
      const otherFixture = yield* Effect.promise(async () => createAccessFixture('test-kid-1'))
      setupAccessJwksMock(fixture)

      const [wrongSignatureJwt, expiredJwt, otherAppJwt] = yield* Effect.promise(async () =>
        Promise.all([
          signAccessJwt({ email: 'owner@totto2727.dev', privateKey: otherFixture.privateKey }),
          signAccessJwt({
            email: 'owner@totto2727.dev',
            expOffsetSeconds: -EXPIRED_OFFSET_SECONDS,
            privateKey: fixture.privateKey,
          }),
          signAccessJwt({
            aud: OTHER_ACCESS_AUD,
            email: 'owner@totto2727.dev',
            privateKey: fixture.privateKey,
          }),
        ]),
      )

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
          workerFetch(url, { body: validBody, headers: { 'content-type': 'application/json' }, method: 'POST' }),
          workerFetch(url, {
            body: validBody,
            headers: { 'cf-access-jwt-assertion': 'not-a-jwt', 'content-type': 'application/json' },
            method: 'POST',
          }),
          workerFetch(url, {
            body: validBody,
            headers: { 'cf-access-jwt-assertion': wrongSignatureJwt, 'content-type': 'application/json' },
            method: 'POST',
          }),
          workerFetch(url, {
            body: validBody,
            headers: { 'cf-access-jwt-assertion': expiredJwt, 'content-type': 'application/json' },
            method: 'POST',
          }),
          workerFetch(url, {
            body: validBody,
            headers: { 'cf-access-jwt-assertion': otherAppJwt, 'content-type': 'application/json' },
            method: 'POST',
          }),
        ]),
      )

      expect(responses.map((response) => response.status)).toStrictEqual([
        HTTP_STATUS.UNAUTHORIZED,
        HTTP_STATUS.UNAUTHORIZED,
        HTTP_STATUS.UNAUTHORIZED,
        HTTP_STATUS.UNAUTHORIZED,
        HTTP_STATUS.FORBIDDEN,
      ])
    }),
  )
})

describe('temporary HTTP write API CSRF and hostname protection', () => {
  it.live('rejects cross-site writes and wrong console hostnames', () =>
    Effect.gen(function* () {
      const fixture = yield* Effect.promise(async () => createAccessFixture('test-kid-1'))
      setupAccessJwksMock(fixture)
      const validJwt = yield* Effect.promise(async () =>
        signAccessJwt({ email: 'owner@totto2727.dev', privateKey: fixture.privateKey }),
      )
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
          workerFetch(url, {
            body: validBody,
            headers: {
              'cf-access-jwt-assertion': validJwt,
              'content-type': 'application/json',
              origin: 'https://evil.example',
            },
            method: 'POST',
          }),
          workerFetch(url, {
            body: validBody,
            headers: {
              'cf-access-jwt-assertion': validJwt,
              'content-type': 'application/json',
              'sec-fetch-site': 'cross-site',
            },
            method: 'POST',
          }),
          workerFetch('https://other.example/api/graphs/security-test/transactions', {
            body: validBody,
            headers: { 'cf-access-jwt-assertion': validJwt, 'content-type': 'application/json' },
            method: 'POST',
          }),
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
