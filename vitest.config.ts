import { fatedbTest } from 'fatedb/vitest'
import { defineConfig } from 'vitest/config'

import { defaultGrants, FATEDB_WORKER_NAME } from './src/config.ts'

// oxlint-disable-next-line import/no-default-export -- Vitest loads the default export.
export default defineConfig({
  plugins: [
    fatedbTest({
      cloudflare: {
        experimental: {
          newConfig: { configPath: './src/cloudflare.test.config.ts' },
        },
      },
      grants: defaultGrants,
      name: FATEDB_WORKER_NAME,
    }),
  ],
  test: {
    fsModuleCache: false,
    include: ['src/**/*.test.ts'],
    testTimeout: 30_000,
  },
})
