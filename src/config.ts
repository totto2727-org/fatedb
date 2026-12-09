import type { GraphGrants, ProjectionDefinitions } from 'fatedb/cloudflare'

export const FATEDB_WORKER_NAME = 'fatedb'
export const FATEDB_ENTITIES_BUCKET = 'fatedb-entities'
export const FATEDB_ENTITIES_PREFIX = 'entities/'
export const FATEDB_CURATOR_WORKER_NAME = 'fatedb-curator'
export const FATEDB_CURATOR_ENTRYPOINT = 'KnowledgeCurator'
export const DEFAULT_KNOWLEDGE_GRAPH = 'knowledge'

export const defaultGrants: GraphGrants = {
  console: { '*': ['read'] },
  'knowledge-curator': { [DEFAULT_KNOWLEDGE_GRAPH]: ['read', 'write'] },
  'knowledge-writer': { [DEFAULT_KNOWLEDGE_GRAPH]: ['read', 'write'] },
}

export const defaultProjections: ProjectionDefinitions = {
  // Exports watermark-sealed entity JSON to R2 for future Cloudflare AutoRAG indexing.
  'entities-r2': {
    graph: DEFAULT_KNOWLEDGE_GRAPH,
    sink: {
      bucket: FATEDB_ENTITIES_BUCKET,
      kind: 'r2',
      prefix: FATEDB_ENTITIES_PREFIX,
    },
  },
  // Streams changed entity IDs to the curation Worker for asynchronous cleanup and linking.
  'knowledge-curator': {
    graph: DEFAULT_KNOWLEDGE_GRAPH,
    sink: {
      entrypoint: FATEDB_CURATOR_ENTRYPOINT,
      kind: 'worker',
      worker: FATEDB_CURATOR_WORKER_NAME,
    },
  },
}
