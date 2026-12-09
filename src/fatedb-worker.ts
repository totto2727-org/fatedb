// FateDB instance Worker entrypoint.
// Re-exports the Durable Objects and helpers from `fatedb/server`, and extends
// `FateDBService` with a temporary HTTP write bridge (`POST /api/graphs/:id/transactions`)
// Until upstream FateDB adds HTTP write support (RFD0012 Open).
import { Array, Predicate } from 'effect'
import { parseFactDrafts } from 'fatedb'
import type { FactDraft, WriteFailure } from 'fatedb'
import FateDBService, { ensureDevBootstrap } from 'fatedb/server'
import type { GraphWriteOptions } from 'fatedb/server'

import {
  authenticateConsoleRequest,
  isCrossSiteWrite,
  isLoopbackHostname,
  isUnknownRecord,
  parseConsoleConfig,
} from './console-access.ts'

export {
  CodemodeApi,
  ensureDevBootstrap,
  FateGraphControlDO,
  FateIndexShardDO,
  FatePartitionDO,
  FateProjectionDO,
  FateTelemetryDO,
  Graph,
} from 'fatedb/server'

const TRANSACTIONS_ROUTE = /^\/api\/graphs\/(?<graphId>[^/]+)\/transactions$/u
const MAX_TRANSACTION_FACTS = 1000
const MAX_REQUEST_BYTES = 1_100_000
const INITIAL_BYTE_COUNT = 0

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

interface TransactionBodyPayload {
  clientRequestToken?: string | undefined
  facts: FactDraft[]
  readToken?: string | undefined
}

interface StreamReadState {
  decoder: TextDecoder
  reader: ReadableStreamDefaultReader<unknown>
  size: number
  text: string
}

type BodyParseResult =
  | Readonly<{ ok: true; value: Record<string, unknown> }>
  | Readonly<{
      kind: 'invalid' | 'too-large'
      message: string
      ok: false
      status: typeof HTTP_STATUS.BAD_REQUEST | typeof HTTP_STATUS.PAYLOAD_TOO_LARGE
    }>

type TransactionPayloadResult =
  | Readonly<{ ok: true; value: TransactionBodyPayload }>
  | Readonly<{ ok: false; response: Response }>

const plainText = (text: string, status: number): Response =>
  new Response(`${text}\n`, {
    headers: {
      'cache-control': 'no-store',
      'content-type': 'text/plain; charset=utf-8',
    },
    status,
  })

const jsonError = (
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Readonly<Record<string, string>>,
): Response =>
  Response.json(body, {
    headers: {
      'cache-control': 'no-store',
      ...extraHeaders,
    },
    status,
  })

const readStreamWithLimit = async (
  state: StreamReadState,
): Promise<Readonly<{ ok: true; text: string }> | Readonly<{ ok: false }>> => {
  const chunk = await state.reader.read()
  if (chunk.done) {
    return { ok: true, text: state.text + state.decoder.decode() }
  }
  const bytes = chunk.value instanceof Uint8Array ? chunk.value : new Uint8Array()
  const nextSize = state.size + bytes.byteLength
  if (nextSize > MAX_REQUEST_BYTES) {
    await state.reader.cancel()
    return { ok: false }
  }
  return readStreamWithLimit({
    decoder: state.decoder,
    reader: state.reader,
    size: nextSize,
    text: state.text + state.decoder.decode(bytes, { stream: true }),
  })
}

const parseJsonObject = (text: string): BodyParseResult => {
  try {
    const parsed: unknown = JSON.parse(text)
    if (!isUnknownRecord(parsed)) {
      return {
        kind: 'invalid',
        message: 'request body must be a JSON object',
        ok: false,
        status: HTTP_STATUS.BAD_REQUEST,
      }
    }
    return { ok: true, value: parsed }
  } catch {
    return {
      kind: 'invalid',
      message: 'request body must be valid JSON',
      ok: false,
      status: HTTP_STATUS.BAD_REQUEST,
    }
  }
}

