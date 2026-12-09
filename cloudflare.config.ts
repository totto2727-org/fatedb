import { defineConfig } from 'cf/config'
import { fatedb } from 'fatedb/cloudflare'

import { defaultGrants, defaultProjections, FATEDB_WORKER_NAME } from './src/config.ts'
import * as entrypoint from './src/fatedb-worker.ts' with { type: 'cf-worker' }

// oxlint-disable-next-line import/no-default-export -- Cloudflare CLI loads the default export.
export default defineConfig({
  worker: fatedb({
    entrypoint,
    grants: defaultGrants,
    name: FATEDB_WORKER_NAME,
    projections: defaultProjections,
  }),
})
