import { Data, Match, Predicate } from 'effect'
import { HttpServerResponse } from 'effect/http'
import type { WriteFailure } from 'fatedb'

export const HTTP_STATUS = {
  BAD_REQUEST: 400,
  CONFLICT: 409,
  FORBIDDEN: 403,
  METHOD_NOT_ALLOWED: 405,
  NOT_FOUND: 404,
  OK: 200,
  PAYLOAD_TOO_LARGE: 413,
  SERVICE_UNAVAILABLE: 503,
} as const

export class WriteBridgeError extends Data.TaggedError('WriteBridgeError')<{
  allow?: string | undefined
  format: 'json' | 'text'
  kind?: string | undefined
  message: string
  offset?: number | undefined
  path?: string | undefined
  retryAfter?: number | undefined
  status: number
}> {}

export const plainTextError = (status: number, message: string): WriteBridgeError =>
  new WriteBridgeError({ format: 'text', message, status })

export const jsonApiError = (input: {
  allow?: string | undefined
  kind?: string | undefined
  message: string
  offset?: number | undefined
  path?: string | undefined
  retryAfter?: number | undefined
  status: number
}): WriteBridgeError => new WriteBridgeError({ format: 'json', ...input })

export const fromWriteFailure = (failure: WriteFailure): WriteBridgeError =>
  Match.value(failure).pipe(
    Match.when({ kind: 'invalid' }, (invalid) =>
      jsonApiError({
        kind: invalid.kind,
        message: invalid.message,
        offset: invalid.offset,
        path: invalid.path,
        status: HTTP_STATUS.BAD_REQUEST,
      }),
    ),
    Match.when({ kind: 'denied' }, (denied) =>
      jsonApiError({ kind: denied.kind, message: denied.message, status: HTTP_STATUS.FORBIDDEN }),
    ),
    Match.when({ kind: 'conflict' }, (conflict) =>
      jsonApiError({ kind: conflict.kind, message: conflict.message, status: HTTP_STATUS.CONFLICT }),
    ),
    Match.when({ kind: 'too-large' }, (tooLarge) =>
      jsonApiError({ kind: tooLarge.kind, message: tooLarge.message, status: HTTP_STATUS.PAYLOAD_TOO_LARGE }),
    ),
    Match.when({ kind: 'unavailable' }, (unavailable) =>
      jsonApiError({
        kind: unavailable.kind,
        message: unavailable.message,
        retryAfter: unavailable.retryAfter,
        status: HTTP_STATUS.SERVICE_UNAVAILABLE,
      }),
    ),
    Match.exhaustive,
  )

export const renderWriteBridgeError = (error: WriteBridgeError): HttpServerResponse.HttpServerResponse => {
  if (error.format === 'text') {
    return HttpServerResponse.text(`${error.message}\n`, {
      headers: { 'cache-control': 'no-store' },
      status: error.status,
    })
  }
  const extraHeaders: Record<string, string> = {
    ...(Predicate.isNotNullish(error.allow) ? { allow: error.allow } : undefined),
    ...(Predicate.isNotNullish(error.retryAfter) ? { 'retry-after': String(error.retryAfter) } : undefined),
  }
  return HttpServerResponse.jsonUnsafe(
    {
      error: error.message,
      ...(Predicate.isNotNullish(error.kind) ? { kind: error.kind } : undefined),
      ...(Predicate.isNotNullish(error.path) ? { path: error.path } : undefined),
      ...(Predicate.isNotNullish(error.offset) ? { offset: error.offset } : undefined),
    },
    {
      headers: { 'cache-control': 'no-store', ...extraHeaders },
      status: error.status,
    },
  )
}
