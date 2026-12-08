/**
 * Host half of the MCP Retry bundle: a profile-wide `tools/execute` wrapper
 * that reconnects an MCP server when its session expires.
 *
 * A stateful Streamable HTTP MCP server forgets its sessions when it restarts
 * or when they idle out. DSH's MCP bridge then fails every call with
 * `Session not found. Please re-initialize.` and never recovers on its own: the
 * connection supervisor only reconnects after the transport closes, and an
 * HTTP 404 does not close it. Until now the only way back was toggling the
 * server off and on.
 *
 * This plugin watches every MCP tool call (`mcp__<server>__<tool>`, whatever
 * mounted the server):
 *
 * 1. A call fails with a session-invalid message. Sibling calls still in
 *    flight are left to fail with their own reason.
 * 2. The server is reconnected once, and every call failing on it meanwhile
 *    joins that recovery:
 *    - with the transport patch, the dead transport is closed and the MCP
 *      client's own supervisor reconnects (new session, no plugin restart);
 *    - otherwise the MCP client entry is restarted with its current config.
 * 3. Once the server's tools are registered again, the call fails with a clear
 *    message: the session had expired, the server is back, call the tool again.
 *
 * The call is not replayed inside the same step on purpose: the step admitted
 * the tool definition that failed, and the reconnect registers a new one.
 *
 * Configuration lives in the plugin row's `config`; see {@link DEFAULT_CONFIG}.
 *
 * @module @local/dsh-mcp-retry
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { classifyFailure, compilePatterns, DEFAULT_SESSION_PATTERNS, parseMcpTool } from './lib/classify.js'
import { listMcpEntries } from './lib/entries.js'
import { createRecovery } from './lib/recovery.js'
import { installTransportPatch } from './lib/transport-patch.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'mcp-retry'

/** Services required for the wrapper. */
export const inject = ['tools']

/** Module specifier of the SDK whose transport the native path patches. */
const SDK_SPECIFIER = '@modelcontextprotocol/client'

/**
 * Default plugin config.
 *
 * | Field | Meaning |
 * |---|---|
 * | `enabled` | Watch MCP tool calls at all. |
 * | `nativeReconnect` | Close the dead transport so the MCP client reconnects by itself. |
 * | `nativeGraceMs` | How long to wait for that reconnect before restarting the MCP client entry. |
 * | `recentMs` | How recent a transport expiry must be to count for a failing call. |
 * | `reconnectTimeoutMs` | Total wait for the server's tools to be registered again. |
 * | `drainTimeoutMs` | Wait for sibling in-flight calls to settle before a restart. |
 * | `closeGraceMs` | Wait for in-flight HTTP requests to settle before closing the transport. |
 * | `cooldownMs` | Minimum time between two automatic restarts of one server without a successful call in between. |
 * | `patterns` | Extra regex sources treated as "session invalid". |
 * | `replacePatterns` | Use only `patterns` instead of adding them to the built-in list. |
 */
export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  nativeReconnect: true,
  nativeGraceMs: 8000,
  recentMs: 10000,
  reconnectTimeoutMs: 30000,
  drainTimeoutMs: 2000,
  closeGraceMs: 1500,
  cooldownMs: 60000,
  patterns: [],
  replacePatterns: false,
})

/** Config fields that are millisecond budgets. */
const DURATIONS = Object.freeze(['nativeGraceMs', 'recentMs', 'reconnectTimeoutMs', 'drainTimeoutMs', 'closeGraceMs', 'cooldownMs'])

/** Config fields that are switches. */
const SWITCHES = Object.freeze(['enabled', 'nativeReconnect', 'replacePatterns'])

/**
 * Validate the plugin row's config and fill in the defaults.
 * @param {unknown} input Raw `config` of the plugin row.
 * @returns {Readonly<Record<string, unknown>>} The frozen resolved config.
 * @throws {TypeError} When a field has the wrong type or is unknown.
 */
export function resolveConfig(input) {
  if (input === undefined || input === null) return DEFAULT_CONFIG
  if (typeof input !== 'object' || Array.isArray(input)) throw new TypeError('mcp-retry: config must be an object')
  const config = {}
  for (const [key, fallback] of Object.entries(DEFAULT_CONFIG)) {
    config[key] = input[key] === undefined ? fallback : input[key]
  }
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(DEFAULT_CONFIG, key)) throw new TypeError(`mcp-retry: config.${key} is not a mcp-retry option`)
  }
  for (const key of DURATIONS) {
    if (typeof config[key] !== 'number' || !Number.isFinite(config[key]) || config[key] < 0) {
      throw new TypeError(`mcp-retry: config.${key} must be a non-negative number of milliseconds`)
    }
  }
  for (const key of SWITCHES) {
    if (typeof config[key] !== 'boolean') throw new TypeError(`mcp-retry: config.${key} must be a boolean`)
  }
  if (!Array.isArray(config.patterns) || config.patterns.some((source) => typeof source !== 'string')) {
    throw new TypeError('mcp-retry: config.patterns must be an array of regex sources')
  }
  return Object.freeze(config)
}

/**
 * Diagnostic sink that works with or without a Cordis logger.
 * @param {object} ctx Host context.
 * @returns {{info: Function, warn: Function, error: Function}} The sink.
 */
