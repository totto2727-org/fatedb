// FateDB instance Worker entrypoint.
// Re-exports the Durable Objects, helpers, and `InternalProxyEntrypoint` for account-local Service Bindings.
// Extends `FateDBService` with an Effect HTTP temporary Service-token-only write bridge on the default entrypoint.
import { Array, Effect, Layer } from 'effect'
import { HttpEffect, HttpRouter } from 'effect/http'
import FateDBService from 'fatedb/server'

import { isUnknownRecord } from './console-access.ts'
import { FateDBWorkerContext, WriteBridgeRoutes } from './write-bridge.ts'

export {
  CodemodeApi,
  ensureDevBootstrap,
  FateGraphControlDO,
  FatePartitionDO,
  FateProjectionDO,
  FateTelemetryDO,
  Graph,
} from 'fatedb/server'
export { FateIndexShardDO } from './index-shard-do.ts'
export { InternalProxyEntrypoint } from './internal-proxy-entrypoint.ts'

const hasServiceBindingProps = (props: unknown): boolean =>
  isUnknownRecord(props) && Array.isArrayNonEmpty(Object.keys(props))

/**
 * Temporary HTTP write bridge on top of `FateDBService`.
 *
 * Exposes `PUT /api/graphs/:id` and `POST /api/graphs/:id/transactions` under `clientId: "app"`
 * using Effect `HttpRouter` + `Schema` and Cloudflare Workers native `ctx.access`, while
 * keeping `console` read-only. Only Cloudflare Access service tokens (`viewer.kind === "service"`)
 * may call these write endpoints; human browser sessions (`viewer.kind === "person"`) are refused with 403.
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
    })

    const routes = WriteBridgeRoutes.pipe(
      // oxlint-disable-next-line rules/no-effect-provide -- Worker fetch composition root provides WorkerContext to HttpRouter.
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
