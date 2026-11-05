/**
 * Host half of the MCP Settings bundle: a small management surface over the
 * shipped `@deepseek-ai/dsh-mcp-client` plugin, plus a session-permission
 * switch over the shipped `@deepseek-ai/dsh-permission-presets` service.
 *
 * The profile ships eight disabled MCP client rows (`mcp-server-1` … `mcp-server-8`).
 * Each row is a real Loader entry, so enabling one connects its server and
 * exposes its tools as `mcp__<serverName>__<tool>`. This plugin turns those
 * rows into a manageable inventory:
 *
 * - `GET/POST /mcp-settings` — the browser route used by the Settings page.
 * - `mcp_server_list` / `mcp_server_save` / `mcp_server_toggle` /
 *   `mcp_server_remove` — agent tools over the same functions.
 *
 * On top of that it exposes a one-switch permission surface:
 *
 * - `POST /session-permissions` — the browser route used by the Settings page.
 * - `session_permissions_state` / `session_permissions_apply` — agent tools.
 * - The default preset for future sessions is persisted through the harness
 *   `settings` service (`mutate("permission", …)` over the volatile
 *   `defaultPreset` field); live sessions are switched through the
 *   `permissionPresets` service, which appends the canonical permission
 *   events. Stored (closed) sessions keep their recorded permission when
 *   reopened; they are reported, not rewritten.
 *
 * Persistence is owned by the harness itself: `configEditor.edit()` writes the
 * config override into the profile patch and reloads the entry, and
 * `pluginManager.setPluginEnabled()` writes the `disabled` override. Nothing
 * here writes profile files directly.
 *
 * @module @local/dsh-mcp-settings
 */
import { setTimeout as delay } from 'node:timers/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readdir } from 'node:fs/promises'

/** Cordis plugin identity. */
export const name = 'mcp-settings'

/** Services required for management. */
export const inject = ['tools', 'configEditor', 'pluginManager']

/** Browser route owned by this plugin. */
export const ROUTE = '/mcp-settings'

/** Browser route for the session-permission switch. */
export const PERMISSION_ROUTE = '/session-permissions'

/** Loader entry id of the shipped permission-presets row (the settings ns). */
const PERMISSION_NS = 'permission'

/** Stored session log file names, e.g. `session.v4.jsonl.zstd`. */
const SESSION_LOG = /^session\.v\d+\.jsonl\.zstd$/

/** Shipped MCP client module each slot row points at. */
const MODULE = '@deepseek-ai/dsh-mcp-client'

/** Slot row ids this plugin manages. */
const SLOT_ID = /^mcp-server-(\d+)$/

/** `@deepseek-ai/dsh-mcp-client` server-name contract. */
const SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/

/** Bound on one connectivity probe. */
const PROBE_TIMEOUT_MS = 30000

/** Fiber states from Cordis; the numeric values are stable cross-package. */
const ACTIVE = 2
const FAILED = 3

/**
 * Slot number of a managed entry.
 * @param {object} entry Loader entry.
 * @returns {number|undefined} 1-based slot number.
 */
function slotOf(entry) {
  const match = SLOT_ID.exec(entry.options.id)
  return match === null ? undefined : Number(match[1])
}

/**
 * The inert config a freed slot returns to: a local command that exits at
 * once, so an accidental enable costs one failed connection and no process.
 * @param {number} slot Slot number.
 * @returns {object} Valid stdio MCP client config.
 */
function dummyConfig(slot) {
  return {
    serverName: `mcp-slot-${slot}`,
    transport: 'stdio',
    command: 'cmd.exe',
    args: ['/c', 'exit'],
    reconnect: { enabled: false },
  }
}

/**
 * Whether a config is still the inert placeholder of its slot.
 * @param {object|undefined} config Raw config.
 * @param {number} slot Slot number.
 * @returns {boolean} True for an untouched slot.
 */
function isDummy(config, slot) {
  return config !== undefined
    && config.serverName === `mcp-slot-${slot}`
    && config.command === 'cmd.exe'
    && Array.isArray(config.args)
    && config.args[0] === '/c'
    && config.args[1] === 'exit'
}

/**
 * Project one Cordis fiber state into a stable label.
 * @param {number|undefined} state Fiber state.
 * @returns {string|null} Phase label.
 */
function phaseOf(state) {
  if (state === ACTIVE) return 'active'
  if (state === FAILED) return 'failed'
  if (state === 0) return 'pending'
  if (state === 1) return 'loading'
  if (state === 4) return 'disposed'
  return null
}

