/**
 * Host half of the `@local/dsh-git` bundle: registers the agent-facing git
 * tools on the DSH tool registry.
 *
 * Every definition comes from `lib/tools-read.mjs` / `lib/tools-write.mjs` and
 * is also served over MCP by `mcp-server.mjs`, so the two transports cannot
 * drift apart.
 *
 * @module @local/dsh-git
 */
import { createReadTools } from './lib/tools-read.mjs'
import { createWriteTools } from './lib/tools-write.mjs'

/** Cordis plugin identity. */
export const name = 'dsh-git'

/** The tool registry is the only host service this plugin needs. */
export const inject = ['tools']

/**
 * Register all git tools.
 * @param {object} ctx Host context with the `tools` service.
 */
export function apply(ctx) {
  for (const definition of [...createReadTools(), ...createWriteTools()]) {
    ctx.tools.register(definition)
  }
}