const readJsonObjectBody = async (request: Request): Promise<BodyParseResult> => {
  if (Predicate.isNullish(request.body)) {
    return {
      kind: 'invalid',
      message: 'request body is required',
      ok: false,
      status: HTTP_STATUS.BAD_REQUEST,
    }
  }

  const reader: ReadableStreamDefaultReader<unknown> = request.body.getReader()
  try {
    const streamed = await readStreamWithLimit({
      decoder: new TextDecoder(),
      reader,
      size: INITIAL_BYTE_COUNT,
      text: '',
    })
    if (!streamed.ok) {
      return {
        kind: 'too-large',
        message: `request body exceeds the ${MAX_REQUEST_BYTES}-byte limit`,
        ok: false,
        status: HTTP_STATUS.PAYLOAD_TOO_LARGE,
      }
    }
    return parseJsonObject(streamed.text)
  } catch {
    return {
      kind: 'invalid',
      message: 'could not read the request body',
      ok: false,
      status: HTTP_STATUS.BAD_REQUEST,
    }
  } finally {
    reader.releaseLock()
  }
}

const parseTransactionPayload = (body: Record<string, unknown>): TransactionPayloadResult => {
  const { clientRequestToken, facts, readToken } = body

  if (!Array.isArray(facts)) {
    return {
      ok: false,
      response: jsonError(HTTP_STATUS.BAD_REQUEST, {
        error: 'facts must be an array',
        kind: 'invalid',
        path: 'facts',
      }),
    }
  }

  if (facts.length > MAX_TRANSACTION_FACTS) {
    return {
      ok: false,
      response: jsonError(HTTP_STATUS.PAYLOAD_TOO_LARGE, {
        error: `a transaction cannot exceed ${MAX_TRANSACTION_FACTS} facts`,
        kind: 'too-large',
      }),
    }
  }

  const parsedFacts = parseFactDrafts(facts)
  if (!parsedFacts.ok) {
    return {
      ok: false,
      response: jsonError(HTTP_STATUS.BAD_REQUEST, {
        error: parsedFacts.error.message,
        kind: 'invalid',
        path: parsedFacts.error.path,
      }),
    }
  }

  if (Predicate.isNotNullish(clientRequestToken) && !Predicate.isString(clientRequestToken)) {
    return {
      ok: false,
      response: jsonError(HTTP_STATUS.BAD_REQUEST, {
        error: 'expected a non-empty client request token',
        kind: 'invalid',
        path: 'clientRequestToken',
      }),
    }
  }

  if (Predicate.isNotNullish(readToken) && !Predicate.isString(readToken)) {
    return {
      ok: false,
      response: jsonError(HTTP_STATUS.BAD_REQUEST, {
        error: 'expected a read token from an earlier answer',
        kind: 'invalid',
        path: 'readToken',
      }),
    }
  }

  return {
    ok: true,
    value: {
      clientRequestToken: Predicate.isString(clientRequestToken) ? clientRequestToken : undefined,
      facts: [...parsedFacts.value],
      readToken: Predicate.isString(readToken) ? readToken : undefined,
    },
  }
}

const buildWriteOptions = (payload: TransactionBodyPayload): GraphWriteOptions => ({
  ...(Predicate.isNotNullish(payload.clientRequestToken)
    ? { clientRequestToken: payload.clientRequestToken }
    : undefined),
  ...(Predicate.isNotNullish(payload.readToken) ? { readToken: payload.readToken } : undefined),
})

const invalidFailureBody = (failure: Extract<WriteFailure, { kind: 'invalid' }>): Record<string, unknown> => ({
  error: failure.message,
  kind: failure.kind,
  ...(Predicate.isNotNullish(failure.path) ? { path: failure.path } : undefined),
  ...(Predicate.isNotNullish(failure.offset) ? { offset: failure.offset } : undefined),
})

const failureToResponse = (failure: WriteFailure): Response => {
  switch (failure.kind) {
    case 'invalid': {
      return jsonError(HTTP_STATUS.BAD_REQUEST, invalidFailureBody(failure))
    }
    case 'denied': {
      return jsonError(HTTP_STATUS.FORBIDDEN, { error: failure.message, kind: failure.kind })
    }
    case 'conflict': {
      return jsonError(HTTP_STATUS.CONFLICT, { error: failure.message, kind: failure.kind })
    }
    case 'too-large': {
      return jsonError(HTTP_STATUS.PAYLOAD_TOO_LARGE, { error: failure.message, kind: failure.kind })
    }
    case 'unavailable': {
      return jsonError(
        HTTP_STATUS.SERVICE_UNAVAILABLE,
        { error: failure.message, kind: failure.kind },
        Predicate.isNullish(failure.retryAfter) ? undefined : { 'retry-after': String(failure.retryAfter) },
      )
    }
    default: {
      return failure satisfies never
    }
  }
}

