import { Array, DateTime, Predicate, Schema, String } from 'effect'

const TEAM_DOMAIN = /^[a-z0-9-]+\.cloudflareaccess\.com$/u
const AUD = /^[a-f0-9]{64}$/u
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u
const CLOCK_SKEW_SECONDS = 30
const MILLISECONDS_PER_SECOND = 1000
const SECONDS_PER_MINUTE = 60
const KEYS_TTL_MINUTES = 5
const KEYS_TTL_MS = KEYS_TTL_MINUTES * SECONDS_PER_MINUTE * MILLISECONDS_PER_SECOND
const KEYS_NEGATIVE_TTL_MS = 10_000
const BASE64_QUANTUM = 4
const JWT_PART_COUNT = 3
const FIRST_CHAR_INDEX = 0
const FALLBACK_BYTE = 0
const HTTP_UNAUTHORIZED = 401
const HTTP_FORBIDDEN = 403

const UnknownRecordSchema = Schema.Record(Schema.String, Schema.Unknown)
export const isUnknownRecord = Schema.is(UnknownRecordSchema)

export type ConsoleBindingConfig =
  | Readonly<{
      bucket: string
      clientId: string
      hostname: string
      mode: 'local-dev'
      name: string
    }>
  | Readonly<{
      aud: string
      bucket: string
      clientId: string
      hostname: string
      mode: 'access'
      name: string
      teamDomain: string
    }>

export type ConsoleViewer =
  | Readonly<{ email: string; kind: 'person' }>
  | Readonly<{ clientId: string; kind: 'service' }>

export type AccessRefusal = Readonly<{
  kind: 'refusal'
  reason: string
  status: typeof HTTP_UNAUTHORIZED | typeof HTTP_FORBIDDEN
}>

export type AccessResult = ConsoleViewer | AccessRefusal

interface CachedKeySet {
  at: number
  keys: Map<string, CryptoKey>
  order: number
}

interface JwksCacheState {
  fetchOrder: number
  keySets: Map<string, CachedKeySet>
}

interface VerifySignatureInput {
  fetcher: typeof fetch
  kid: string
  signature: string
  signingInput: string
  teamDomain: string
}

const jwksCache: JwksCacheState = {
  fetchOrder: 0,
  keySets: new Map(),
}

const nowEpochMillis = (): number => DateTime.toEpochMillis(DateTime.nowUnsafe())

export const isLoopbackHostname = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'

const parseLocalDevConsoleConfig = (input: Record<string, unknown>): ConsoleBindingConfig | undefined => {
  const { bucket, clientId, hostname, name } = input
  const devHost = Predicate.isNullish(hostname) ? 'localhost' : hostname
  if (
    !Predicate.isString(devHost) ||
    !isLoopbackHostname(devHost) ||
    !Predicate.isString(clientId) ||
    !Predicate.isString(name) ||
    !Predicate.isString(bucket)
  ) {
    return undefined
  }
  return { bucket, clientId, hostname: devHost, mode: 'local-dev', name }
}

export const parseConsoleConfig = (input: unknown): ConsoleBindingConfig | undefined => {
  if (!isUnknownRecord(input)) {
    return undefined
  }

  const { aud, bucket, clientId, hostname, mode, name, teamDomain } = input

  if (mode === 'local-dev') {
    return parseLocalDevConsoleConfig(input)
  }

  if (Predicate.isNotNullish(mode) && mode !== 'access') {
    return undefined
  }

  if (
    !Predicate.isString(hostname) ||
    !HOSTNAME.test(hostname) ||
    !Predicate.isString(teamDomain) ||
    !TEAM_DOMAIN.test(teamDomain) ||
    !Predicate.isString(aud) ||
    !AUD.test(aud) ||
    !Predicate.isString(clientId) ||
    !Predicate.isString(name) ||
    !Predicate.isString(bucket)
  ) {
    return undefined
  }

  return { aud, bucket, clientId, hostname, mode: 'access', name, teamDomain }
}

