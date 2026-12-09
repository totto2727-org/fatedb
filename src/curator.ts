import { WorkerEntrypoint } from 'cloudflare:workers'
import { Effect } from 'effect'
import type { ProjectionDelivery, ProjectionSink } from 'fatedb'

import { curateProjectionBatch } from './curator-plan.ts'

// Worker RPC sink entrypoint implementing FateDB's `ProjectionSink` contract.
export class KnowledgeCurator extends WorkerEntrypoint implements ProjectionSink {
  // oxlint-disable-next-line eslint/class-methods-use-this -- Cloudflare Workers RPC requires an instance method on WorkerEntrypoint.
  public async onProjectionBatch(batch: ProjectionDelivery): Promise<void> {
    // oxlint-disable-next-line rules/no-effect-runtime-run -- WorkerEntrypoint RPC handler is the top-level workflow boundary.
    await Effect.runPromise(curateProjectionBatch(batch))
  }
}
