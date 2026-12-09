import type { GraphGrants } from 'fatedb/cloudflare'

export const FATEDB_WORKER_NAME = 'fatedb'
export const DEFAULT_GRAPH_ID = 'default'

export const defaultGrants: GraphGrants = {
  app: { [DEFAULT_GRAPH_ID]: ['read', 'write'] },
  console: { '*': ['read'] },
}
