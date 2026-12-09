import { Effect, Predicate, Schema } from 'effect'
import type { ProjectionDelivery } from 'fatedb'

const ProjectionDeliveryReasonSchema = Schema.Literals(['live', 'backfill', 'replay'])

export const CurationTaskSchema = Schema.Struct({
  deliveryId: Schema.String,
  entityId: Schema.String,
  graph: Schema.String,
  projection: Schema.String,
  reason: ProjectionDeliveryReasonSchema,
  watermark: Schema.Number,
})

export type CurationTask = typeof CurationTaskSchema.Type

export const CurationBatchSummarySchema = Schema.Struct({
  deliveryId: Schema.String,
  entityCount: Schema.Number,
  graph: Schema.String,
  projection: Schema.String,
  reason: ProjectionDeliveryReasonSchema,
  tasks: Schema.Array(CurationTaskSchema),
  watermark: Schema.Number,
})

export type CurationBatchSummary = typeof CurationBatchSummarySchema.Type

// Deduplicates entity IDs from a FateDB projection delivery into explicit curation tasks.
export const planCurationTasks = (batch: ProjectionDelivery): CurationBatchSummary => {
  const uniqueEntities = [...new Set(batch.entities)]
  const tasks: CurationTask[] = uniqueEntities.map((entityId) => ({
    deliveryId: batch.deliveryId,
    entityId,
    graph: batch.graph,
    projection: batch.projection,
    reason: batch.reason,
    watermark: batch.watermark,
  }))

  return {
    deliveryId: batch.deliveryId,
    entityCount: tasks.length,
    graph: batch.graph,
    projection: batch.projection,
    reason: batch.reason,
    tasks,
    watermark: batch.watermark,
  }
}

// Effect pipeline executed for each FateDB projection delivery.
export const curateProjectionBatch = <E = never, R = never>(
  batch: ProjectionDelivery,
  onTask?: (task: CurationTask) => Effect.Effect<void, E, R>,
): Effect.Effect<CurationBatchSummary, E, R> =>
  Effect.gen(function* () {
    const summary = planCurationTasks(batch)
    if (!Predicate.isNullish(onTask)) {
      yield* Effect.forEach(summary.tasks, onTask, { discard: true })
    }
    return summary
  })
