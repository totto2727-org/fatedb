// FateDB instance Worker entrypoint.
// Re-exports the instance Worker and Durable Objects from `fatedb/server`.
export {
  CodemodeApi,
  ensureDevBootstrap,
  FateGraphControlDO,
  FateIndexShardDO,
  FatePartitionDO,
  FateProjectionDO,
  FateTelemetryDO,
  Graph,
} from 'fatedb/server'
// oxlint-disable-next-line import/no-default-export -- Cloudflare Workers require a default export entrypoint.
export { default } from 'fatedb/server'
