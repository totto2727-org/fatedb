import { Data } from 'effect'
import type { ParseError } from 'fatedb'

export class IngestValidationError extends Data.TaggedError('IngestValidationError')<{
  parseError: ParseError
}> {}
