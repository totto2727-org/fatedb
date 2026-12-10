// FateDB instance Worker entrypoint.
// Re-exports the Durable Objects and helpers from `fatedb/server`, and extends
// `FateDBService` with an Effect HTTP (`HttpRouter` + `Schema`) temporary
// Service-token-only write bridge (`PUT /api/graphs/:id`, `POST /api/graphs/:id/transactions`)
// Executing as `app` while keeping `console` read-only until upstream FateDB adds
// HTTP write support (RFD0012 Open).
import { Array, Effect, Layer } from 'effect'
import { HttpEffect, HttpRouter } from 'effect/http'
import FateDBService from 'fatedb/server'

import { isUnknownRecord } from './console-access.ts'
import { FateDBWorkerContext, maxRequestBodySizeLayer, WriteBridgeRoutes } from './write-bridge.ts'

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

const hasServiceBindingProps = (props: unknown): boolean =>
  isUnknownRecord(props) && Array.isArrayNonEmpty(Object.keys(props))

/**
 * Temporary HTTP write bridge on top of `FateDBService`.
 *
 * Exposes `PUT /api/graphs/:id` and `POST /api/graphs/:id/transactions` under `clientId: "app"`
 * using Effect `HttpRouter` + `Schema` and Cloudflare Workers native `ctx.access`, while
 * keeping `console` read-only. In production `access` mode, only Cloudflare Access service tokens
 * (`viewer.kind === "service"`) may call these write endpoints; human browser sessions
 * (`viewer.kind === "person"`) are refused with 403.
 */
class FateDBWorker extends FateDBService {
  // oxlint-disable-next-line typescript/promise-function-async -- WorkerEntrypoint.fetch returns the WebHandler Promise directly.
  public override fetch(request: Request): Promise<Response> {
    if (hasServiceBindingProps(this.ctx.props)) {
      return super.fetch(request)
    }

    const requestLayer = Layer.succeed(FateDBWorkerContext, {
      ctx: this.ctx,
      delegate: async (incoming) => super.fetch(incoming),
      env: this.env,
      rawRequest: request,
    }).pipe(
      // oxlint-disable-next-line rules/no-effect-provide -- Worker fetch composition root merges MaxBodySize into FateDBWorkerContext.
      Layer.provideMerge(maxRequestBodySizeLayer),
    )

    const routes = WriteBridgeRoutes.pipe(
      // oxlint-disable-next-line rules/no-effect-provide -- Worker fetch composition root provides WorkerContext and MaxBodySize to HttpRouter.
      HttpRouter.provideRequest(requestLayer),
    )

    const handler = HttpEffect.toWebHandler(
      Effect.gen(function* () {
        const http = yield* HttpRouter.toHttpEffect(routes)
        return yield* http
      }),
    )

    return handler(request)
  }
}

// oxlint-disable-next-line import/no-default-export -- Cloudflare Workers require a default export entrypoint.
export default FateDBWorker
