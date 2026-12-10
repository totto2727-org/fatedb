import { Data, Effect, Predicate, Schema, String } from 'effect'

const TEAM_DOMAIN = /^[a-z0-9-]+\.cloudflareaccess\.com$/u
const AUD = /^[a-f0-9]{64}$/u
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u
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

export class ConsoleAccessDeniedError extends Data.TaggedError('ConsoleAccessDeniedError')<{
  reason: string
  status: typeof HTTP_UNAUTHORIZED | typeof HTTP_FORBIDDEN
}> {}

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

const classifyAccessIdentity = (
  identity: CloudflareAccessIdentity | undefined,
): Effect.Effect<ConsoleViewer, ConsoleAccessDeniedError> => {
  if (Predicate.isNullish(identity)) {
    // Service Auth (`non_identity`) requests authenticated by Cloudflare Access populate
    // `ctx.access.aud` without a user identity from `getIdentity()`.
    return Effect.succeed({ clientId: 'service-token', kind: 'service' })
  }

  const { email, user_uuid: userUuid } = identity
  if (Predicate.isString(email) && String.isNonEmpty(email)) {
    return Effect.succeed({ email: email.toLowerCase(), kind: 'person' })
  }
  if (Predicate.isString(userUuid) && String.isNonEmpty(userUuid)) {
    return Effect.succeed({ email: userUuid, kind: 'person' })
  }

  const serviceTokenId = identity['service_token_id']
  if (Predicate.isString(serviceTokenId) && String.isNonEmpty(serviceTokenId)) {
    return Effect.succeed({ clientId: serviceTokenId, kind: 'service' })
  }

  const commonName = identity['common_name']
  if (Predicate.isString(commonName) && String.isNonEmpty(commonName)) {
    return Effect.succeed({ clientId: commonName, kind: 'service' })
  }

  if (identity['service_token_status'] === true) {
    return Effect.succeed({ clientId: 'service-token', kind: 'service' })
  }

  return Effect.fail(
    new ConsoleAccessDeniedError({ reason: 'The Access identity names no one', status: HTTP_FORBIDDEN }),
  )
}

// Verifies a request using Cloudflare Workers native `ctx.access` (or loopback-only
// `local-dev` mode). Rejects requests without `ctx.access` (401) or with a mismatched
// Access application AUD (403), and classifies human sessions vs Service Tokens.
export const authenticateConsoleRequest = (
  request: Request,
  config: ConsoleBindingConfig,
  access: CloudflareAccessContext | undefined,
): Effect.Effect<ConsoleViewer, ConsoleAccessDeniedError> =>
  Effect.gen(function* () {
    if (config.mode === 'local-dev') {
      if (!isLoopbackHostname(new URL(request.url).hostname)) {
        return yield* Effect.fail(
          new ConsoleAccessDeniedError({
            reason: 'Local dev console is restricted to loopback hosts',
            status: HTTP_FORBIDDEN,
          }),
        )
      }
      return { email: 'local@dev', kind: 'person' }
    }

    if (Predicate.isNullish(access)) {
      return yield* Effect.fail(
        new ConsoleAccessDeniedError({ reason: 'Sign in through Cloudflare Access first', status: HTTP_UNAUTHORIZED }),
      )
    }

    if (access.aud !== config.aud) {
      return yield* Effect.fail(
        new ConsoleAccessDeniedError({
          reason: 'The Access token is for another application',
          status: HTTP_FORBIDDEN,
        }),
      )
    }

    const identity = yield* Effect.promise(async () => access.getIdentity())
    return yield* classifyAccessIdentity(identity)
  })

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