const decodeBase64Url = (input: string): Uint8Array<ArrayBuffer> => {
  const padded = input
    .replaceAll('-', '+')
    .replaceAll('_', '/')
    .padEnd(Math.ceil(input.length / BASE64_QUANTUM) * BASE64_QUANTUM, '=')
  const binary = atob(padded)
  const buffer = new ArrayBuffer(binary.length)
  const bytes = new Uint8Array(buffer)
  bytes.set(Uint8Array.from(binary, (char) => char.codePointAt(FIRST_CHAR_INDEX) ?? FALLBACK_BYTE))
  return bytes
}

const parseJwtJsonPart = (part: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(decodeBase64Url(part)))
    return isUnknownRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

interface ParsedRsaJwk {
  e: string
  kid: string
  n: string
}

const parseRsaJwk = (value: unknown): ParsedRsaJwk | undefined => {
  if (
    !isUnknownRecord(value) ||
    value['kty'] !== 'RSA' ||
    !Predicate.isString(value['kid']) ||
    !Predicate.isString(value['n']) ||
    !Predicate.isString(value['e'])
  ) {
    return undefined
  }
  return { e: value['e'], kid: value['kid'], n: value['n'] }
}

const importRsaKeys = async (rawKeys: unknown[]): Promise<Map<string, CryptoKey>> => {
  const rsaJwks = rawKeys.flatMap((entry) => {
    const parsed = parseRsaJwk(entry)
    return Predicate.isNullish(parsed) ? [] : [parsed]
  })
  const entries = await Promise.all(
    rsaJwks.map(async (jwk): Promise<[string, CryptoKey]> => {
      // oxlint-disable-next-line rules/no-raw-crypto -- RS256 JWK import requires Web Crypto SubtleCrypto (not provided by effect/crypto).
      const key = await crypto.subtle.importKey(
        'jwk',
        { alg: 'RS256', e: jwk.e, ext: true, kty: 'RSA', n: jwk.n },
        { hash: 'SHA-256', name: 'RSASSA-PKCS1-v1_5' },
        false,
        ['verify'],
      )
      return [jwk.kid, key]
    }),
  )
  return new Map(entries)
}

const getSigningKey = async (
  teamDomain: string,
  kid: string,
  fetcher: typeof fetch,
): Promise<CryptoKey | undefined> => {
  const nowMs = nowEpochMillis()
  const cached = jwksCache.keySets.get(teamDomain)
  if (Predicate.isNotNullish(cached) && nowMs - cached.at < KEYS_TTL_MS && cached.keys.has(kid)) {
    return cached.keys.get(kid)
  }
  if (Predicate.isNotNullish(cached) && nowMs - cached.at < KEYS_NEGATIVE_TTL_MS) {
    return cached.keys.get(kid)
  }

  jwksCache.fetchOrder += 1
  const order = jwksCache.fetchOrder
  const response = await fetcher(`https://${teamDomain}/cdn-cgi/access/certs`)
  if (!response.ok) {
    return jwksCache.keySets.get(teamDomain)?.keys.get(kid)
  }

  const rawBody: unknown = await response.json()
  const rawKeys = isUnknownRecord(rawBody) && Array.isArray(rawBody['keys']) ? rawBody['keys'] : []
  const keys = await importRsaKeys(rawKeys)

  const latest = jwksCache.keySets.get(teamDomain)
  if (Predicate.isNullish(latest) || order > latest.order) {
    jwksCache.keySets.set(teamDomain, { at: nowEpochMillis(), keys, order })
    return keys.get(kid)
  }

  return latest.keys.get(kid) ?? keys.get(kid)
}

const verifySignature = async (input: VerifySignatureInput): Promise<boolean> => {
  try {
    const key = await getSigningKey(input.teamDomain, input.kid, input.fetcher)
    if (Predicate.isNullish(key)) {
      return false
    }
    // oxlint-disable-next-line rules/no-raw-crypto -- RS256 JWT signature verification requires Web Crypto SubtleCrypto (not provided by effect/crypto).
    return await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      decodeBase64Url(input.signature),
      new TextEncoder().encode(input.signingInput),
    )
  } catch {
    return false
  }
}

