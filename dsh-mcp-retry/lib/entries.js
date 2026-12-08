/**
 * Locate the MCP client that owns a server name.
 *
 * Two mounting styles exist. Most servers are Loader entries of
 * `@deepseek-ai/dsh-mcp-client` (the rows a Settings page or a profile patch
 * configures); such an entry exposes its plugin fiber, which Cordis can restart
 * in place with the current config. Servers managed by the shipped MCP manager
 * are not Loader entries and are restarted through `ctx.mcpManager.restart()`.
 *
 * @module @local/dsh-mcp-retry/entries
 */

/** Module specifier of every Loader entry that is one MCP server connection. */
const MCP_CLIENT_MODULE = '@deepseek-ai/dsh-mcp-client'

/**
 * Read a service without throwing when it is not composed.
 * @param {object} ctx Host context.
 * @param {string} name Service name.
 * @returns {unknown} The service, or undefined.
 */
function service(ctx, name) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

/**
 * Canonical form of a configured endpoint, for comparing with a live transport.
 * @param {unknown} url Configured URL, possibly still a credential template.
 * @returns {string|undefined} The absolute URL, or undefined when it is not one.
 */
export function normalizeUrl(url) {
  if (typeof url !== 'string' || url === '') return undefined
  try {
    return new URL(url).href
  } catch {
    return undefined
  }
}

/**
 * Every Loader entry that is one MCP server connection.
 * @param {object} ctx Host context.
 * @returns {Array<{entry: object, id: string, serverName: string, url: string|undefined, transport: string|undefined}>} Entries in Loader order.
 */
export function listMcpEntries(ctx) {
  const out = []
  const seen = new WeakSet()
  const collect = (entry) => {
    if (entry === null || typeof entry !== 'object' || seen.has(entry)) return
    seen.add(entry)
    const options = entry.options
    if (options?.name !== MCP_CLIENT_MODULE) return
    const config = options.config
    if (config === null || typeof config !== 'object' || typeof config.serverName !== 'string') return
    out.push({
      entry,
      id: typeof entry.id === 'string' ? entry.id : String(options.id ?? ''),
      serverName: config.serverName,
      url: normalizeUrl(config.url),
      transport: typeof config.transport === 'string' ? config.transport : undefined,
    })
  }
  const loader = service(ctx, 'loader')
  if (typeof loader?.entries === 'function') {
    try {
      for (const entry of loader.entries()) collect(entry)
    } catch { /* a Loader that cannot be listed contributes nothing */ }
  }
  const editor = service(ctx, 'configEditor')
  if (typeof editor?.entries === 'function') {
    try {
      for (const entry of editor.entries()) collect(entry)
    } catch { /* a config editor that cannot be listed contributes nothing */ }
  }
  return out
}

/**
 * Find what can reconnect one server.
 * @param {object} ctx Host context.
 * @param {string} server MCP server name.
 * @returns {object|undefined} `{ kind: 'entry', entry, url }`, `{ kind: 'manager', manager }`, or undefined when nothing in this profile owns the name.
 */
export function findServerHandle(ctx, server) {
  const matches = listMcpEntries(ctx).filter((item) => item.serverName === server)
  const entry = matches.find((item) => item.entry.fiber !== undefined) ?? matches[0]
  if (entry !== undefined) return { kind: 'entry', entry: entry.entry, url: entry.url }
  const manager = service(ctx, 'mcpManager')
  if (manager !== null && typeof manager === 'object' && typeof manager.restart === 'function') {
    let listed = []
    try {
      listed = typeof manager.list === 'function' ? manager.list() : []
    } catch {
      listed = []
    }
    if (Array.isArray(listed) && listed.some((view) => view?.name === server)) return { kind: 'manager', manager }
  }
  return undefined
}