/**
 * Every managed slot entry in slot order.
 * @param {object} ctx Host context.
 * @returns {object[]} Loader entries.
 */
function slotEntries(ctx) {
  return ctx.configEditor.entries()
    .filter((entry) => entry.options.name === MODULE && SLOT_ID.test(entry.options.id))
    .sort((left, right) => slotOf(left) - slotOf(right))
}

/**
 * Find one managed slot entry.
 * @param {object} ctx Host context.
 * @param {number} slot Slot number.
 * @returns {object|undefined} Loader entry.
 */
function slotEntry(ctx, slot) {
  return slotEntries(ctx).find((entry) => slotOf(entry) === slot)
}

/**
 * Count the tools one server currently contributes to the root tool registry.
 * @param {object} ctx Host context.
 * @param {string} serverName MCP server namespace.
 * @returns {number} Tool count.
 */
function toolCount(ctx, serverName) {
  if (typeof serverName !== 'string' || serverName === '') return 0
  try {
    const prefix = `mcp__${serverName}__`
    return ctx.tools.schemas().filter((schema) => typeof schema.name === 'string' && schema.name.startsWith(prefix)).length
  } catch {
    return 0
  }
}

/**
 * Detached config projection.
 * @param {object|undefined} config Raw config.
 * @param {boolean} mask Replace environment and header values with a marker.
 * @returns {object} Config safe to return.
 */
function projectConfig(config, mask) {
  const source = config !== undefined && typeof config === 'object' ? config : {}
  const pairs = (value) => {
    if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) return {}
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = mask ? '***' : String(item)
    return out
  }
  return {
    serverName: typeof source.serverName === 'string' ? source.serverName : '',
    transport: source.transport === 'streamable-http' ? 'streamable-http' : 'stdio',
    ...source.transport === 'streamable-http'
      ? {
        url: typeof source.url === 'string' ? source.url : '',
        headers: pairs(source.headers),
      }
      : {
        command: typeof source.command === 'string' ? source.command : '',
        args: Array.isArray(source.args) ? source.args.map(String) : [],
        cwd: typeof source.cwd === 'string' ? source.cwd : '',
        env: pairs(source.env),
      },
    ...typeof source.toolCallTimeoutMs === 'number' ? { toolCallTimeoutMs: source.toolCallTimeoutMs } : {},
  }
}

/**
 * Complete management state.
 * @param {object} ctx Host context.
 * @param {boolean} mask Hide environment and header values.
 * @returns {{slots: object[], free: number, total: number}} State for the route or a tool.
 */
function stateOf(ctx, mask) {
  const slots = slotEntries(ctx).map((entry) => {
    const slot = slotOf(entry)
    const config = entry.options.config
    const configured = !isDummy(config, slot)
    return {
      slot,
      entryId: entry.id,
      configured,
      enabled: !entry.disabled,
      phase: phaseOf(entry.fiber?.state),
      tools: configured ? toolCount(ctx, config?.serverName) : 0,
      config: projectConfig(config, mask),
    }
  })
  return {
    slots,
    free: slots.filter((slot) => !slot.configured).length,
    total: slots.length,
  }
}

/**
 * Validate and normalize one submitted config.
 * @param {unknown} input Browser or agent payload.
 * @returns {object} Config accepted by `@deepseek-ai/dsh-mcp-client`.
 */
