import { ByteSize, Context, Effect, Layer, Match, Option, Predicate, Schema, String } from 'effect'
import { HttpIncomingMessage, HttpRouter, HttpServerError, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { parseFactDrafts } from 'fatedb'
import FateDBService, { ensureDevBootstrap } from 'fatedb/server'
import type { GraphWriteOptions, ServiceEnv } from 'fatedb/server'

import { WRITE_BRIDGE_CLIENT_ID } from './config.ts'
import { authenticateConsoleRequest, decodeConsoleConfig, isCrossSiteWrite } from './console-access.ts'
import type { ConsoleBindingConfig } from './console-access.ts'
import {
  fromWriteFailure,
  HTTP_STATUS,
  jsonApiError,
  plainTextError,
  renderWriteBridgeError,
} from './write-bridge-error.ts'
import type { WriteBridgeError } from './write-bridge-error.ts'

const MAX_TRANSACTION_FACTS = 1000
const MAX_REQUEST_BYTES = 1_100_000

const GraphPathParamsSchema = Schema.Struct({
  id: Schema.String,
})

const CreateGraphBodySchema = Schema.Struct({
  partitions: Schema.optional(Schema.Finite),
})
const decodeCreateGraphJson = Schema.decodeEffect(Schema.fromJsonString(CreateGraphBodySchema))

const TransactionBodySchema = Schema.Struct({
  clientRequestToken: Schema.optional(Schema.String),
  facts: Schema.Array(Schema.Unknown),
  readToken: Schema.optional(Schema.String),
})

export interface FateDBWorkerContextShape {
  ctx: ExecutionContext
  delegate: (request: Request) => Promise<Response>
  env: ServiceEnv
  rawRequest: Request
}

export class FateDBWorkerContext extends Context.Service<FateDBWorkerContext, FateDBWorkerContextShape>()(
  'fatedb/WorkerContext',
) {}

export const maxRequestBodySizeLayer = Layer.succeed(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_REQUEST_BYTES))

const createServiceContext = (ctx: ExecutionContext, clientId: string): ExecutionContext =>
  new Proxy(ctx, {
    get(target, property, receiver): unknown {
      if (property === 'props') {
        return { clientId }
      }
      const value: unknown = Reflect.get(target, property, receiver)
      if (Predicate.isFunction(value)) {
        return (...args: unknown[]): unknown => Reflect.apply(value, target, args)
      }
      return value
    },
  })

const authorizeWriteBridge: Effect.Effect<ConsoleBindingConfig, WriteBridgeError, FateDBWorkerContext> = Effect.gen(
  function* () {
    const { ctx, env, rawRequest } = yield* FateDBWorkerContext
    yield* Effect.promise(async () => ensureDevBootstrap(env))

    const configOption = decodeConsoleConfig(env.CONSOLE)
    if (Option.isNone(configOption)) {
      return yield* Effect.fail(plainTextError(HTTP_STATUS.NOT_FOUND, 'Not found'))
    }
    const config = configOption.value

    if (new URL(rawRequest.url).hostname !== config.hostname) {
      return yield* Effect.fail(plainTextError(HTTP_STATUS.NOT_FOUND, 'Not found'))
    }

    const viewer = yield* authenticateConsoleRequest(config, ctx.access).pipe(
      Effect.mapError((denied) => plainTextError(denied.status, denied.reason)),
    )

    if (viewer.kind !== 'service') {
      return yield* Effect.fail(
        plainTextError(HTTP_STATUS.FORBIDDEN, 'HTTP writes require a Cloudflare Access service token'),
      )
    }

    if (isCrossSiteWrite(rawRequest)) {
      return yield* Effect.fail(plainTextError(HTTP_STATUS.FORBIDDEN, 'Cross-site writes are refused'))
    }

    return config
  },
)

const mapBodyDecodeFailure = (failure: HttpServerError.HttpServerError | Schema.SchemaError): WriteBridgeError => {
  if (HttpServerError.isHttpServerError(failure)) {
    const isTooLarge = Match.value(failure.reason).pipe(
      Match.tag('RequestParseError', (reason) => reason.reason === 'BodyTooLarge'),
      Match.orElse(() => false),
    )
    if (isTooLarge) {
      return jsonApiError({
        kind: 'too-large',
        message: `request body exceeds the ${MAX_REQUEST_BYTES}-byte limit`,
        status: HTTP_STATUS.PAYLOAD_TOO_LARGE,
      })
    }
  }
  return jsonApiError({
    kind: 'invalid',
    message: failure.message,
    status: HTTP_STATUS.BAD_REQUEST,
  })
}

const decodeGraphIdParam = HttpRouter.schemaPathParams(GraphPathParamsSchema).pipe(
  Effect.mapError((failure) =>
    jsonApiError({ kind: 'invalid', message: failure.message, status: HTTP_STATUS.BAD_REQUEST }),
  ),
  Effect.flatMap(({ id }) =>
    Effect.try({
      catch: () =>
        jsonApiError({
          kind: 'invalid',
          message: 'the path is not valid percent-encoding',
          status: HTTP_STATUS.BAD_REQUEST,
        }),
      try: () => decodeURIComponent(id),
    }),
  ),
)

const decodeTransactionBody = HttpServerRequest.schemaBodyJson(TransactionBodySchema).pipe(
  Effect.mapError(mapBodyDecodeFailure),
)

