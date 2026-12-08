/**
 * A fake DSH host for the wrapper and coordinator tests: a global tool
 * registry with `tools/change` events, and Loader entries whose fiber
 * `restart()` disconnects the server and registers its tools afresh, the way
 * the real MCP client does.
 *
 * @module test/lib/fake-host
 */
import { compilePatterns, DEFAULT_SESSION_PATTERNS } from '../../lib/classify.js'
import { listMcpEntries } from '../../lib/entries.js'
import { createRecovery } from '../../lib/recovery.js'
import { createWrapper, resolveConfig } from '../../index.js'

/**
 * @returns {Promise<void>} Resolved after the delay.
 * @param {number} ms Delay.
 */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** The failure the real server produces, in the shape the MCP bridge reports. */
export const REAL_UPSTREAM = '{"jsonrpc":"2.0","error":{"code":-32000,"message":"Session not found. Please re-initialize."},"id":53}'

/**
 * A failed result as the MCP bridge reports an expired session.
 * @param {string} tool Raw tool name.
 * @param {string} upstream Upstream text.
 * @returns {object} Normalized error result.
 */
export function sessionError(tool = 'echo', upstream = REAL_UPSTREAM) {
  const message = `MCP tool "${tool}" failed: CLIENT_HTTP_NOT_IMPLEMENTED: Error POSTing to endpoint: ${upstream}`
  return {
    isError: true,
    error: { message, info: { name: 'McpToolError', code: 'MCP_REQUEST_FAILED' } },
    content: [{ type: 'text', text: `Error: ${message}` }],
  }
}

/**
 * A failed result with a code of the caller's choice.
 * @param {string} name Error name.
 * @param {string} code Error code.
 * @param {string} message Error message.
 * @returns {object} Normalized error result.
 */
export function codedError(name, code, message) {
  return { isError: true, error: { message, info: { name, code } }, content: [{ type: 'text', text: `Error: ${message}` }] }
}

/**
 * A successful result.
 * @param {string} text Text content.
 * @returns {object} Normalized success result.
 */
export function success(text) {
  return { isError: false, value: { content: [{ type: 'text', text }] }, content: [{ type: 'text', text }] }
}

/**
 * Build the fake host.
 * @param {object} options Host options.
 * @param {number} options.restartMs How long a fiber restart takes.
 * @param {unknown} options.restartError Thrown by every restart when set.
 * @param {Array<{name: string, tools: string[], url?: string}>} options.servers MCP servers.
 * @returns {object} The host.
 */
export function createFakeHost({ restartMs = 0, restartError, servers = [{ name: 'srv', tools: ['echo', 'ping'], url: 'http://srv.invalid/mcp' }] } = {}) {
  const registry = new Map()
  const listeners = new Map()
  const lines = []
  const stats = { restarts: 0 }
  let generation = 0
  const log = {
    lines,
    info(message) { lines.push(['info', String(message)]) },
    warn(message) { lines.push(['warn', String(message)]) },
    error(message) { lines.push(['error', String(message)]) },
  }

  /**
   * Notify `tools/change` listeners.
   */
  function emitChange() {
    for (const listener of listeners.get('tools/change') ?? []) listener()
  }

  const entries = servers.map((server, index) => {
    const entry = {
      id: `mcp-server-${index + 1}`,
      options: {
        id: `mcp-server-${index + 1}`,
        name: '@deepseek-ai/dsh-mcp-client',
        config: { serverName: server.name, transport: 'streamable-http', url: server.url },
      },
      fiber: undefined,
    }
    const register = () => {
      for (const tool of server.tools) registry.set(`mcp__${server.name}__${tool}`, { name: `mcp__${server.name}__${tool}`, generation })
    }
    register()
    entry.fiber = {
      async restart() {
        stats.restarts += 1
        if (restartError !== undefined) throw restartError
        for (const name of [...registry.keys()]) if (name.startsWith(`mcp__${server.name}__`)) registry.delete(name)
        emitChange()
        await sleep(restartMs)
        generation += 1
        register()
        emitChange()
      },
    }
    return entry
  })

  const ctx = {
    tools: {
      // Like the real registry: a step's admitted set decides what a call may execute.
      get: (name, _scope, toolSet) => (toolSet === undefined ? registry.get(name) : toolSet.view()?.get(name)),
      definitions: () => [...registry.values()],
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(listener)
      return () => listeners.get(event)?.delete(listener)
    },
    get(name) {
      return name === 'loader' ? { entries: () => entries.values() } : undefined
    },
    logger: log,
  }
  return { ctx, registry, entries, log, stats, emitChange }
}

/**
 * Wire the plugin's wrapper and coordinator over a fake host.
 * @param {object} host Fake host.
 * @param {{config?: object, patch?: object}} options Plugin inputs.
 * @returns {{wrapper: Function, coordinator: object}} The wired pieces.
 */
export function createPlugin(host, { config = {}, patch } = {}) {
  const patterns = compilePatterns(DEFAULT_SESSION_PATTERNS)
  const resolved = resolveConfig(config)
  const coordinator = createRecovery({ ctx: host.ctx, config: resolved, getPatch: () => patch, log: host.log })
  const wrapper = createWrapper({
    ctx: host.ctx,
    coordinator,
    patterns,
    log: host.log,
    servers: () => listMcpEntries(host.ctx).map((item) => item.serverName),
  })
  return { wrapper, coordinator }
}

/**
 * Run one tool call through the wrapper, as the pipeline would.
 * @param {object} host Fake host.
 * @param {Function} wrapper The `tools/execute` listener.
 * @param {string} name Public tool name.
 * @param {(definition: object) => object|Promise<object>} body The tool body; returns a normalized result.
 * @param {{signal?: AbortSignal, toolSet?: object}} options Call options.
 * @returns {Promise<object>} The result the pipeline would receive.
 */
export function invoke(host, wrapper, name, body, { signal, toolSet } = {}) {
  const definition = host.ctx.tools.get(name, undefined, toolSet)
  return wrapper({ name, agent: undefined, toolSet, signal, arguments: {} }, () => Promise.resolve(body(definition)))
}

/**
 * The tool set a model step admitted: it resolves the definitions captured
 * when the step started, as the real `ResolvedToolSet` does.
 * @param {object} host Fake host.
 * @param {string[]} names Tool names.
 * @returns {object} A stand-in for `ResolvedToolSet`.
 */
export function stepAdmission(host, names) {
  const admitted = new Map(names.map((name) => [name, host.ctx.tools.get(name)]))
  return { view: () => admitted }
}