function buildConfig(input) {
  let value = input
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      throw new TypeError('config must be an object')
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('config must be an object')
  input = value
  const serverName = typeof input.serverName === 'string' ? input.serverName.trim() : ''
  if (!SERVER_NAME.test(serverName)) throw new TypeError('serverName must match [A-Za-z0-9_-]{1,32}')
  const transport = input.transport
  if (transport !== 'stdio' && transport !== 'streamable-http') throw new TypeError('transport must be stdio or streamable-http')
  const config = { serverName, transport }
  if (transport === 'stdio') {
    const command = typeof input.command === 'string' ? input.command.trim() : ''
    if (command === '') throw new TypeError('command is required for a stdio server')
    config.command = command
    if (Array.isArray(input.args)) {
      const args = input.args.map(String).filter((arg) => arg !== '')
      if (args.length > 0) config.args = args
    }
    if (typeof input.cwd === 'string' && input.cwd.trim() !== '') config.cwd = input.cwd.trim()
    const env = normalizePairs(input.env)
    if (env !== undefined) config.env = env
  } else {
    const url = typeof input.url === 'string' ? input.url.trim() : ''
    if (!/^https?:\/\//i.test(url)) throw new TypeError('url must start with http:// or https://')
    config.url = url
    const headers = normalizePairs(input.headers)
    if (headers !== undefined) config.headers = headers
  }
  if (input.toolCallTimeoutMs !== undefined && input.toolCallTimeoutMs !== null && input.toolCallTimeoutMs !== '') {
    const timeout = Number(input.toolCallTimeoutMs)
    if (!Number.isFinite(timeout) || timeout <= 0) throw new TypeError('toolCallTimeoutMs must be a positive number')
    config.toolCallTimeoutMs = timeout
  }
  return config
}

/**
 * Normalize a string-valued map field.
 * @param {unknown} value Submitted map.
 * @returns {Record<string, string>|undefined} Map, or undefined when empty.
 */
function normalizePairs(value) {
  if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    const name = String(key).trim()
    if (name !== '') out[name] = String(item)
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/**
 * Temporary server namespace for a probe entry. The real entry may already own
 * the configured `serverName`, and `mcp-client` rejects duplicate names in one
 * scope, so a probe connects under a throwaway namespace that cannot clash.
 * @param {string} serverName Configured server name.
 * @returns {string} Probe namespace within the 32-character contract.
 */
function probeNameFor(serverName) {
  const base = SERVER_NAME.test(serverName) ? serverName : 'mcp'
  return `${base.slice(0, 20)}_probe_${Math.random().toString(36).slice(2, 6)}`.slice(0, 32)
}

/**
 * Flatten a nested error chain into one diagnostic line.
 * @param {unknown} error Thrown value, usually a startup error with a cause.
 * @returns {string} Message chain.
 */
function describeError(error) {
  const parts = []
  let current = error
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    const message = typeof current === 'object' && typeof current.message === 'string'
      ? current.message
      : String(current)
    if (message !== '' && !parts.includes(message)) parts.push(message)
    if (typeof current === 'object' && 'code' in current && typeof current.code === 'string' && current.code !== '') {
      if (!parts.includes(current.code)) parts.push(current.code)
    }
    current = typeof current === 'object' ? current.cause : undefined
  }
  return parts.join(' → ') || 'unknown error'
}

/**
 * Mount a short-lived MCP client entry, wait for its initial connection, and
 * report the outcome. The probe is an in-memory Loader entry: it is never
 * written to the profile, never touches the managed slot's enabled state, and
 * is removed again before this function settles.
 * @param {object} ctx Host context.
 * @param {{slot?: number, config?: object}} request Slot to test or an unsaved config.
 * @returns {Promise<{ok: boolean, tools: number, phase: string, message: string}>} Probe outcome.
 */
async function testConnection(ctx, request) {
  const loader = ctx.get('loader')
  if (loader === undefined) throw new Error('the loader service is unavailable')
  if (request.slot === undefined && request.config === undefined) throw new Error('pass a slot or a config to test')
  let config
  if (request.slot !== undefined) {
    const slot = Number(request.slot)
    const entry = slotEntry(ctx, slot)
    if (entry === undefined) throw new Error(`unknown MCP slot ${slot}`)
    const stored = entry.options.config
    if (isDummy(stored, slot)) throw new Error('configure this slot before testing it')
    config = { ...stored }
  } else {
    config = buildConfig(request.config)
  }
  const probeName = probeNameFor(config.serverName)
  const probe = {
    ...config,
    serverName: probeName,
    failOnStartupError: true,
    reconnect: { enabled: false },
  }
  let entryId
  try {
    entryId = await loader.create({ name: MODULE, config: probe })
  } catch (error) {
    return { ok: false, tools: 0, phase: 'failed', message: describeError(error) }
  }
  const entry = loader.resolve(entryId)
  const fiber = entry?.fiber
  if (fiber === undefined) {
    try { loader.remove(entryId) } catch { /* already gone */ }
    return { ok: false, tools: 0, phase: 'failed', message: 'the probe MCP client did not load' }
  }
  const settled = fiber.await()
  settled.catch(() => {})
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), PROBE_TIMEOUT_MS)
  })
  try {
    const outcome = await Promise.race([
      settled.then(() => ({ ok: true }), (error) => ({ error })),
      timeout,
    ])
    if (outcome.timedOut === true) {
      return { ok: false, tools: 0, phase: 'timeout', message: `the connection test did not finish within ${PROBE_TIMEOUT_MS / 1000}s` }
    }
    if (outcome.error !== undefined) {
      return { ok: false, tools: 0, phase: 'failed', message: describeError(outcome.error) }
    }
    return { ok: true, tools: toolCount(ctx, probeName), phase: 'active', message: '' }
  } finally {
    clearTimeout(timer)
    try { loader.remove(entryId) } catch { /* already gone */ }
  }
}

