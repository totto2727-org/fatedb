import { bindings, defineConfig } from 'cf/config'
import { fatedb } from 'fatedb/cloudflare'

import { CONSOLE_HOSTNAME, defaultGrants, FATEDB_WORKER_NAME } from './config.ts'
import * as entrypoint from './fatedb-worker.ts' with { type: 'cf-worker' }

const TEST_ACCESS_TEAM_DOMAIN = 'totto2727.cloudflareaccess.com'
const AUD_HEX_LENGTH = 64
const TEST_ACCESS_AUD = 'a'.repeat(AUD_HEX_LENGTH)
const TEST_FLUSH_MS = 150

const baseWorker = fatedb({
  bucket: `${FATEDB_WORKER_NAME}-index`,
  console: {
    access: {
      aud: TEST_ACCESS_AUD,
      teamDomain: TEST_ACCESS_TEAM_DOMAIN,
    },
    hostname: CONSOLE_HOSTNAME,
  },
  entrypoint,
  flushMs: TEST_FLUSH_MS,
  grants: defaultGrants,
  name: 'fatedb-console-test',
})

// Runs `src/fatedb-worker.ts` directly as the main Vitest Worker (reachable via `SELF`)
// Backed by the `fatedb/vitest` auxiliary worker's SQLite Durable Objects and R2 bucket,
// While also keeping the `FATEDB` service binding for the RPC smoke test.
// oxlint-disable-next-line import/no-default-export -- Cloudflare CLI loads the default export.
export default defineConfig({
  worker: {
    ...baseWorker,
    env: {
      ...baseWorker.env,
      FATEDB: bindings.worker({
        props: { clientId: 'app' },
        worker: FATEDB_WORKER_NAME,
      }),
      FATEDB_CONSOLE: bindings.worker({
        props: { clientId: 'console' },
        worker: FATEDB_WORKER_NAME,
      }),
      PARTITIONS: bindings.durableObject({ exportName: 'FatePartitionDO', worker: FATEDB_WORKER_NAME }),
      PROJECTIONS: bindings.durableObject({ exportName: 'FateProjectionDO', worker: FATEDB_WORKER_NAME }),
      ROOTS: bindings.durableObject({ exportName: 'FateGraphControlDO', worker: FATEDB_WORKER_NAME }),
      SHARDS: bindings.durableObject({ exportName: 'FateIndexShardDO', worker: FATEDB_WORKER_NAME }),
      TELEMETRY: bindings.durableObject({ exportName: 'FateTelemetryDO', worker: FATEDB_WORKER_NAME }),
    },
  },
})