function loggerOf(ctx) {
  const logger = ctx.logger
  const level = (name, fallback) => (typeof logger?.[name] === 'function'
    ? logger[name].bind(logger)
    : (...args) => console[fallback](...args))
  return { info: level('info', 'log'), warn: level('warn', 'warn'), error: level('error', 'error') }
}

/**
 * Build the `tools/execute` listener.
 * @param {object} parts Listener inputs.
 * @param {object} parts.ctx Host context with the tool registry.
 * @param {object} parts.coordinator Recovery coordinator.
 * @param {RegExp[]} parts.patterns Compiled session-invalid expressions.
 * @param {{error: Function}} parts.log Diagnostic sink.
 * @param {() => string[]} parts.servers Names of the configured MCP servers.
 * @returns {(exec: object, next: () => Promise<object>) => Promise<object>} The waterfall listener.
 */
export function createWrapper({ ctx, coordinator, patterns, log, servers }) {
  return async function onExecute(exec, next) {
    if (typeof exec?.name !== 'string' || !exec.name.startsWith('mcp__')) return next()
    const parsed = parseMcpTool(exec.name, servers())
    if (parsed === undefined) return next()
    const { server } = parsed
    let failedDef
    try {
      failedDef = ctx.tools.get(exec.name, exec.agent, exec.toolSet)
    } catch {
      failedDef = undefined
    }
    coordinator.enter(server)
    let result
    try {
      result = await next()
    } finally {
      coordinator.exit(server)
    }
    if (result === null || typeof result !== 'object' || result.isError !== true) {
      coordinator.markHealthy(server)
      return result
    }
    let failure
    try {
      failure = classifyFailure(result, patterns)
    } catch (error) {
      log.error(`mcp-retry: classifying a failure of "${exec.name}" threw: ${error instanceof Error ? error.message : String(error)}`)
      return result
    }
    if (failure === undefined) {
      // The server answered something else, so its session is alive: re-arms restarts.
      coordinator.markHealthy(server)
      return result
    }
    try {
      const outcome = await coordinator.handle({
        server,
        toolName: exec.name,
        scope: exec.agent,
        failedDef,
        failure,
        original: result,
        signal: exec.signal,
      })
      return outcome?.result ?? result
    } catch (error) {
      // A cancelled caller keeps the pipeline's own cancellation outcome.
      if (exec.signal?.aborted === true) throw error
      log.error(`mcp-retry: recovering "${server}" after a session failure threw: ${error instanceof Error ? error.message : String(error)}`)
      return result
    }
  }
}

/**
 * Whether the SDK copy this plugin can import is the one the MCP bridge uses.
 *
 * The native path patches a class prototype; it only helps when both plugins
 * share the module instance. Purely diagnostic.
 * @param {object} ctx Host context.
 * @returns {string|undefined} A one-line finding, or undefined when it cannot be told.
 */
function sdkIdentity(ctx) {
  try {
    const packages = ctx.get('pluginPackages')
    const installDir = process.env.DSH_INSTALL_DIR
    if (typeof packages?.packageOf !== 'function' || installDir === undefined) return undefined
    const mine = packages.packageOf(SDK_SPECIFIER, import.meta.url)?.dir
    const theirs = packages.packageOf(SDK_SPECIFIER, pathToFileURL(join(installDir, 'package.json')).href)?.dir
    if (mine === undefined || theirs === undefined) return undefined
    return mine === theirs ? 'the patched SDK is the MCP bridge\'s own module' : `the patched SDK copy differs from the installation's (${mine} vs ${theirs})`
  } catch {
    return undefined
  }
}

/**
 * Register the wrapper and, when enabled, the transport patch.
 * @param {object} ctx Host context.
 * @param {unknown} input Raw config of the plugin row.
 */
export function apply(ctx, input) {
  const config = resolveConfig(input)
  if (!config.enabled) return
  const log = loggerOf(ctx)
  const patterns = compilePatterns(config.replacePatterns ? config.patterns : [...DEFAULT_SESSION_PATTERNS, ...config.patterns])
  let patch
  const coordinator = createRecovery({ ctx, config, getPatch: () => patch, log })
  ctx.on('tools/execute', createWrapper({
    ctx,
    coordinator,
    patterns,
    log,
    servers: () => listMcpEntries(ctx).map((item) => item.serverName),
  }), { prepend: true })

  if (!config.nativeReconnect) {
    log.info('mcp-retry: native reconnect is off; expired sessions restart the MCP client entry')
    return
  }
  let disposed = false
  ctx.effect(() => () => {
    disposed = true
    patch?.dispose()
  }, 'mcp-retry.transport-patch')
  void installTransportPatch({
    patterns,
    closeGraceMs: config.closeGraceMs,
    log,
    onExpired: () => log.info('mcp-retry: closing the transport of an expired MCP session; the MCP client reconnects on its own'),
  }).then((installed) => {
    if (disposed) {
      installed.dispose?.()
      return
    }
    patch = installed
    if (installed.installed === false) {
      log.warn(`mcp-retry: native reconnect is unavailable (${installed.reason}); expired sessions restart the MCP client entry`)
      return
    }
    const identity = sdkIdentity(ctx)
    log.info(`mcp-retry: native reconnect is enabled${identity === undefined ? '' : `; ${identity}`}`)
  })
}