/**
 * Reject a server name already owned by another configured slot.
 * @param {object} ctx Host context.
 * @param {object} entry Slot being saved.
 * @param {object} config Candidate config.
 */
function assertUnique(ctx, entry, config) {
  for (const other of slotEntries(ctx)) {
    if (other.options.id === entry.options.id) continue
    const slot = slotOf(other)
    if (isDummy(other.options.config, slot)) continue
    if (other.options.config?.serverName === config.serverName) {
      throw new Error(`serverName "${config.serverName}" is already used by slot ${slot}`)
    }
  }
}

/**
 * Wait until one entry's plugin fiber is active.
 * @param {object} ctx Host context.
 * @param {string} entryId Loader entry id.
 * @param {number} timeoutMs Deadline.
 * @returns {Promise<object>} Active entry.
 */
async function waitActive(ctx, entryId, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const entry = ctx.configEditor.entries().find((candidate) => candidate.id === entryId)
    if (entry?.fiber?.state === ACTIVE) return entry
    await delay(100)
  }
  throw new Error('the MCP entry did not activate; check the Host log for its connection error')
}

/** Serialize management operations so two saves cannot race the patch file. */
let operationTail = Promise.resolve()

/**
 * Queue one management operation.
 * @param {() => Promise<any>} operation Work to serialize.
 * @returns {Promise<any>} Operation result.
 */
function enqueue(operation) {
  const result = operationTail.then(operation, operation)
  operationTail = result.then(() => undefined, () => undefined)
  return result
}

/**
 * Persist one config, enabling the slot first when it is disabled.
 * @param {object} ctx Host context.
 * @param {number} slot Slot number.
 * @param {object} input Submitted config.
 * @returns {Promise<object>} New management state.
 */
async function save(ctx, slot, input) {
  let entry = slotEntry(ctx, slot)
  if (entry === undefined) throw new Error(`unknown MCP slot ${slot}`)
  const config = buildConfig(input)
  assertUnique(ctx, entry, config)
  if (entry.disabled) {
    await enableEntry(ctx, entry)
    entry = slotEntry(ctx, slot)
    if (entry === undefined) throw new Error(`MCP slot ${slot} disappeared while enabling`)
  }
  await ctx.configEditor.edit(entry, () => config)
  const live = ctx.configEditor.entries().find((candidate) => candidate.id === entry.id)
  if (live !== undefined) await waitActive(ctx, live.id).catch(() => undefined)
  return stateOf(ctx, false)
}

/**
 * Enable one slot and wait for activation.
 * @param {object} ctx Host context.
 * @param {object} entry Slot entry.
 */
async function enableEntry(ctx, entry) {
  const result = await ctx.pluginManager.setPluginEnabled(entry.id, true)
  if (result !== undefined && result.application === 'failed') {
    throw new Error(result.error?.diagnostic ?? 'the Host refused to enable the MCP entry')
  }
  await waitActive(ctx, entry.id)
}

/**
 * Enable or disable one slot.
 * @param {object} ctx Host context.
 * @param {number} slot Slot number.
 * @param {boolean} enabled Target state.
 * @returns {Promise<object>} New management state.
 */
async function toggle(ctx, slot, enabled) {
  const entry = slotEntry(ctx, slot)
  if (entry === undefined) throw new Error(`unknown MCP slot ${slot}`)
  if (enabled) {
    await enableEntry(ctx, entry)
  } else {
    await ctx.pluginManager.setPluginEnabled(entry.id, false)
  }
  return stateOf(ctx, false)
}

/**
 * Return a slot to its inert disabled placeholder.
 * @param {object} ctx Host context.
 * @param {number} slot Slot number.
 * @returns {Promise<object>} New management state.
 */
