# `@totto2727/fatedb`

A self-hosted [FateDB](https://github.com/leostera/fatedb) semantic graph database on Cloudflare Workers for shared agent and personal knowledge (inspired by Exocortex).

## Architecture

- **FateDB Instance (`cloudflare.config.ts`, `src/index.ts`)**: Runs FateDB on Cloudflare Workers + SQLite Durable Objects + R2 index storage (`fatedb-index`).
- **Simple Fact Ingestion (`src/schema.ts`, `src/ingest.ts`)**: Effect-based helpers for writing simple notes and facts with provenance and `clientRequestToken` idempotency without over-decomposing upfront.
- **R2 Projection (`entities-r2` in `src/config.ts`)**: Uses FateDB's built-in R2 projection (`sink: { kind: "r2", bucket: "fatedb-entities", prefix: "entities/" }`) to export entity JSON documents for future Cloudflare AutoRAG (AI Search) indexing.
- **Worker Projection (`knowledge-curator` in `src/config.ts`, `src/curator.ts`, `src/curator-plan.ts`)**: Streams changed entity batches over Workers RPC to `KnowledgeCurator` (`ProjectionSink`) for asynchronous cleanup, linking, and normalization.

## Local development and verification

```sh
pnpm install
vp run check
vp run test
vp run ci
```

To start the local FateDB Worker with its Control Plane and `/mcp` endpoint:

```sh
vp run dev
```

> Deployment (`pnpm run deploy` / `cf deploy`) is intentionally manual and requires explicit operator approval.
