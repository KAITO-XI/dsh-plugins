/**
 * Transport patch: let the MCP client's own supervisor notice an expired session.
 *
 * The SDK's Streamable HTTP transport answers a dead session by throwing
 * (`Error POSTing to endpoint: … Session not found …`) and nothing else: the
 * session id stays, the transport stays open, and DSH's connection supervisor,
 * which only reconnects after a transport closes, never learns about it.
 *
 * This patch wraps the transport's public `send()`. When a request is rejected
 * because its session is gone it remembers the failure, lets the requests
 * already in flight settle so that they fail with their real reason, and then
 * closes the transport. DSH's supervisor takes over from there: it reconnects
 * with backoff, opens a new session, and registers the server's tools again —
 * without restarting the plugin, so sessions keep their server instructions.
 *
 * Only public transport API is used (`send`, `close`, `sessionId`); when the SDK
 * export or these methods disappear, the plugin falls back to restarting the
 * MCP client entry.
 *
 * @module @local/dsh-mcp-retry/transport-patch
 */
import { sessionInvalidEvidence } from './classify.js'

/** Symbol that keeps the unpatched `send` on the prototype across plugin reloads. */
const ORIGINAL = Symbol.for('dsh-mcp-retry.originalSend')

/** Module specifier of the SDK that DSH's MCP bridge imports. */
const SDK_SPECIFIER = '@modelcontextprotocol/client'

/** How many recent expiries are remembered for matching with a server. */
const MAX_RECORDS = 32

/** How often the close step re-checks in-flight requests. */
const DRAIN_POLL_MS = 20

/**
 * How long the close waits before it even looks at in-flight requests, so the
 * failures of the expired session are reported to their callers first. The MCP
 * client's own reconnect starts half a second later, so this is not on the
 * critical path.
 */
const REPORT_DELAY_MS = 50

/**
 * Readable one-line diagnostic of a thrown value.
 * @param {unknown} error Thrown value.
 * @returns {string} Message.
 */
