import { describe, expect, it } from '@effect/vitest'
import { env } from 'cloudflare:workers'
import { Data, Effect, Exit, Option, Predicate } from 'effect'
import { parseDatalogQuery, projectionEntityKey } from 'fatedb'
import type { ProjectionDelivery, ProjectionEntityDocument } from 'fatedb'
import type FateDBService from 'fatedb/server'

import { DEFAULT_KNOWLEDGE_GRAPH, FATEDB_ENTITIES_PREFIX } from './config.ts'
import { curateProjectionBatch, planCurationTasks } from './curator-plan.ts'
import type { CurationTask } from './curator-plan.ts'
import { buildSimpleNoteFacts, queryGraph, transactFacts } from './ingest.ts'
import { buildKnowledgeSchemaFacts, KNOWLEDGE_FIELDS } from './schema.ts'

interface TestEnv {
  CURATOR: Fetcher
  ENTITIES_BUCKET: R2Bucket
  FATEDB: Service<FateDBService>
}

interface CuratorBatchesResponse {
  batches: ProjectionDelivery[]
}

class MissingTestBindingsError extends Data.TaggedError('MissingTestBindingsError')<{
  message: string
}> {}

const getTestEnv = (): Effect.Effect<TestEnv, MissingTestBindingsError> => {
  const candidate = env as Partial<TestEnv>
  if (
    Predicate.isNullish(candidate.CURATOR) ||
    Predicate.isNullish(candidate.ENTITIES_BUCKET) ||
    Predicate.isNullish(candidate.FATEDB)
  ) {
    return Effect.fail(
      new MissingTestBindingsError({
        message: 'Missing expected Cloudflare test bindings (CURATOR, ENTITIES_BUCKET, FATEDB)',
      }),
    )
  }

  return Effect.succeed({
    CURATOR: candidate.CURATOR,
    ENTITIES_BUCKET: candidate.ENTITIES_BUCKET,
    FATEDB: candidate.FATEDB,
  })
}

const pollUntilSome = <A>(
  check: () => Effect.Effect<Option.Option<A>>,
  remainingAttempts = 100,
): Effect.Effect<Option.Option<A>> =>
  Effect.gen(function* () {
    const result = yield* check()
    if (Option.isSome(result) || remainingAttempts <= 1) {
      return result
    }

    yield* Effect.sleep('100 millis')
    return yield* pollUntilSome(check, remainingAttempts - 1)
  })

describe('knowledge schema and ingest helpers', () => {
  it.effect('builds descriptive schema facts and validates simple note drafts', () =>
    Effect.gen(function* () {
      const schemaFacts = buildKnowledgeSchemaFacts()
      const noteFacts = yield* buildSimpleNoteFacts({
        content: 'FateDB R2 projection exports entity JSON for AutoRAG indexing.',
        entityId: 'exo:note:autorag-design',
        recordedAt: '2026-12-09T00:00:00.000Z',
        relatedTo: ['exo:note:cloudflare-stack'],
        source: 'agent:knowledge-writer',
        sourceUrl: 'https://github.com/leostera/fatedb',
        tags: ['fatedb', 'autorag'],
        title: 'AutoRAG R2 Projection Design',
      })
      const query = parseDatalogQuery(`${KNOWLEDGE_FIELDS.tag}(Note, "autorag")`)

      expect(schemaFacts.length).toBeGreaterThan(0)
      expect(noteFacts).toHaveLength(8)
      expect(query.ok).toBe(true)
    }),
  )

  it.effect('rejects invalid entity identifiers with IngestValidationError', () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        buildSimpleNoteFacts({
          content: 'Invalid entity id test',
          entityId: 'invalid entity id with spaces',
          source: 'agent:knowledge-writer',
        }),
      )

      expect(Exit.isFailure(exit)).toBe(true)
    }),
  )

  it.effect('deduplicates entity IDs in curator projection batches', () =>
    Effect.gen(function* () {
      const visited: CurationTask[] = []
      const summary = yield* curateProjectionBatch(
        {
          deliveryId: 'delivery-001',
          entities: ['exo:note:a', 'exo:note:b', 'exo:note:a'],
          graph: DEFAULT_KNOWLEDGE_GRAPH,
          projection: 'knowledge-curator',
          reason: 'live',
          watermark: 42,
        },
        (task) =>
          Effect.sync(() => {
            visited.push(task)
          }),
      )
      const planned = planCurationTasks({
        deliveryId: 'delivery-002',
        entities: ['exo:note:c'],
        graph: DEFAULT_KNOWLEDGE_GRAPH,
        projection: 'knowledge-curator',
        reason: 'backfill',
        watermark: 43,
      })

      expect(summary.entityCount).toBe(2)
      expect(visited.map((task) => task.entityId)).toStrictEqual(['exo:note:a', 'exo:note:b'])
      expect(planned.entityCount).toBe(1)
    }),
  )
})

