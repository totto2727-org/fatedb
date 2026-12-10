import { ByteSize, Context, Effect, identity, Layer, Match, Predicate, Schema } from 'effect'
import { HttpIncomingMessage, HttpRouter, HttpServerError, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { parseFactDrafts } from 'fatedb'
import type { WriteFailure } from 'fatedb'
import FateDBService, { ensureDevBootstrap } from 'fatedb/server'
import type { GraphWriteOptions, ServiceEnv } from 'fatedb/server'

import { WRITE_BRIDGE_CLIENT_ID } from './config.ts'
import {
  authenticateConsoleRequest,
  isCrossSiteWrite,
  isLoopbackHostname,
  parseConsoleConfig,
} from './console-access.ts'
import type { ConsoleBindingConfig } from './console-access.ts'

const MAX_TRANSACTION_FACTS = 1000
const MAX_REQUEST_BYTES = 1_100_000

const HTTP_STATUS = {
  BAD_REQUEST: 400,
  CONFLICT: 409,
  FORBIDDEN: 403,
  METHOD_NOT_ALLOWED: 405,
  NOT_FOUND: 404,
  OK: 200,
  PAYLOAD_TOO_LARGE: 413,
  SERVICE_UNAVAILABLE: 503,
} as const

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

export const maxRequestBodySizeLayer = Layer.succeed(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_REQUEST_BYTES))

const plainTextResponse = (message: string, status: number): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.text(`${message}\n`, {
    headers: { 'cache-control': 'no-store' },
    status,
  })

