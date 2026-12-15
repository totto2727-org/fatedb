// oxlint-disable-next-line rules/no-node-imports -- Cloudflare CLI synchronously loads cloudflare.config.ts in Node and reads deploy-time Access settings from process.env.
import { env } from 'node:process'

import { defineConfig } from 'cf/config'
import { Option } from 'effect'
import { fatedb } from 'fatedb/cloudflare'

import { defaultGrants, defaultObservability, FATEDB_WORKER_NAME, resolveConsoleConfig } from './src/config.ts'
import * as entrypoint from './src/fatedb-worker.ts' with { type: 'cf-worker' }

const consoleConfig = resolveConsoleConfig(env)
const baseOptions = {
  entrypoint,
  grants: defaultGrants,
  name: FATEDB_WORKER_NAME,
  observability: defaultObservability,
}

// oxlint-disable-next-line import/no-default-export -- Cloudflare CLI loads the default export.
export default defineConfig({
  worker: Option.isSome(consoleConfig) ? fatedb({ ...baseOptions, console: consoleConfig.value }) : fatedb(baseOptions),
})
