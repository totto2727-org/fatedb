import { Data } from 'effect'
import type { ReadFailure, WriteFailure } from 'fatedb'

export class FateDBOperationError extends Data.TaggedError('FateDBOperationError')<{
  failure: ReadFailure | WriteFailure
  operation: 'query' | 'transact'
}> {}