async function remove(ctx, slot) {
  let entry = slotEntry(ctx, slot)
  if (entry === undefined) throw new Error(`unknown MCP slot ${slot}`)
  if (entry.disabled) {
    await enableEntry(ctx, entry)
    entry = slotEntry(ctx, slot)
    if (entry === undefined) throw new Error(`MCP slot ${slot} disappeared while clearing`)
  }
  await ctx.configEditor.edit(entry, () => dummyConfig(slot))
  await ctx.pluginManager.setPluginEnabled(entry.id, false)
  return stateOf(ctx, false)
}

/**
 * The live `permissionPresets` service, or a thrown explanation.
 * @param {object} ctx Host context.
 * @returns {object} PermissionPresetService.
 */
function presetsOf(ctx) {
  const presets = ctx.get('permissionPresets')
  if (presets === undefined) throw new Error('the permission-presets service is not composed in this profile')
  return presets
}

/**
 * Distinct live sessions with their effective preset.
 * @param {object} ctx Host context.
 * @param {object} presets PermissionPresetService.
 * @returns {{sessionId: string, preset: string}[]} Live sessions in agent order.
 */
function liveSessionsOf(ctx, presets) {
  const seen = new Set()
  const out = []
  for (const agent of ctx.get('agents')?.list() ?? []) {
    const session = agent.session
    if (session === undefined || seen.has(session.id)) continue
    seen.add(session.id)
    let preset = 'unknown'
    try {
      preset = presets.current(session)
    } catch { /* projection not ready for this session */ }
    out.push({ sessionId: session.id, preset })
  }
  return out
}

/**
 * Best-effort count of stored session logs under the DSH home. Display only:
 * closed sessions keep their recorded permission when reopened.
 * @returns {Promise<number|null>} Stored log count, or null when the directory cannot be read.
 */
async function countStoredSessions() {
  try {
    const root = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'sessions')
    const entries = await readdir(root, { recursive: true, withFileTypes: true })
    return entries.filter((entry) => entry.isFile() && SESSION_LOG.test(entry.name)).length
  } catch {
    return null
  }
}

/**
 * Complete permission-switch state: preset catalog, live sessions, stored count.
 * @param {object} ctx Host context.
 * @returns {Promise<object>} State for the route or a tool.
 */
async function permissionStateOf(ctx) {
  const presets = presetsOf(ctx)
  const catalog = presets.catalog()
  const storedCount = await countStoredSessions()
  return {
    catalog: {
      options: catalog.options,
      defaultOptions: catalog.defaultOptions,
      defaultPreset: catalog.defaultPreset,
    },
    live: liveSessionsOf(ctx, presets),
    ...(storedCount === null ? {} : { storedCount }),
  }
}

/**
 * Apply one preset as the default for future sessions and, when requested, to
 * every live session. The default write goes through the harness settings
 * service (volatile `defaultPreset` on the `permission` entry); live sessions
 * are switched through `permissionPresets.set()`, which appends the canonical
 * permission events. Stored sessions are never rewritten.
 * @param {object} ctx Host context.
 * @param {{preset?: unknown, applyToLive?: unknown}} request Submitted payload.
 * @returns {Promise<object>} Outcome summary.
 */
async function applyPermissions(ctx, request) {
  const presets = presetsOf(ctx)
  const preset = typeof request.preset === 'string' ? request.preset.trim() : ''
  const catalog = presets.catalog()
  const eligible = catalog.defaultOptions.map((option) => option.value)
  if (!eligible.includes(preset)) {
    throw new Error(`preset must be one of the default-eligible presets: ${eligible.join(', ')}`)
  }
  presets.resolve(preset)
  const settings = ctx.get('settings')
  if (settings === undefined) throw new Error('the settings service is not composed in this profile')
  await settings.mutate(PERMISSION_NS, [{ op: 'set', path: ['defaultPreset'], value: preset }])
  const switched = []
  if (request.applyToLive === true) {
    const seen = new Set()
    for (const agent of ctx.get('agents')?.list() ?? []) {
      const session = agent.session
      if (session === undefined || seen.has(session.id)) continue
      seen.add(session.id)
      presets.set(session, preset)
      switched.push({ sessionId: session.id, preset })
    }
  }
  const storedCount = await countStoredSessions()
  return {
    defaultPreset: presets.catalog().defaultPreset,
    switched,
    ...(storedCount === null ? {} : { storedCount }),
    storedNote: 'stored sessions keep their recorded permission when reopened',
  }
}

/**
 * Answer one session-permission request.
 * @param {object} ctx Context with `connection`.
 * @param {import('node:http').IncomingMessage} req Request.
 * @param {import('node:http').ServerResponse} res Response.
 */
