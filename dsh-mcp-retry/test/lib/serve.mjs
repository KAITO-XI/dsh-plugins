#!/usr/bin/env node
/**
 * Keep the test MCP server running for a live check against a real DSH:
 *
 *   node test/lib/serve.mjs [port]
 *
 * Prints the MCP endpoint URL and one line per handled request. Sessions can be
 * dropped at any time with:
 *
 *   curl -X POST http://127.0.0.1:<port>/__control/drop
 *
 * @module test/lib/serve
 */
import { startSessionServer } from './session-mcp-server.mjs'

const port = Number(process.argv[2] ?? 0)
const server = await startSessionServer({ port })
process.stdout.write(`${server.url}\n`)
const tick = setInterval(() => {
  if (server.requests.length === 0) return
  for (const request of server.requests.splice(0)) {
    process.stdout.write(`${new Date().toISOString()} session=${request.session === undefined ? '(none)' : request.session.slice(0, 8)} ${request.methods.join(',')}\n`)
  }
}, 100)

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    clearInterval(tick)
    await server.close()
    process.exit(0)
  })
}