const decodeOptionalCreateGraphBody = HttpServerRequest.HttpServerRequest.pipe(
  Effect.flatMap((request) => request.text),
  Effect.mapError(mapBodyDecodeFailure),
  Effect.flatMap((text) => {
    const trimmed = text.trim()
    if (String.isEmpty(trimmed)) {
      return Effect.succeed({ partitions: undefined })
    }
    return decodeCreateGraphJson(trimmed).pipe(Effect.mapError(mapBodyDecodeFailure))
  }),
)

const withErrorBoundary = <R>(
  effect: Effect.Effect<HttpServerResponse.HttpServerResponse, WriteBridgeError, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, R> =>
  effect.pipe(Effect.catchTag('WriteBridgeError', (failure) => Effect.succeed(renderWriteBridgeError(failure))))

const buildAppLocalConsoleEnv = (env: ServiceEnv, config: ConsoleBindingConfig): ServiceEnv => ({
  ...env,
  CONSOLE: {
    bucket: config.bucket,
    clientId: WRITE_BRIDGE_CLIENT_ID,
    hostname: 'localhost',
    mode: 'local-dev',
    name: config.name,
  },
})

const handleCreateGraph = withErrorBoundary(
  Effect.gen(function* () {
    const { ctx, env, rawRequest } = yield* FateDBWorkerContext
    const config = yield* authorizeWriteBridge
    const body = yield* decodeOptionalCreateGraphBody
    const url = new URL(rawRequest.url)
    const internalRequest = new Request(`http://localhost${url.pathname}${url.search}`, {
      body: JSON.stringify(Predicate.isNullish(body.partitions) ? undefined : { partitions: body.partitions }),
      headers: { 'content-type': 'application/json' },
      method: 'PUT',
    })
    const response = yield* Effect.promise(async () =>
      new FateDBService(ctx, buildAppLocalConsoleEnv(env, config)).fetch(internalRequest),
    )
    return HttpServerResponse.fromWeb(response)
  }),
)

const handleTransact = withErrorBoundary(
  Effect.gen(function* () {
    const { ctx, env } = yield* FateDBWorkerContext
    yield* authorizeWriteBridge

    const graphId = yield* decodeGraphIdParam
    const body = yield* decodeTransactionBody

    if (body.facts.length > MAX_TRANSACTION_FACTS) {
      return yield* Effect.fail(
        jsonApiError({
          kind: 'too-large',
          message: `a transaction cannot exceed ${MAX_TRANSACTION_FACTS} facts`,
          status: HTTP_STATUS.PAYLOAD_TOO_LARGE,
        }),
      )
    }

    const parsedFacts = parseFactDrafts(body.facts)
    if (!parsedFacts.ok) {
      return yield* Effect.fail(
        jsonApiError({
          kind: 'invalid',
          message: parsedFacts.error.message,
          path: parsedFacts.error.path,
          status: HTTP_STATUS.BAD_REQUEST,
        }),
      )
    }

    const writeOptions: GraphWriteOptions = {
      ...(Predicate.isNotNullish(body.clientRequestToken)
        ? { clientRequestToken: body.clientRequestToken }
        : undefined),
      ...(Predicate.isNotNullish(body.readToken) ? { readToken: body.readToken } : undefined),
    }

    const appService = new FateDBService(createServiceContext(ctx, WRITE_BRIDGE_CLIENT_ID), env)
    const graph = yield* Effect.promise(async () => appService.getGraph({ graphId }))
    const result = yield* Effect.promise(async () => graph.transact([...parsedFacts.value], writeOptions))

    if (!result.ok) {
      return yield* Effect.fail(fromWriteFailure(result.error))
    }

    return HttpServerResponse.jsonUnsafe(
      {
        readToken: result.value.readToken,
        replayed: result.value.replayed,
        txId: result.value.txId,
      },
      { headers: { 'cache-control': 'no-store' }, status: HTTP_STATUS.OK },
    )
  }),
)

const handleTransactionsMethodNotAllowed = withErrorBoundary(
  Effect.gen(function* () {
    yield* authorizeWriteBridge
    return yield* Effect.fail(
      jsonApiError({ allow: 'POST', message: 'POST only', status: HTTP_STATUS.METHOD_NOT_ALLOWED }),
    )
  }),
)

const handleFallbackToSuper = Effect.gen(function* () {
  const { delegate, rawRequest } = yield* FateDBWorkerContext
  const response = yield* Effect.promise(async () => delegate(rawRequest))
  return HttpServerResponse.fromWeb(response)
})

export const WriteBridgeRoutes = HttpRouter.addAll([
  HttpRouter.route('PUT', '/api/graphs/:id', handleCreateGraph),
  HttpRouter.route('POST', '/api/graphs/:id/transactions', handleTransact),
  HttpRouter.route('GET', '/api/graphs/:id/transactions', handleTransactionsMethodNotAllowed),
  HttpRouter.route('PUT', '/api/graphs/:id/transactions', handleTransactionsMethodNotAllowed),
  HttpRouter.route('PATCH', '/api/graphs/:id/transactions', handleTransactionsMethodNotAllowed),
  HttpRouter.route('DELETE', '/api/graphs/:id/transactions', handleTransactionsMethodNotAllowed),
  HttpRouter.route('OPTIONS', '/api/graphs/:id/transactions', handleTransactionsMethodNotAllowed),
  HttpRouter.route('*', '*', handleFallbackToSuper),
])