async function handlePermission(ctx, req, res) {
  const connection = ctx.get('connection')
  const rejection = connection === undefined ? 503 : connection.requestRejection(req)
  if (rejection !== undefined) {
    res.statusCode = rejection
    res.end()
    return
  }
  if (req.method !== 'POST') {
    res.statusCode = 405
    res.setHeader('allow', 'POST')
    res.end()
    return
  }
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) {
    sendJson(res, 415, { ok: false, error: 'content-type must be application/json' })
    return
  }
  const body = await readBoundedBody(req, 131072)
  if (body === null) {
    sendJson(res, 413, { ok: false, error: 'request body is too large' })
    return
  }
  let request
  try {
    request = JSON.parse(body)
  } catch {
    sendJson(res, 400, { ok: false, error: 'request body is not valid JSON' })
    return
  }
  const action = request !== null && typeof request === 'object' ? request.action : undefined
  try {
    if (action === 'state') {
      sendJson(res, 200, { ok: true, ...(await permissionStateOf(ctx)) })
      return
    }
    if (action === 'apply') {
      const result = await applyPermissions(ctx, request)
      sendJson(res, 200, { ok: true, result, ...(await permissionStateOf(ctx)) })
      return
    }
    throw new Error('unknown action')
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

/** Send one JSON response without caching. */
function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/**
 * Read a bounded UTF-8 body.
 * @param {import('node:http').IncomingMessage} req Request.
 * @param {number} limit Byte ceiling.
 * @returns {Promise<string|null>} Body text, or null past the ceiling.
 */
function readBoundedBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        done = true
        resolve(null)
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!done) resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (error) => {
      if (done) return
      done = true
      reject(error)
    })
  })
}

/**
 * Answer one management request.
 * @param {object} ctx Context with `connection`.
 * @param {import('node:http').IncomingMessage} req Request.
 * @param {import('node:http').ServerResponse} res Response.
 */
async function handle(ctx, req, res) {
  const connection = ctx.get('connection')
  const rejection = connection === undefined ? 503 : connection.requestRejection(req)
  if (rejection !== undefined) {
    res.statusCode = rejection
    res.end()
    return
  }
  if (req.method !== 'POST') {
    res.statusCode = 405
    res.setHeader('allow', 'POST')
    res.end()
    return
  }
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) {
    sendJson(res, 415, { ok: false, error: 'content-type must be application/json' })
    return
  }
  const body = await readBoundedBody(req, 131072)
  if (body === null) {
    sendJson(res, 413, { ok: false, error: 'request body is too large' })
    return
  }
  let request
  try {
    request = JSON.parse(body)
  } catch {
    sendJson(res, 400, { ok: false, error: 'request body is not valid JSON' })
    return
  }
  const action = request !== null && typeof request === 'object' ? request.action : undefined
  try {
    if (action === 'state') {
      sendJson(res, 200, { ok: true, ...stateOf(ctx, false) })
      return
    }
    if (action === 'test') {
      const probe = request.slot !== undefined ? { slot: Number(request.slot) } : { config: request.config }
      const result = await enqueue(() => testConnection(ctx, probe))
      sendJson(res, 200, { ok: true, result, ...stateOf(ctx, false) })
      return
    }
    const slot = Number(request.slot)
    if (!Number.isInteger(slot) || slot <= 0) throw new Error('slot must be a positive integer')
    let state
    if (action === 'save') state = await enqueue(() => save(ctx, slot, request.config))
    else if (action === 'enable' || action === 'disable') state = await enqueue(() => toggle(ctx, slot, action === 'enable'))
    else if (action === 'remove') state = await enqueue(() => remove(ctx, slot))
    else throw new Error('unknown action')
    sendJson(res, 200, { ok: true, ...state })
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

/** Structured state used by the agent tools. */
const STATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    slots: { type: 'array', items: { type: 'object', additionalProperties: true } },
    free: { type: 'number' },
    total: { type: 'number' },
  },
  required: ['slots', 'free', 'total'],
}

/** One connectivity-probe result. */
const TEST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    tools: { type: 'number' },
    phase: { type: 'string' },
    message: { type: 'string' },
  },
  required: ['ok', 'tools', 'phase', 'message'],
}

/**
 * Register the management tools and the browser route.
 * @param {object} ctx Host context.
 */