const hasServiceBindingProps = (props: unknown): boolean =>
  isUnknownRecord(props) && Array.isArrayNonEmpty(Object.keys(props))

const decodeGraphId = (rawGraphId: string): string | undefined => {
  try {
    return decodeURIComponent(rawGraphId)
  } catch {
    return undefined
  }
}

const createConsoleServiceContext = (ctx: ExecutionContext, clientId: string): ExecutionContext =>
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

/**
 * Temporary HTTP write bridge on top of `FateDBService`.
 *
 * Exposes `POST /api/graphs/:id/transactions` behind the same Cloudflare Access JWT,
 * hostname, and cross-site write protections as the FateDB console until upstream
 * FateDB (RFD0012 Open) provides a first-class HTTP write API or a dedicated app Worker
 * is split out.
 */
class FateDBWorker extends FateDBService {
  async #handleTransactionsRoute(request: Request, url: URL, rawGraphId: string): Promise<Response> {
    await ensureDevBootstrap(this.env)

    const config = parseConsoleConfig(this.env.CONSOLE)
    if (Predicate.isNullish(config)) {
      return plainText('Not found', HTTP_STATUS.NOT_FOUND)
    }

    const hostAllowed =
      config.mode === 'local-dev' ? isLoopbackHostname(url.hostname) : url.hostname === config.hostname
    if (!hostAllowed) {
      return plainText('Not found', HTTP_STATUS.NOT_FOUND)
    }

    const viewer = await authenticateConsoleRequest(request, config)
    if (viewer.kind === 'refusal') {
      return plainText(viewer.reason, viewer.status)
    }

    if (isCrossSiteWrite(request)) {
      return plainText('Cross-site writes are refused', HTTP_STATUS.FORBIDDEN)
    }

    if (request.method !== 'POST') {
      return jsonError(HTTP_STATUS.METHOD_NOT_ALLOWED, { error: 'POST only' }, { allow: 'POST' })
    }

    return this.#executeTransaction(request, rawGraphId, config.clientId)
  }

  async #executeTransaction(request: Request, rawGraphId: string, clientId: string): Promise<Response> {
    const graphId = decodeGraphId(rawGraphId)
    if (Predicate.isNullish(graphId)) {
      return jsonError(HTTP_STATUS.BAD_REQUEST, {
        error: 'the path is not valid percent-encoding',
        kind: 'invalid',
      })
    }

    const parsedBody = await readJsonObjectBody(request)
    if (!parsedBody.ok) {
      return jsonError(parsedBody.status, { error: parsedBody.message, kind: parsedBody.kind })
    }

    const payload = parseTransactionPayload(parsedBody.value)
    if (!payload.ok) {
      return payload.response
    }

    const consoleService = new FateDBService(createConsoleServiceContext(this.ctx, clientId), this.env)
    const graph = await consoleService.getGraph({ graphId })
    const result = await graph.transact(payload.value.facts, buildWriteOptions(payload.value))

    if (!result.ok) {
      return failureToResponse(result.error)
    }

    return Response.json(
      {
        readToken: result.value.readToken,
        replayed: result.value.replayed,
        txId: result.value.txId,
      },
      { headers: { 'cache-control': 'no-store' }, status: HTTP_STATUS.OK },
    )
  }

  public override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const match = TRANSACTIONS_ROUTE.exec(url.pathname)
    const rawGraphId = match?.groups?.['graphId']

    if (Predicate.isNullish(match) || Predicate.isNullish(rawGraphId) || hasServiceBindingProps(this.ctx.props)) {
      return super.fetch(request)
    }

    return this.#handleTransactionsRoute(request, url, rawGraphId)
  }
}

// oxlint-disable-next-line import/no-default-export -- Cloudflare Workers require a default export entrypoint.
export default FateDBWorker
