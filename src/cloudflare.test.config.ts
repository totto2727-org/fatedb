import { bindings, defineConfig } from 'cf/config'
import { COMPATIBILITY_DATE } from 'fatedb/cloudflare'

import { FATEDB_CURATOR_WORKER_NAME, FATEDB_ENTITIES_BUCKET, FATEDB_WORKER_NAME } from './config.ts'
import * as entrypoint from './test-worker.ts' with { type: 'cf-worker' }

// Test harness Worker bound to the local FateDB instance, R2 projection bucket, and curator Worker.
// oxlint-disable-next-line import/no-default-export -- Cloudflare CLI loads the default export.
export default defineConfig({
  worker: {
    compatibilityDate: COMPATIBILITY_DATE,
    entrypoint,
    env: {
      CURATOR: bindings.worker({
        worker: FATEDB_CURATOR_WORKER_NAME,
      }),
      ENTITIES_BUCKET: bindings.r2({ name: FATEDB_ENTITIES_BUCKET }),
      FATEDB: bindings.worker({
        props: { clientId: 'knowledge-writer' },
        worker: FATEDB_WORKER_NAME,
      }),
    },
    name: 'fatedb-test-harness',
  },
})