export function apply(ctx) {
  const stateTool = (definition) => ctx.tools.register(definition)
  stateTool({
    name: 'mcp_server_list',
    description: 'List the managed MCP server slots, their transport, enabled state, activation phase, and how many tools each server currently contributes. Secret environment and header values are masked.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: STATE_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: JSON.stringify({
          ...value,
          slots: value.slots.map((slot) => ({
            slot: slot.slot,
            serverName: slot.config.serverName,
            transport: slot.config.transport,
            configured: slot.configured,
            enabled: slot.enabled,
            phase: slot.phase,
            tools: slot.tools,
          })),
        }, undefined, 2),
      }],
    },
    execute: () => stateOf(ctx, true),
    presentCall: () => ({ card: 'generic', title: 'List MCP servers', kind: 'read' }),
  })
  stateTool({
    name: 'mcp_server_save',
    description: 'Configure one managed MCP server slot and enable it. The config is a @deepseek-ai/dsh-mcp-client config object: { serverName, transport: "stdio", command, args?, env?, cwd? } or { serverName, transport: "streamable-http", url, headers? }. Writes the profile patch through the harness config editor and reloads the server.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        slot: { type: 'number', description: 'Managed slot number from mcp_server_list.' },
        config: { type: 'object', additionalProperties: true, description: 'MCP client config to persist and activate.' },
      },
      required: ['slot', 'config'],
    },
    output: {
      schema: STATE_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: JSON.stringify(value.slots.map((slot) => ({
          slot: slot.slot,
          serverName: slot.config.serverName,
          enabled: slot.enabled,
          phase: slot.phase,
          tools: slot.tools,
        })), undefined, 2),
      }],
    },
    execute: (args) => enqueue(() => save(ctx, Number(args.slot), args.config)).then((value) => stateOf(ctx, true)),
    presentCall: (args) => ({ card: 'generic', title: `Configure MCP server on slot ${args.slot}`, kind: 'other' }),
  })
  stateTool({
    name: 'mcp_server_toggle',
    description: 'Enable or disable one configured MCP server slot without changing its config.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        slot: { type: 'number', description: 'Managed slot number from mcp_server_list.' },
        enabled: { type: 'boolean', description: 'True to enable, false to disable.' },
      },
      required: ['slot', 'enabled'],
    },
    output: {
      schema: STATE_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value.slots.map((slot) => ({ slot: slot.slot, serverName: slot.config.serverName, enabled: slot.enabled, phase: slot.phase, tools: slot.tools })), undefined, 2) }],
    },
    execute: (args) => enqueue(() => toggle(ctx, Number(args.slot), args.enabled === true)).then(() => stateOf(ctx, true)),
    presentCall: (args) => ({ card: 'generic', title: `${args.enabled === true ? 'Enable' : 'Disable'} MCP slot ${args.slot}`, kind: 'other' }),
  })
  stateTool({
    name: 'mcp_server_remove',
    description: 'Return one managed MCP server slot to its inert disabled placeholder, disconnecting the server and freeing the slot.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        slot: { type: 'number', description: 'Managed slot number from mcp_server_list.' },
      },
      required: ['slot'],
    },
    output: {
      schema: STATE_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value.slots.map((slot) => ({ slot: slot.slot, serverName: slot.config.serverName, configured: slot.configured, enabled: slot.enabled, phase: slot.phase, tools: slot.tools })), undefined, 2) }],
    },
    execute: (args) => enqueue(() => remove(ctx, Number(args.slot))).then(() => stateOf(ctx, true)),
    presentCall: (args) => ({ card: 'generic', title: `Remove MCP slot ${args.slot}`, kind: 'other' }),
  })
  stateTool({
    name: 'mcp_server_test',
    description: 'Test the connection to one configured MCP server slot, or to an unsaved config, without changing any slot state. Mounts a short-lived in-memory MCP client, waits for its initial connection and tool discovery, removes it, and reports success plus the discovered tool count, or the connection error. Returns within about 30 seconds.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        slot: { type: 'number', description: 'Configured slot number to test from mcp_server_list.' },
        config: { type: 'object', additionalProperties: true, description: 'Unsaved MCP client config to test instead of a slot.' },
      },
    },
    output: {
      schema: TEST_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: value.ok
          ? `Connection succeeded; ${value.tools} tool(s) discovered`
          : `Connection failed (${value.phase}): ${value.message}`,
      }],
    },
    execute: (args) => enqueue(() => testConnection(ctx, args.slot !== undefined ? { slot: Number(args.slot) } : { config: args.config })),
    presentCall: (args) => ({ card: 'generic', title: args.slot !== undefined ? `Test MCP slot ${args.slot}` : 'Test MCP config', kind: 'read' }),
  })
  registerPermissionSurface(ctx)
  ctx.inject(['webServer', 'connection'], (webCtx) => {
    webCtx.effect(
      () => webCtx.webServer.register({
        kind: 'exact',
        path: ROUTE,
        handler: (req, res) => handle(webCtx, req, res),
      }),
      'mcp-settings: management route',
    )
  })
  ctx.inject(['webServer', 'connection'], (webCtx) => {
    webCtx.effect(
      () => webCtx.webServer.register({
        kind: 'exact',
        path: PERMISSION_ROUTE,
        handler: (req, res) => handlePermission(webCtx, req, res),
      }),
      'mcp-settings: session-permission route',
    )
  })
}

