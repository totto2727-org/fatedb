import { describe, expect, it } from '@effect/vitest'
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { Clock, Data, Effect, Option, Predicate } from 'effect'
import type { ServiceEnv } from 'fatedb/server'

import { defaultObservability } from './config.ts'
import type { FateIndexShardDO } from './index-shard-do.ts'
import { queryNextRetiredDeleteAt } from './index-shard-do.ts'

const RETIRE_AFTER_MS = 60_000
const PAST_RETIRE_OFFSET_MS = 120_000
const RECENT_RETIRE_OFFSET_MS = 10_000
const STRICT_CUTOFF_MARGIN_MS = 1
const BUCKET_ONE = 1
const BUCKET_TWO = 2
const EXPECTED_PARTIAL_ROWS = 2
const EXPECTED_EMPTY_ROWS = 0
const INITIAL_SEQ = 1
const INITIAL_DEPTH = 0
const INITIAL_PREFIX = 0
const INITIAL_VERSION = 1
const INITIAL_PARTITIONS = 1
const ZERO_EPOCH = 0
const SEGMENT_BYTES = 64
const SEGMENT_FACTS = 1
const FULL_SAMPLE_RATE = 1
const TEST_PAYLOAD = new Uint8Array([1, 2, 3])

type ShardStartInput = Parameters<FateIndexShardDO['start']>[number]

interface LocalShardTestEnv {
  INDEX: R2Bucket
  LOCAL_SHARDS: DurableObjectNamespace<FateIndexShardDO>
  ROOTS: ServiceEnv['ROOTS']
}

interface SegmentCountRow {
  count: number
  [key: string]: SqlStorageValue
}

interface SegmentSeedRow {
  bucket: number
  retiredAt: Option.Option<number>
  segmentName: string
}

class MissingLocalShardBindingError extends Data.TaggedError('MissingLocalShardBindingError')<{
  message: string
}> {}

const getLocalShardEnv = (): Effect.Effect<LocalShardTestEnv, MissingLocalShardBindingError> => {
  const candidate = env as Partial<ServiceEnv & LocalShardTestEnv>
  if (
    Predicate.isNullish(candidate.INDEX) ||
    Predicate.isNullish(candidate.LOCAL_SHARDS) ||
    Predicate.isNullish(candidate.ROOTS)
  ) {
    return Effect.fail(new MissingLocalShardBindingError({ message: 'Missing LOCAL_SHARDS, ROOTS, or INDEX binding' }))
  }
  return Effect.succeed({
    INDEX: candidate.INDEX,
    LOCAL_SHARDS: candidate.LOCAL_SHARDS,
    ROOTS: candidate.ROOTS,
  })
}

const makeInitialLayout = (): ShardStartInput['layout'] => ({
  eras: [
    {
      at: ZERO_EPOCH,
      count: INITIAL_PARTITIONS,
      from: INITIAL_PREFIX,
      since: ZERO_EPOCH,
      version: INITIAL_VERSION,
    },
  ],
  firstDepth: INITIAL_DEPTH,
  shards: [{ depth: INITIAL_DEPTH, prefix: INITIAL_PREFIX }],
  version: INITIAL_VERSION,
})

const makeSegmentRefJson = (name: string): string =>
  JSON.stringify({
    bytes: SEGMENT_BYTES,
    facts: SEGMENT_FACTS,
    maxEpoch: ZERO_EPOCH,
    name,
    offsets: { aev: 0, ave: 0, eav: 0, vae: 0 },
  })

const startLocalShard = async (
  testEnv: LocalShardTestEnv,
  graph: string,
): Promise<DurableObjectStub<FateIndexShardDO>> => {
  const root = testEnv.ROOTS.get(testEnv.ROOTS.idFromName(`${graph}/root`))
  await root.create({ graph, partitions: INITIAL_PARTITIONS })
  const stub = testEnv.LOCAL_SHARDS.get(testEnv.LOCAL_SHARDS.idFromName(`${graph}/shard/0`))
  await stub.start({
    graph,
    layout: makeInitialLayout(),
    leaf: { depth: INITIAL_DEPTH, prefix: INITIAL_PREFIX },
  })
  return stub
}

const insertSegmentRow = (sql: SqlStorage, row: SegmentSeedRow): void => {
  if (Option.isSome(row.retiredAt)) {
    sql.exec(
      'INSERT INTO segments (name, bucket, seq, position, ref, retired_at, retired_seq) VALUES (?, ?, ?, ?, ?, ?, ?)',
      row.segmentName,
      row.bucket,
      INITIAL_SEQ,
      INITIAL_SEQ,
      makeSegmentRefJson(row.segmentName),
      row.retiredAt.value,
      INITIAL_SEQ,
    )
    return
  }

  sql.exec(
    'INSERT INTO segments (name, bucket, seq, position, ref, retired_at, retired_seq) VALUES (?, ?, ?, ?, ?, NULL, NULL)',
    row.segmentName,
    row.bucket,
    INITIAL_SEQ,
    INITIAL_SEQ,
    makeSegmentRefJson(row.segmentName),
  )
}

const readShardAlarmAndRows = async (
  stub: DurableObjectStub<FateIndexShardDO>,
  segmentName: string,
): Promise<{ alarm: Option.Option<number>; remaining: number }> =>
  runInDurableObject(stub, async (_instance, state) => {
    const alarm = await state.storage.getAlarm()
    const remaining = state.storage.sql
      .exec<SegmentCountRow>('SELECT COUNT(*) AS count FROM segments WHERE name = ?', segmentName)
      .one().count
    return { alarm: Option.fromNullishOr(alarm), remaining }
  })

