import { COMPATIBILITY_DATE } from 'fatedb/cloudflare'
import { fatedbTest } from 'fatedb/vitest'
import { defineConfig } from 'vitest/config'

import { defaultGrants, defaultProjections, FATEDB_CURATOR_WORKER_NAME, FATEDB_WORKER_NAME } from './src/config.ts'

const curatorWorkerScript = `
import { WorkerEntrypoint } from 'cloudflare:workers'

const batches = []

export class KnowledgeCurator extends WorkerEntrypoint {
  async onProjectionBatch(batch) {
    batches.push({
      deliveryId: batch.deliveryId,
      entities: [...batch.entities],
      graph: batch.graph,
      projection: batch.projection,
      reason: batch.reason,
      watermark: batch.watermark,
    })
  }
}

export default {
  fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/batches' && request.method === 'DELETE') {
      batches.length = 0
      return Response.json({ cleared: true })
    }
    if (url.pathname === '/batches') {
      return Response.json({ batches })
    }
    return new Response('Not Found', { status: 404 })
  },
}
`

// oxlint-disable-next-line import/no-default-export -- Vitest loads the default export.
export default defineConfig({
  plugins: [
    fatedbTest({
      cloudflare: {
        experimental: {
          newConfig: { configPath: './src/cloudflare.test.config.ts' },
        },
        miniflare: {
          workers: [
            {
              compatibilityDate: COMPATIBILITY_DATE,
              modules: [
                {
                  contents: curatorWorkerScript,
                  path: 'curator.mjs',
                  type: 'ESModule',
                },
              ],
              name: FATEDB_CURATOR_WORKER_NAME,
            },
          ],
        },
      },
      grants: defaultGrants,
      name: FATEDB_WORKER_NAME,
      projections: defaultProjections,
    }),
  ],
  test: {
    fsModuleCache: false,
    include: ['src/**/*.test.ts'],
    testTimeout: 30_000,
  },
})