/** Structured permission state used by the agent tools. */
const PERMISSION_STATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    catalog: {
      type: 'object',
      additionalProperties: false,
      properties: {
        options: { type: 'array', items: { type: 'object', additionalProperties: true } },
        defaultOptions: { type: 'array', items: { type: 'object', additionalProperties: true } },
        defaultPreset: { type: 'string' },
      },
      required: ['options', 'defaultOptions', 'defaultPreset'],
    },
    live: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { sessionId: { type: 'string' }, preset: { type: 'string' } },
        required: ['sessionId', 'preset'],
      },
    },
    storedCount: { type: 'number', description: 'Stored session log count; omitted when the sessions directory cannot be read.' },
  },
  required: ['catalog', 'live'],
}

/** One permission-apply outcome. */
const PERMISSION_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    defaultPreset: { type: 'string' },
    switched: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { sessionId: { type: 'string' }, preset: { type: 'string' } },
        required: ['sessionId', 'preset'],
      },
    },
    storedCount: { type: 'number', description: 'Stored session log count; omitted when the sessions directory cannot be read.' },
    storedNote: { type: 'string' },
  },
  required: ['defaultPreset', 'switched', 'storedNote'],
}

/**
 * Register the two session-permission agent tools.
 * @param {object} ctx Host context.
 */
function registerPermissionSurface(ctx) {
  ctx.tools.register({
    name: 'session_permissions_state',
    description: 'Read the session-permission switch state: the preset catalog (options and default-eligible presets), the effective default preset for future sessions, every live session with its current preset, and how many stored session logs exist. Stored sessions keep their recorded permission when reopened.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: PERMISSION_STATE_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: JSON.stringify({
          defaultPreset: value.catalog.defaultPreset,
          defaultOptions: value.catalog.defaultOptions.map((option) => option.value),
          live: value.live,
          storedCount: value.storedCount,
        }, undefined, 2),
      }],
    },
    execute: () => permissionStateOf(ctx),
    presentCall: () => ({ card: 'generic', title: 'Read session permission state', kind: 'read' }),
  })
  ctx.tools.register({
    name: 'session_permissions_apply',
    description: 'Set the permission preset as the default for future sessions and, with applyToLive, switch every live session to it in one call. Persists through the harness settings service (volatile defaultPreset on the permission entry) and the permissionPresets service. Stored closed sessions are never rewritten; they keep their recorded permission when reopened. Selecting danger-full-access disables the sandbox and all approval prompts — pass confirm: true when applying it.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        preset: { type: 'string', description: 'Default-eligible preset name from session_permissions_state, e.g. workspace-write or danger-full-access.' },
        applyToLive: { type: 'boolean', description: 'Also switch every currently live session to the preset. Default false.' },
        confirm: { type: 'boolean', description: 'Required true when preset is danger-full-access.' },
      },
      required: ['preset'],
    },
    output: {
      schema: PERMISSION_RESULT_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: `default preset: ${value.defaultPreset}; switched ${value.switched.length} live session(s)${value.storedCount === null ? '' : `; ${value.storedCount} stored session(s) keep their permission when reopened`}`,
      }],
    },
    execute: async (args) => {
      const preset = typeof args.preset === 'string' ? args.preset : ''
      if (preset === 'danger-full-access' && args.confirm !== true) {
        throw new Error('danger-full-access disables the sandbox and all approval prompts; pass confirm: true to apply it')
      }
      return applyPermissions(ctx, { preset, applyToLive: args.applyToLive === true })
    },
    presentCall: (args) => ({ card: 'generic', title: `Apply session permission preset ${args.preset}`, kind: 'other' }),
  })
}