describe('fate index shard packed l0 partial retirement', () => {
  it.live('stops alarm when idle with a partially retired packed l0 segment past grace window', () =>
    Effect.gen(function* () {
      const testEnv = yield* getLocalShardEnv()
      const now = yield* Clock.currentTimeMillis
      const graph = 'shard-partial-retire-idle'
      const stub = yield* Effect.promise(async () => startLocalShard(testEnv, graph))
      const segmentName = `graphs/${graph}/segments/l0/00000000000000-0-1-flush.seg`
      const retiredAt = now - PAST_RETIRE_OFFSET_MS

      const nextDelete = yield* Effect.promise(async () =>
        runInDurableObject(stub, (_instance, state) => {
          const { sql } = state.storage
          insertSegmentRow(sql, { bucket: BUCKET_ONE, retiredAt: Option.some(retiredAt), segmentName })
          insertSegmentRow(sql, { bucket: BUCKET_TWO, retiredAt: Option.none(), segmentName })
          return queryNextRetiredDeleteAt(sql)
        }),
      )

      const firstRan = yield* Effect.promise(async () => runDurableObjectAlarm(stub))
      const secondRan = yield* Effect.promise(async () => runDurableObjectAlarm(stub))
      const afterState = yield* Effect.promise(async () => readShardAlarmAndRows(stub, segmentName))

      expect(Option.isNone(nextDelete)).toBe(true)
      expect(firstRan).toBe(true)
      expect(secondRan).toBe(false)
      expect(Option.isNone(afterState.alarm)).toBe(true)
      expect(afterState.remaining).toBe(EXPECTED_PARTIAL_ROWS)
    }),
  )
})

describe('fate index shard packed l0 full retirement', () => {
  it.live('schedules gc alarm at max retired_at plus grace window when all buckets are retired', () =>
    Effect.gen(function* () {
      const testEnv = yield* getLocalShardEnv()
      const now = yield* Clock.currentTimeMillis
      const graph = 'shard-full-retire-grace'
      const stub = yield* Effect.promise(async () => startLocalShard(testEnv, graph))
      const segmentName = `graphs/${graph}/segments/l0/00000000000000-0-2-flush.seg`
      const earlierRetiredAt = now - PAST_RETIRE_OFFSET_MS
      const laterRetiredAt = now - RECENT_RETIRE_OFFSET_MS
      const expectedAlarmAt = laterRetiredAt + RETIRE_AFTER_MS + STRICT_CUTOFF_MARGIN_MS

      const nextDelete = yield* Effect.promise(async () =>
        runInDurableObject(stub, (_instance, state) => {
          const { sql } = state.storage
          insertSegmentRow(sql, { bucket: BUCKET_ONE, retiredAt: Option.some(earlierRetiredAt), segmentName })
          insertSegmentRow(sql, { bucket: BUCKET_TWO, retiredAt: Option.some(laterRetiredAt), segmentName })
          return queryNextRetiredDeleteAt(sql)
        }),
      )

      const ran = yield* Effect.promise(async () => runDurableObjectAlarm(stub))
      const afterState = yield* Effect.promise(async () => readShardAlarmAndRows(stub, segmentName))

      expect(Option.getOrUndefined(nextDelete)).toBe(expectedAlarmAt)
      expect(ran).toBe(true)
      expect(Option.getOrUndefined(afterState.alarm)).toBe(expectedAlarmAt)
    }),
  )

  it.live('deletes a fully retired packed l0 segment past grace window and stops alarm', () =>
    Effect.gen(function* () {
      const testEnv = yield* getLocalShardEnv()
      const now = yield* Clock.currentTimeMillis
      const graph = 'shard-full-retire-gc'
      const stub = yield* Effect.promise(async () => startLocalShard(testEnv, graph))
      const segmentName = `graphs/${graph}/segments/l0/00000000000000-0-3-flush.seg`
      const retiredAt = now - PAST_RETIRE_OFFSET_MS

      yield* Effect.promise(async () => testEnv.INDEX.put(segmentName, TEST_PAYLOAD))
      yield* Effect.promise(async () =>
        runInDurableObject(stub, (_instance, state) => {
          const { sql } = state.storage
          insertSegmentRow(sql, { bucket: BUCKET_ONE, retiredAt: Option.some(retiredAt), segmentName })
          insertSegmentRow(sql, { bucket: BUCKET_TWO, retiredAt: Option.some(retiredAt), segmentName })
        }),
      )

      const firstRan = yield* Effect.promise(async () => runDurableObjectAlarm(stub))
      const secondRan = yield* Effect.promise(async () => runDurableObjectAlarm(stub))
      const afterGc = yield* Effect.promise(async () => readShardAlarmAndRows(stub, segmentName))
      const head = yield* Effect.promise(async () => testEnv.INDEX.head(segmentName))

      expect(firstRan).toBe(true)
      expect(secondRan).toBe(false)
      expect(Option.isNone(afterGc.alarm)).toBe(true)
      expect(afterGc.remaining).toBe(EXPECTED_EMPTY_ROWS)
      expect(Predicate.isNullish(head)).toBe(true)
    }),
  )
})

describe('default observability configuration', () => {
  it.effect('disables per-invocation logs while preserving persisted structured logs at full sample rate', () =>
    Effect.sync(() => {
      expect(defaultObservability).toStrictEqual({
        enabled: true,
        headSamplingRate: FULL_SAMPLE_RATE,
        logs: {
          enabled: true,
          headSamplingRate: FULL_SAMPLE_RATE,
          invocationLogs: false,
          persist: true,
        },
      })
    }),
  )
})
