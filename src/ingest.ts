import { Effect, Predicate, Schema } from 'effect'
import { parseFactDrafts, SCHEMA } from 'fatedb'
import type {
  FactDraft,
  FactInput,
  GraphClient,
  NonEmptyReadonlyArray,
  QueryAnswer,
  QueryOptions,
  TransactionOptions,
  TransactionReceipt,
} from 'fatedb'

import { FateDBOperationError } from './fatedb-error.ts'
import { IngestValidationError } from './ingest-error.ts'
import { KNOWLEDGE_ENTITY_KINDS, KNOWLEDGE_FIELDS } from './schema.ts'

export const SimpleNoteInputSchema = Schema.Struct({
  content: Schema.String,
  entityId: Schema.String,
  kind: Schema.optional(Schema.String),
  recordedAt: Schema.optional(Schema.String),
  relatedTo: Schema.optional(Schema.Array(Schema.String)),
  source: Schema.String,
  sourceUrl: Schema.optional(Schema.String),
  tags: Schema.optional(Schema.Array(Schema.String)),
  title: Schema.optional(Schema.String),
})

export type SimpleNoteInput = typeof SimpleNoteInputSchema.Type

// Converts a simple note payload into validated FateDB fact drafts without premature decomposition.
export const buildSimpleNoteFacts = (
  input: SimpleNoteInput,
): Effect.Effect<NonEmptyReadonlyArray<FactDraft>, IngestValidationError> => {
  const baseDrafts: FactInput[] = [
    {
      entity: input.entityId,
      field: SCHEMA.type,
      source: input.source,
      value: { type: 'reference', value: input.kind ?? KNOWLEDGE_ENTITY_KINDS.note },
    },
    {
      entity: input.entityId,
      field: KNOWLEDGE_FIELDS.content,
      source: input.source,
      value: { type: 'text', value: input.content },
    },
  ]

  const optionalScalarDrafts: FactInput[] = [
    ...(Predicate.isNullish(input.title)
      ? []
      : [
          {
            entity: input.entityId,
            field: KNOWLEDGE_FIELDS.title,
            source: input.source,
            value: { type: 'text' as const, value: input.title },
          },
        ]),
    ...(Predicate.isNullish(input.sourceUrl)
      ? []
      : [
          {
            entity: input.entityId,
            field: KNOWLEDGE_FIELDS.sourceUrl,
            source: input.source,
            value: { type: 'text' as const, value: input.sourceUrl },
          },
        ]),
    ...(Predicate.isNullish(input.recordedAt)
      ? []
      : [
          {
            entity: input.entityId,
            field: KNOWLEDGE_FIELDS.recordedAt,
            source: input.source,
            value: { type: 'date_time' as const, value: input.recordedAt },
          },
        ]),
  ]

  const tagDrafts: FactInput[] = (input.tags ?? []).map((tag) => ({
    entity: input.entityId,
    field: KNOWLEDGE_FIELDS.tag,
    source: input.source,
    value: { type: 'text', value: tag },
  }))

  const relatedDrafts: FactInput[] = (input.relatedTo ?? []).map((targetEntity) => ({
    entity: input.entityId,
    field: KNOWLEDGE_FIELDS.relatedTo,
    source: input.source,
    value: { type: 'reference', value: targetEntity },
  }))

  const parsed = parseFactDrafts([...baseDrafts, ...optionalScalarDrafts, ...tagDrafts, ...relatedDrafts])
  if (!parsed.ok) {
    return Effect.fail(new IngestValidationError({ parseError: parsed.error }))
  }

  return Effect.succeed(parsed.value)
}

// Executes a FateDB transaction and maps FateDB's typed Result into an Effect.
export const transactFacts = (
  graph: Pick<GraphClient, 'transact'>,
  facts: FactInput[],
  options?: TransactionOptions,
): Effect.Effect<TransactionReceipt, FateDBOperationError> =>
  Effect.promise(async () => graph.transact(facts, options)).pipe(
    Effect.flatMap((result) =>
      result.ok
        ? Effect.succeed(result.value)
        : Effect.fail(new FateDBOperationError({ failure: result.error, operation: 'transact' })),
    ),
  )

// Executes a FateDB Datalog query and maps FateDB's typed Result into an Effect.
export const queryGraph = (
  graph: Pick<GraphClient, 'query'>,
  datalog: string,
  options?: QueryOptions,
): Effect.Effect<QueryAnswer, FateDBOperationError> =>
  Effect.promise(async () => graph.query(datalog, options)).pipe(
    Effect.flatMap((result) =>
      result.ok
        ? Effect.succeed(result.value)
        : Effect.fail(new FateDBOperationError({ failure: result.error, operation: 'query' })),
    ),
  )
