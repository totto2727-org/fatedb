import { Context, Effect, Option, Predicate, Schema } from 'effect'
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http'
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

const GraphPathParamsSchema = Schema.Struct({
  id: Schema.String,
})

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

const withErrorBoundary = <R>(
  effect: Effect.Effect<HttpServerResponse.HttpServerResponse, WriteBridgeError, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, R> =>
  effect.pipe(Effect.catchTag('WriteBridgeError', (failure) => Effect.succeed(renderWriteBridgeError(failure))))

const buildAppConsoleEnv = (env: ServiceEnv, config: ConsoleBindingConfig): ServiceEnv => ({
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
    const url = new URL(rawRequest.url)
    const contentType = rawRequest.headers.get('content-type')
    const internalRequest = new Request(`http://localhost${url.pathname}${url.search}`, {
      body: rawRequest.body,
      ...(Predicate.isNullish(contentType) ? undefined : { headers: { 'content-type': contentType } }),
      method: 'PUT',
    })
    const response = yield* Effect.promise(async () =>
      new FateDBService(ctx, buildAppConsoleEnv(env, config)).fetch(internalRequest),
    )
    return HttpServerResponse.fromWeb(response)
  }),
)

const handleTransact = withErrorBoundary(
  Effect.gen(function* () {
    const { ctx, env } = yield* FateDBWorkerContext
    yield* authorizeWriteBridge

    const { id } = yield* HttpRouter.schemaPathParams(GraphPathParamsSchema).pipe(
      Effect.mapError((failure) =>
        jsonApiError({ kind: 'invalid', message: failure.message, status: HTTP_STATUS.BAD_REQUEST }),
      ),
    )
    const body = yield* HttpServerRequest.schemaBodyJson(TransactionBodySchema).pipe(
      Effect.mapError((failure) =>
        jsonApiError({ kind: 'invalid', message: failure.message, status: HTTP_STATUS.BAD_REQUEST }),
      ),
    )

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
    const graph = yield* Effect.promise(async () => appService.getGraph({ graphId: id }))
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
