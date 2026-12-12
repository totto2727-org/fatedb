import { Effect, Layer } from 'effect'
import { HttpEffect, HttpRouter } from 'effect/http'
import FateDBService from 'fatedb/server'

import { FateDBWorkerContext, InternalProxyRoutes } from './write-bridge.ts'

/**
 * Service Binding entrypoint for account-local internal proxies (e.g. Cloudflare Gateway `auth-proxy`).
 *
 * Named `WorkerEntrypoint` classes are not publicly routable over HTTP; they are only reachable
 * through Cloudflare Service Bindings within the same account. Requests execute under `clientId: "app"`
 * without requiring a Cloudflare Access JWT.
 */
export class InternalProxyEntrypoint extends FateDBService {
  // oxlint-disable-next-line typescript/promise-function-async -- WorkerEntrypoint.fetch returns the WebHandler Promise directly.
  public override fetch(request: Request): Promise<Response> {
    const requestLayer = Layer.succeed(FateDBWorkerContext, {
      ctx: this.ctx,
      delegate: async (incoming) => super.fetch(incoming),
      env: this.env,
      rawRequest: request,
    })

    const routes = InternalProxyRoutes.pipe(
      // oxlint-disable-next-line rules/no-effect-provide -- Service Binding entrypoint provides WorkerContext to HttpRouter.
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