function describe(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Whether a message is the `initialize` handshake, which has no session yet.
 * @param {unknown} message Outgoing JSON-RPC message or batch.
 * @returns {boolean} True for a handshake.
 */
export function isHandshake(message) {
  const single = (item) => item !== null && typeof item === 'object' && item.method === 'initialize'
  return Array.isArray(message) ? message.some(single) : single(message)
}

/**
 * Whether a transport failure means the server no longer knows the session.
 *
 * Only a transport that holds a session can lose one: before the handshake
 * completes, servers answer the SDK's era probe (`server/discover`) for a
 * session-less request with the very same "Session not found" text, and that
 * answer is how the SDK chooses the legacy handshake. With a session held, the
 * MCP spec makes an HTTP 404 the signal that it terminated; the text patterns
 * cover servers that answer with another status or a JSON-RPC error body.
 * @param {unknown} error Thrown by the SDK's `send`.
 * @param {object} transport The transport that threw.
 * @param {RegExp[]} patterns Compiled session-invalid expressions.
 * @returns {boolean} True for an expired session.
 */
export function isSessionInvalid(error, transport, patterns) {
  if (error === null || typeof error !== 'object') return false
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return false
  let hasSession = false
  try {
    hasSession = transport.sessionId !== undefined
  } catch { /* a transport without a session id cannot lose one */ }
  if (!hasSession) return false
  const data = error.data
  const status = typeof error.status === 'number' ? error.status : data?.status
  if (status === 404) return true
  const text = typeof data?.text === 'string' ? data.text : typeof error.message === 'string' ? error.message : ''
  return sessionInvalidEvidence(text, patterns) !== undefined
}

/**
 * Copy an SDK error so that several callers can each reject with their own.
 * @param {unknown} error Original failure.
 * @returns {unknown} An equal error with the same prototype and own properties.
 */
function cloneError(error) {
  if (error === null || typeof error !== 'object') return error
  try {
    return Object.create(Object.getPrototypeOf(error), Object.getOwnPropertyDescriptors(error))
  } catch {
    return error
  }
}

/**
 * Endpoint of a transport, when the SDK exposes it.
 * @param {object} transport Streamable HTTP transport.
 * @returns {string} The URL, or an empty string.
 */
function transportUrl(transport) {
  try {
    const url = transport._url
    return url === undefined || url === null ? '' : String(url)
  } catch {
    return ''
  }
}

/**
 * Build the patched `send` and the expiry memory around one original.
 * @param {Function} original The transport's unpatched `send`.
 * @param {object} options Patch inputs.
 * @param {RegExp[]} options.patterns Compiled session-invalid expressions.
 * @param {number} options.closeGraceMs How long to wait for in-flight requests before closing.
 * @param {{warn: Function}} options.log Diagnostic sink.
 * @param {((transport: object) => void)|undefined} options.onExpired Called right before the transport closes.
 * @param {() => number} options.clock Milliseconds source, replaceable in tests.
 * @returns {{send: Function, recentlyExpired: Function}} The patched method and its expiry memory.
 */
export function makeTransportPatch(original, { patterns, closeGraceMs, log, onExpired, clock = () => Date.now() }) {
  const states = new WeakMap()
  const expiries = []

  /**
   * Per-transport bookkeeping.
   * @param {object} transport Streamable HTTP transport.
   * @returns {{inflight: number, expired?: unknown, closing?: Promise<void>, settle?: () => void}} State.
   */
  const stateOf = (transport) => {
    let state = states.get(transport)
    if (state === undefined) {
      state = { inflight: 0, expired: undefined, closing: undefined, settle: undefined }
      states.set(transport, state)
    }
    return state
  }

  /**
   * Remember an expiry for matching with the server it belongs to.
   * @param {object} transport Streamable HTTP transport.
   */
  const remember = (transport) => {
    expiries.push({ url: transportUrl(transport), at: clock() })
    if (expiries.length > MAX_RECORDS) expiries.splice(0, expiries.length - MAX_RECORDS)
  }

  /**
   * The most recent expiry of one endpoint, if it is recent enough.
   * @param {string|undefined} url Canonical endpoint of the server, or undefined for any.
   * @param {number} withinMs How far back to look.
   * @returns {number|undefined} When it happened, or undefined.
   */
  function recentlyExpired(url, withinMs) {
    const since = clock() - withinMs
    let latest
    for (const record of expiries) {
      if (record.at < since) continue
      if (url !== undefined && record.url !== '' && record.url !== url) continue
      latest = Math.max(latest ?? 0, record.at)
    }
    return latest
  }

  /**
   * Close the transport once the failed requests have been reported and the
   * ones still in flight have settled.
   *
   * The close must not run in the tick of the failure: closing aborts the MCP
   * client's connection generation, and a request whose own rejection has not
   * reached the tool layer yet would then be reported as "connection closed"
   * instead of the session failure that caused it.
   * @param {object} transport Streamable HTTP transport.
   * @param {{inflight: number, settle?: () => void}} state Its state.
   * @returns {Promise<void>} Resolved when the transport is closed.
   */
  async function closeAfterDrain(transport, state) {
    await new Promise((resolve) => setTimeout(resolve, REPORT_DELAY_MS))
    const deadline = clock() + closeGraceMs
    while (state.inflight > 0 && clock() < deadline) {
      await new Promise((resolve) => {
        state.settle = resolve
        setTimeout(resolve, DRAIN_POLL_MS)
      })
      state.settle = undefined
    }
    // Let the microtask chains of whatever just settled reach their callers.
    await new Promise((resolve) => setImmediate(resolve))
    try {
      onExpired?.(transport)
    } catch (error) {
      log.warn(`mcp-retry: expiry observer failed: ${describe(error)}`)
    }
    try {
      await transport.close()
    } catch (error) {
      log.warn(`mcp-retry: closing the expired MCP transport failed: ${describe(error)}`)
    }
  }

  /**
   * Replacement for `StreamableHTTPClientTransport.prototype.send`.
   * @param {unknown} message Outgoing JSON-RPC message or batch.
   * @param {object|undefined} options Send options.
   * @returns {Promise<void>} The original send's outcome.
   */
  async function send(message, options) {
    const state = stateOf(this)
    // The session is known to be gone: fail at once with the same reason
    // instead of another round trip on the dead session.
    if (state.expired !== undefined) throw cloneError(state.expired)
    state.inflight += 1
    try {
      return await original.call(this, message, options)
    } catch (error) {
      if (state.expired === undefined && !isHandshake(message) && isSessionInvalid(error, this, patterns)) {
        state.expired = error
        remember(this)
      }
      throw error
    } finally {
      state.inflight -= 1
      if (state.expired !== undefined && state.closing === undefined) {
        state.closing = closeAfterDrain(this, state)
      }
      state.settle?.()
    }
  }

  return { send, recentlyExpired }
}

/**
 * Install the patch on the SDK class that DSH's MCP bridge uses.
 * @param {object} options Patch inputs; see {@link makeTransportPatch}.
 * @param {() => Promise<object>} [options.load] Imports the SDK module; replaceable in tests.
 * @returns {Promise<object>} `{ installed: true, recentlyExpired, dispose }`, or `{ installed: false, reason }`.
 */
export async function installTransportPatch({ load = () => import(SDK_SPECIFIER), ...options }) {
  let module
  try {
    module = await load()
  } catch (error) {
    return { installed: false, reason: `cannot import ${SDK_SPECIFIER}: ${describe(error)}` }
  }
  const Transport = module.StreamableHTTPClientTransport
  if (typeof Transport !== 'function') {
    return { installed: false, reason: `${SDK_SPECIFIER} does not export StreamableHTTPClientTransport` }
  }
  const proto = Transport.prototype
  if (typeof proto?.send !== 'function' || typeof proto.close !== 'function') {
    return { installed: false, reason: 'StreamableHTTPClientTransport no longer has send() and close()' }
  }
  const original = proto[ORIGINAL] ?? proto.send
  const made = makeTransportPatch(original, options)
  proto[ORIGINAL] = original
  proto.send = made.send
  return {
    installed: true,
    recentlyExpired: made.recentlyExpired,
    dispose() {
      if (proto.send === made.send) proto.send = original
      if (proto[ORIGINAL] === original) delete proto[ORIGINAL]
    },
  }
}
