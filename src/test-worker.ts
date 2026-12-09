// Minimal Cloudflare Worker entrypoint used as the test harness for `fatedb/vitest`.
const testWorker = {
  fetch(): Response {
    return Response.json({ ok: true })
  },
}

// oxlint-disable-next-line import/no-default-export -- Cloudflare Workers require a default export entrypoint.
export default testWorker