const validateClaims = (
  payload: Record<string, unknown>,
  config: Extract<ConsoleBindingConfig, { mode: 'access' }>,
): AccessResult => {
  const now = nowEpochMillis() / MILLISECONDS_PER_SECOND
  const rawAud = payload['aud']
  const audiences: unknown[] = Array.isArray(rawAud) ? rawAud : [rawAud]
  if (payload['iss'] !== `https://${config.teamDomain}` || !audiences.includes(config.aud)) {
    return { kind: 'refusal', reason: 'The Access token is for another application', status: HTTP_FORBIDDEN }
  }

  if (!Predicate.isNumber(payload['exp']) || payload['exp'] < now - CLOCK_SKEW_SECONDS) {
    return { kind: 'refusal', reason: 'The Access token has expired', status: HTTP_UNAUTHORIZED }
  }

  if (Predicate.isNumber(payload['nbf']) && payload['nbf'] > now + CLOCK_SKEW_SECONDS) {
    return { kind: 'refusal', reason: 'The Access token is not valid yet', status: HTTP_UNAUTHORIZED }
  }

  const { email } = payload
  if (Predicate.isString(email) && String.isNonEmpty(email)) {
    return { email: email.toLowerCase(), kind: 'person' }
  }

  // Cloudflare Access service tokens carry `common_name` instead of `email`.
  const clientId = payload['common_name']
  if (Predicate.isString(clientId) && String.isNonEmpty(clientId)) {
    return { clientId, kind: 'service' }
  }

  return { kind: 'refusal', reason: 'The Access token names no one', status: HTTP_FORBIDDEN }
}

// Verifies a request against the instance's Cloudflare Access configuration (or loopback-only
// `local-dev` mode), matching FateDB's built-in console authentication semantics.
export const authenticateConsoleRequest = async (
  request: Request,
  config: ConsoleBindingConfig,
  fetcher: typeof fetch = fetch,
): Promise<AccessResult> => {
  if (config.mode === 'local-dev') {
    if (!isLoopbackHostname(new URL(request.url).hostname)) {
      return {
        kind: 'refusal',
        reason: 'Local dev console is restricted to loopback hosts',
        status: HTTP_FORBIDDEN,
      }
    }
    return { email: 'local@dev', kind: 'person' }
  }

  const token = request.headers.get('cf-access-jwt-assertion')?.trim()
  if (Predicate.isNullish(token) || !String.isNonEmpty(token)) {
    return { kind: 'refusal', reason: 'Sign in through Cloudflare Access first', status: HTTP_UNAUTHORIZED }
  }

  const parts = token.split('.')
  const [head, body, signature] = parts
  if (
    parts.length !== JWT_PART_COUNT ||
    Predicate.isNullish(head) ||
    Predicate.isNullish(body) ||
    Predicate.isNullish(signature)
  ) {
    return { kind: 'refusal', reason: 'The Access token is malformed', status: HTTP_UNAUTHORIZED }
  }

  const header = parseJwtJsonPart(head)
  const payload = parseJwtJsonPart(body)
  if (
    Predicate.isNullish(header) ||
    Predicate.isNullish(payload) ||
    header['alg'] !== 'RS256' ||
    !Predicate.isString(header['kid'])
  ) {
    return { kind: 'refusal', reason: 'The Access token is malformed', status: HTTP_UNAUTHORIZED }
  }

  const verified = await verifySignature({
    fetcher,
    kid: header['kid'],
    signature,
    signingInput: `${head}.${body}`,
    teamDomain: config.teamDomain,
  })
  if (!verified) {
    return { kind: 'refusal', reason: "The Access token's signature does not verify", status: HTTP_UNAUTHORIZED }
  }

  return validateClaims(payload, config)
}

// Rejects browser cross-site state-changing requests even when authenticated.
export const isCrossSiteWrite = (request: Request): boolean => {
  if (request.method === 'GET' || request.method === 'HEAD') {
    return false
  }

  const site = request.headers.get('sec-fetch-site')
  if (Predicate.isNotNullish(site) && site !== 'same-origin' && site !== 'none') {
    return true
  }

  const origin = request.headers.get('origin')
  return Predicate.isNotNullish(origin) && origin !== new URL(request.url).origin
}

// Clears the in-isolate JWKS cache. Intended for tests only.
export const clearAccessKeyCache = (): void => {
  jwksCache.keySets.clear()
}
