import { bindings, defineConfig } from 'cf/config'
import { COMPATIBILITY_DATE } from 'fatedb/cloudflare'

import { FATEDB_WORKER_NAME } from './config.ts'
import * as entrypoint from './test-worker.ts' with { type: 'cf-worker' }

// Test harness Worker bound to the local FateDB instance.
// oxlint-disable-next-line import/no-default-export -- Cloudflare CLI loads the default export.
export default defineConfig({
  worker: {
    compatibilityDate: COMPATIBILITY_DATE,
    entrypoint,
    env: {
      FATEDB: bindings.worker({
        props: { clientId: 'app' },
        worker: FATEDB_WORKER_NAME,
      }),
    },
    name: 'fatedb-test-harness',
  },
})