const jsonResponse = (
  body: unknown,
  status: number,
  extraHeaders?: Record<string, string>,
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.jsonUnsafe(body, {
    headers: { 'cache-control': 'no-store', ...extraHeaders },
    status,
  })

const jsonProblem = (input: {
  allow?: string | undefined
  kind?: string | undefined
  message: string
  offset?: number | undefined
  path?: string | undefined
  retryAfter?: number | undefined
  status: number
}): HttpServerResponse.HttpServerResponse => {
  const extraHeaders: Record<string, string> = {
    ...(Predicate.isNotNullish(input.allow) ? { allow: input.allow } : undefined),
    ...(Predicate.isNotNullish(input.retryAfter) ? { 'retry-after': String(input.retryAfter) } : undefined),
  }
  return jsonResponse(
    {
      error: input.message,
      ...(Predicate.isNotNullish(input.kind) ? { kind: input.kind } : undefined),
      ...(Predicate.isNotNullish(input.path) ? { path: input.path } : undefined),
      ...(Predicate.isNotNullish(input.offset) ? { offset: input.offset } : undefined),
    },
    input.status,
    extraHeaders,
  )
}

const mapWriteFailure = (failure: WriteFailure): HttpServerResponse.HttpServerResponse => {
  switch (failure.kind) {
    case 'invalid': {
      return jsonProblem({
        kind: failure.kind,
        message: failure.message,
        offset: failure.offset,
        path: failure.path,
        status: HTTP_STATUS.BAD_REQUEST,
      })
    }
    case 'denied': {
      return jsonProblem({ kind: failure.kind, message: failure.message, status: HTTP_STATUS.FORBIDDEN })
    }
    case 'conflict': {
      return jsonProblem({ kind: failure.kind, message: failure.message, status: HTTP_STATUS.CONFLICT })
    }
    case 'too-large': {
      return jsonProblem({ kind: failure.kind, message: failure.message, status: HTTP_STATUS.PAYLOAD_TOO_LARGE })
    }
    case 'unavailable': {
      return jsonProblem({
        kind: failure.kind,
        message: failure.message,
        retryAfter: failure.retryAfter,
        status: HTTP_STATUS.SERVICE_UNAVAILABLE,
      })
    }
    default: {
      return failure satisfies never
    }
  }
}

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

const authorizeWriteBridge = Effect.gen(function* () {
  const { ctx, env, rawRequest } = yield* FateDBWorkerContext
  yield* Effect.promise(async () => ensureDevBootstrap(env))

  const config = parseConsoleConfig(env.CONSOLE)
  if (Predicate.isNullish(config)) {
    return yield* Effect.fail(plainTextResponse('Not found', HTTP_STATUS.NOT_FOUND))
  }

  const url = new URL(rawRequest.url)
  const hostAllowed = config.mode === 'local-dev' ? isLoopbackHostname(url.hostname) : url.hostname === config.hostname
  if (!hostAllowed) {
    return yield* Effect.fail(plainTextResponse('Not found', HTTP_STATUS.NOT_FOUND))
  }

  const viewer = yield* authenticateConsoleRequest(rawRequest, config, ctx.access).pipe(
    Effect.mapError((denied) => plainTextResponse(denied.reason, denied.status)),
  )

  if (config.mode === 'access' && viewer.kind !== 'service') {
    return yield* Effect.fail(
      plainTextResponse('HTTP writes require a Cloudflare Access service token', HTTP_STATUS.FORBIDDEN),
    )
  }

  if (isCrossSiteWrite(rawRequest)) {
    return yield* Effect.fail(plainTextResponse('Cross-site writes are refused', HTTP_STATUS.FORBIDDEN))
  }

  return config
})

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

const mapBodyDecodeFailure = (
  failure: HttpServerError.HttpServerError | Schema.SchemaError,
): HttpServerResponse.HttpServerResponse => {
  if (HttpServerError.isHttpServerError(failure)) {
    const isTooLarge = Match.value(failure.reason).pipe(
      Match.tag('RequestParseError', (reason) => reason.reason === 'BodyTooLarge'),
      Match.orElse(() => false),
    )
    if (isTooLarge) {
      return jsonProblem({
        kind: 'too-large',
        message: `request body exceeds the ${MAX_REQUEST_BYTES}-byte limit`,
        status: HTTP_STATUS.PAYLOAD_TOO_LARGE,
      })
    }
  }
  return jsonProblem({
    kind: 'invalid',
    message: failure.message,
    status: HTTP_STATUS.BAD_REQUEST,
  })
}

const decodeGraphIdParam = HttpRouter.schemaPathParams(GraphPathParamsSchema).pipe(
  Effect.mapError((failure) =>
    jsonProblem({ kind: 'invalid', message: failure.message, status: HTTP_STATUS.BAD_REQUEST }),
  ),
  Effect.flatMap(({ id }) =>
    Effect.try({
      catch: () =>
        jsonProblem({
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

const handleCreateGraph = Effect.gen(function* () {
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
    new FateDBService(ctx, buildAppLocalConsoleEnv(env, config)).fetch(internalRequest),
  )
  return HttpServerResponse.fromWeb(response)
}).pipe(Effect.match({ onFailure: identity, onSuccess: identity }))

const handleTransact = Effect.gen(function* () {
  const { ctx, env } = yield* FateDBWorkerContext
  yield* authorizeWriteBridge

  const graphId = yield* decodeGraphIdParam
  const body = yield* decodeTransactionBody

  if (body.facts.length > MAX_TRANSACTION_FACTS) {
    return yield* Effect.fail(
      jsonProblem({
        kind: 'too-large',
        message: `a transaction cannot exceed ${MAX_TRANSACTION_FACTS} facts`,
        status: HTTP_STATUS.PAYLOAD_TOO_LARGE,
      }),
    )
  }

  const parsedFacts = parseFactDrafts(body.facts)
  if (!parsedFacts.ok) {
    return yield* Effect.fail(
      jsonProblem({
        kind: 'invalid',
        message: parsedFacts.error.message,
        path: parsedFacts.error.path,
        status: HTTP_STATUS.BAD_REQUEST,
      }),
    )
  }

  const writeOptions: GraphWriteOptions = {
    ...(Predicate.isNotNullish(body.clientRequestToken) ? { clientRequestToken: body.clientRequestToken } : undefined),
    ...(Predicate.isNotNullish(body.readToken) ? { readToken: body.readToken } : undefined),
  }

  const appService = new FateDBService(createServiceContext(ctx, WRITE_BRIDGE_CLIENT_ID), env)
  const graph = yield* Effect.promise(async () => appService.getGraph({ graphId }))
  const result = yield* Effect.promise(async () => graph.transact([...parsedFacts.value], writeOptions))

  if (!result.ok) {
    return yield* Effect.fail(mapWriteFailure(result.error))
  }

  return jsonResponse(
    {
      readToken: result.value.readToken,
      replayed: result.value.replayed,
      txId: result.value.txId,
    },
    HTTP_STATUS.OK,
  )
}).pipe(Effect.match({ onFailure: identity, onSuccess: identity }))

const handleTransactionsMethodNotAllowed = Effect.gen(function* () {
  yield* authorizeWriteBridge
  return jsonProblem({
    allow: 'POST',
    message: 'POST only',
    status: HTTP_STATUS.METHOD_NOT_ALLOWED,
  })
}).pipe(Effect.match({ onFailure: identity, onSuccess: identity }))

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
