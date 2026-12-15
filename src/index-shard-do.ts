import { Option, Predicate } from 'effect'
import { FateIndexShardDO as UpstreamFateIndexShardDO } from 'fatedb/server'

const RETIRE_AFTER_MS = 60_000
// Upstream `deleteRetired()` checks `retired_at < Date.now() - RETIRE_AFTER_MS` (strict inequality).
// Scheduling 1 ms past the grace boundary ensures the segment is eligible on the first wakeup.
const STRICT_CUTOFF_MARGIN_MS = 1

const NEXT_RETIRED_DELETE_SQL = `SELECT MIN(ready_at) AS earliest FROM (
  SELECT MAX(retired_at) AS ready_at
  FROM segments
  GROUP BY name
  HAVING SUM(CASE WHEN retired_at IS NULL THEN 1 ELSE 0 END) = 0
)`

interface EarliestRetiredRow {
  earliest: number | null
  [key: string]: SqlStorageValue
}

/*
 * Computes the earliest wall-clock timestamp when a fully retired R2 segment becomes eligible for
 * deletion, or Option.none() when no segment has every bucket reference retired.
 *
 * Upstream fatedb@0.12.0 queries `SELECT MIN(retired_at) FROM segments WHERE retired_at IS NOT NULL`,
 * which includes partially retired packed L0 segments whose other buckets are still live.
 * Because `deleteRetired()` only deletes segments once all referencing buckets are retired, a partially
 * retired packed L0 segment past RETIRE_AFTER_MS trapped `alarm()` in a 50 ms infinite loop.
 */
export const queryNextRetiredDeleteAt = (sql: SqlStorage): Option.Option<number> => {
  const row = sql.exec<EarliestRetiredRow>(NEXT_RETIRED_DELETE_SQL).one()
  return Predicate.isNullish(row.earliest)
    ? Option.none()
    : Option.some(row.earliest + RETIRE_AFTER_MS + STRICT_CUTOFF_MARGIN_MS)
}

/*
 * Subclass of upstream FateIndexShardDO that overrides nextRetiredDeleteAt() to ignore
 * partially retired packed L0 segments and wake at MAX(retired_at) + RETIRE_AFTER_MS + 1
 * only for segments whose buckets are all retired.
 */
export class FateIndexShardDO extends UpstreamFateIndexShardDO {
  public constructor(...args: ConstructorParameters<typeof UpstreamFateIndexShardDO>) {
    super(...args)
    Object.defineProperty(this, 'nextRetiredDeleteAt', {
      configurable: true,
      value: (): number | null => Option.getOrNull(queryNextRetiredDeleteAt(this.ctx.storage.sql)),
      writable: true,
    })
  }
}
