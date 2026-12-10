import { Data, Effect, Option, Predicate, Schema } from 'effect'

const HTTP_UNAUTHORIZED = 401
const HTTP_FORBIDDEN = 403

const NonEmptyString = Schema.String.check(Schema.isNonEmpty())
const HostnameSchema = Schema.String.check(
  Schema.isPattern(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u),
)
const TeamDomainSchema = Schema.String.check(Schema.isPattern(/^[a-z0-9-]+\.cloudflareaccess\.com$/u))
const AudSchema = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))

export const ConsoleBindingConfigSchema = Schema.Struct({
  aud: AudSchema,
  bucket: Schema.String,
  clientId: Schema.String,
  hostname: HostnameSchema,
  name: Schema.String,
  teamDomain: TeamDomainSchema,
})

export type ConsoleBindingConfig = typeof ConsoleBindingConfigSchema.Type

const PersonIdentitySchema = Schema.Union([
  Schema.Struct({ email: NonEmptyString }),
  Schema.Struct({ user_uuid: NonEmptyString }),
])

const ServiceTokenIdentitySchema = Schema.Union([
  Schema.Struct({ service_token_id: NonEmptyString }),
  Schema.Struct({ common_name: NonEmptyString }),
  Schema.Struct({ service_token_status: Schema.Literal(true) }),
])

const decodePersonIdentity = Schema.decodeUnknownOption(PersonIdentitySchema)
const decodeServiceTokenIdentity = Schema.decodeUnknownOption(ServiceTokenIdentitySchema)

export const isUnknownRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown))
export const decodeConsoleConfig = Schema.decodeUnknownOption(ConsoleBindingConfigSchema)

export type ConsoleViewer =
  | Readonly<{ email: string; kind: 'person' }>
  | Readonly<{ clientId: string; kind: 'service' }>

export class ConsoleAccessDeniedError extends Data.TaggedError('ConsoleAccessDeniedError')<{
  reason: string
  status: typeof HTTP_UNAUTHORIZED | typeof HTTP_FORBIDDEN
}> {}

const extractServiceClientId = (identity: typeof ServiceTokenIdentitySchema.Type): string => {
  if ('service_token_id' in identity) {
    return identity.service_token_id
  }
  if ('common_name' in identity) {
    return identity.common_name
  }
  return 'service-token'
}

const classifyAccessIdentity = (
  identity: CloudflareAccessIdentity | undefined,
): Effect.Effect<ConsoleViewer, ConsoleAccessDeniedError> => {
  if (Predicate.isNullish(identity)) {
    // Service Auth (`non_identity`) requests authenticated by Cloudflare Access populate
    // `ctx.access.aud` without a user identity from `getIdentity()`.
    return Effect.succeed({ clientId: 'service-token', kind: 'service' })
  }

  const person = decodePersonIdentity(identity)
  if (Option.isSome(person)) {
    const label = 'email' in person.value ? person.value.email.toLowerCase() : person.value.user_uuid
    return Effect.succeed({ email: label, kind: 'person' })
  }

  const service = decodeServiceTokenIdentity(identity)
  if (Option.isSome(service)) {
    return Effect.succeed({ clientId: extractServiceClientId(service.value), kind: 'service' })
  }

  return Effect.fail(
    new ConsoleAccessDeniedError({ reason: 'The Access identity names no one', status: HTTP_FORBIDDEN }),
  )
}

// Verifies a request using Cloudflare Workers native `ctx.access`. Rejects requests without
// `ctx.access` (401) or with a mismatched Access application AUD (403), and classifies human
// Sessions vs Service Tokens.
export const authenticateConsoleRequest = (
  config: ConsoleBindingConfig,
  access: CloudflareAccessContext | undefined,
): Effect.Effect<ConsoleViewer, ConsoleAccessDeniedError> =>
  Effect.gen(function* () {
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