describe('fatedb writes and grants', () => {
  it.live('writes facts idempotently and enforces graph grants', () =>
    Effect.gen(function* () {
      const bindings = yield* getTestEnv()
      const graph = yield* Effect.promise(async () => bindings.FATEDB.getGraph({ graphId: DEFAULT_KNOWLEDGE_GRAPH }))
      const entityId = 'exo:note:idempotent-write-test'
      const noteFacts = yield* buildSimpleNoteFacts({
        content: 'Store raw facts simply without premature decomposition.',
        entityId,
        source: 'agent:knowledge-writer',
        tags: ['exocortex', 'fatedb'],
        title: 'Exocortex Simple Write',
      })

      yield* transactFacts(graph, buildKnowledgeSchemaFacts(), { clientRequestToken: 'schema:v1' })
      const writeReceipt = yield* transactFacts(graph, [...noteFacts], {
        clientRequestToken: 'note:idempotent-write-test:v1',
      })
      const replayReceipt = yield* transactFacts(graph, [...noteFacts], {
        clientRequestToken: 'note:idempotent-write-test:v1',
      })
      const queryResult = yield* queryGraph(
        graph,
        `${KNOWLEDGE_FIELDS.title}(Note, Title), ${KNOWLEDGE_FIELDS.tag}(Note, "exocortex")`,
      )
      const deniedResult = yield* Effect.promise(async () =>
        bindings.FATEDB.query({
          graphId: 'ungranted-graph',
          query: `${KNOWLEDGE_FIELDS.title}(Note, Title)`,
        }),
      )

      expect(writeReceipt.txId).toMatch(/^fatedb:tx:[0-9A-Za-z]{22}$/u)
      expect(replayReceipt.replayed).toBe(true)
      expect(replayReceipt.txId).toBe(writeReceipt.txId)
      expect(queryResult.rows).toStrictEqual([{ Note: entityId, Title: 'Exocortex Simple Write' }])
      expect(deniedResult.ok ? undefined : deniedResult.error.kind).toBe('denied')
    }),
  )
})

describe('fatedb projections', () => {
  it.live('projects written entities to R2 for AutoRAG indexing', () =>
    Effect.gen(function* () {
      const bindings = yield* getTestEnv()
      const graph = yield* Effect.promise(async () => bindings.FATEDB.getGraph({ graphId: DEFAULT_KNOWLEDGE_GRAPH }))
      const entityId = 'exo:note:r2-projection-test'
      const noteFacts = yield* buildSimpleNoteFacts({
        content: 'R2 projection exports entity JSON for Cloudflare AutoRAG.',
        entityId,
        source: 'agent:knowledge-writer',
        tags: ['autorag'],
        title: 'R2 Projection Test',
      })
      const writeReceipt = yield* transactFacts(graph, [...noteFacts], {
        clientRequestToken: 'note:r2-projection-test:v1',
      })
      const snapshot = yield* queryGraph(graph, `${KNOWLEDGE_FIELDS.title}(Note, "R2 Projection Test")`, {
        consistency: 'snapshot',
        readToken: writeReceipt.readToken,
      })
      const expectedKey = projectionEntityKey(FATEDB_ENTITIES_PREFIX, DEFAULT_KNOWLEDGE_GRAPH, entityId)
      const projected = yield* pollUntilSome(() =>
        Effect.promise(async () => {
          const object = await bindings.ENTITIES_BUCKET.get(expectedKey)
          if (Predicate.isNullish(object)) {
            return Option.none<ProjectionEntityDocument>()
          }
          const document = await object.json<ProjectionEntityDocument>()
          return Option.some(document)
        }),
      )

      expect(snapshot.watermark).toBeGreaterThan(0)
      expect(Option.isSome(projected)).toBe(true)
      expect(Option.getOrUndefined(projected)?.id).toBe(entityId)
      expect(Option.getOrUndefined(projected)?.graph).toBe(DEFAULT_KNOWLEDGE_GRAPH)
      expect(Option.getOrUndefined(projected)?.facts.some((fact) => fact.field === KNOWLEDGE_FIELDS.content)).toBe(true)
    }),
  )

  it.live('delivers changed entity batches to the KnowledgeCurator Worker projection sink', () =>
    Effect.gen(function* () {
      const bindings = yield* getTestEnv()
      const graph = yield* Effect.promise(async () => bindings.FATEDB.getGraph({ graphId: DEFAULT_KNOWLEDGE_GRAPH }))
      const entityId = 'exo:note:curator-projection-test'
      const noteFacts = yield* buildSimpleNoteFacts({
        content: 'Worker projection notifies KnowledgeCurator asynchronously.',
        entityId,
        source: 'agent:knowledge-writer',
        tags: ['curator'],
        title: 'Curator Projection Test',
      })

      yield* Effect.promise(async () => {
        await bindings.CURATOR.fetch('https://curator/batches', { method: 'DELETE' })
      })
      const writeReceipt = yield* transactFacts(graph, [...noteFacts], {
        clientRequestToken: 'note:curator-projection-test:v1',
      })
      yield* queryGraph(graph, `${KNOWLEDGE_FIELDS.title}(Note, "Curator Projection Test")`, {
        consistency: 'snapshot',
        readToken: writeReceipt.readToken,
      })
      const curatorBatch = yield* pollUntilSome(() =>
        Effect.promise(async () => {
          const response = await bindings.CURATOR.fetch('https://curator/batches')
          const payload = await response.json<CuratorBatchesResponse>()
          return Option.fromNullishOr(payload.batches.find((batch) => batch.entities.includes(entityId)))
        }),
      )

      expect(Option.isSome(curatorBatch)).toBe(true)
      expect(Option.getOrUndefined(curatorBatch)?.projection).toBe('knowledge-curator')
      expect(Option.getOrUndefined(curatorBatch)?.graph).toBe(DEFAULT_KNOWLEDGE_GRAPH)
      expect(Option.getOrUndefined(curatorBatch)?.entities).toContain(entityId)
    }),
  )
})
