/**
 * Failure classification and model-facing results for the MCP session-retry
 * wrapper.
 *
 * The DSH MCP bridge turns every transport or protocol failure into an
 * `McpToolError` whose `code` is `MCP_REQUEST_FAILED` and whose `message` keeps
 * the upstream text, e.g.
 *
 *   MCP tool "devops" failed: CLIENT_HTTP_NOT_IMPLEMENTED: Error POSTing to
 *   endpoint: {"jsonrpc":"2.0","error":{"code":-32000,"message":"Session not
 *   found. Please re-initialize."},"id":53}
 *
 * A stateful Streamable HTTP server answers like that when it no longer knows
 * the client's session (it restarted, or the idle session expired). Per the MCP
 * spec the request was rejected before it ran, so reconnecting and calling the
 * tool again is safe.
 *
 * @module @local/dsh-mcp-retry/classify
 */

/**
 * Default regex sources for upstream texts that mean "the server no longer
 * knows this session". Matched case-insensitively against the failure message.
 * `-32001` is the SDK-conventional "Session not found" JSON-RPC code; `-32000`
 * is a server-defined code and is only trusted together with its message.
 */
export const DEFAULT_SESSION_PATTERNS = Object.freeze([
  'session\\s+not\\s+found',
  'session\\s+(?:has\\s+)?expired',
  'expired\\s+session',
  'session\\s+(?:is\\s+|was\\s+|has\\s+been\\s+)?terminated',
  'session\\s+(?:is\\s+|was\\s+|has\\s+been\\s+)?closed',
  'invalid\\s+session',
  'session\\s+id\\s+(?:is\\s+)?(?:invalid|expired|not\\s+found)',
  '(?:unknown|missing|no)\\s+session\\b',
  'mcp-session-id\\s+header\\s+(?:is\\s+)?required',
  '"code"\\s*:\\s*-32001\\b',
  'JSON-RPC error -32001\\b',
])

/** Fallback shape of a public MCP tool name when the server name is unknown. */
const MCP_TOOL = /^mcp__(.+?)__(.+)$/

/** Longest part of the upstream text kept in a model-facing message. */
const ORIGINAL_MAX_CHARS = 400

/**
 * Compile regex sources into case-insensitive expressions.
 * @param {readonly string[]} sources Regex sources.
 * @returns {RegExp[]} Compiled expressions.
 * @throws {TypeError} When a source is not a string or is not a valid regex.
 */
export function compilePatterns(sources) {
  if (!Array.isArray(sources)) throw new TypeError('patterns must be an array of regex sources')
  return sources.map((source) => {
    if (typeof source !== 'string' || source === '') throw new TypeError('every pattern must be a non-empty regex source')
    try {
      return new RegExp(source, 'i')
    } catch (error) {
      throw new TypeError(`invalid pattern ${JSON.stringify(source)}: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
}

/**
 * The part of a text that proves the MCP session is gone.
 * @param {string} text Failure message or HTTP body.
 * @param {RegExp[]} patterns Compiled session-invalid expressions.
 * @returns {string|undefined} The matched fragment, or undefined for other failures.
 */
export function sessionInvalidEvidence(text, patterns) {
  if (typeof text !== 'string' || text === '') return undefined
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match !== null) return match[0].replace(/\s+/g, ' ').trim()
  }
  return undefined
}

/**
 * Split a public MCP tool name into its server and tool parts.
 *
 * Known server names win over the fallback split, so a server name that itself
 * contains `__` is resolved correctly.
 * @param {unknown} name Tool name.
 * @param {readonly string[]} serverNames Configured MCP server names.
 * @returns {{server: string, tool: string}|undefined} Parts, or undefined for a non-MCP tool.
 */
export function parseMcpTool(name, serverNames = []) {
  if (typeof name !== 'string' || !name.startsWith('mcp__')) return undefined
  let server
  for (const candidate of serverNames) {
    if (typeof candidate !== 'string' || candidate === '') continue
    if (!name.startsWith(`mcp__${candidate}__`)) continue
    if (server === undefined || candidate.length > server.length) server = candidate
  }
  if (server !== undefined) return { server, tool: name.slice(`mcp__${server}__`.length) }
  const match = MCP_TOOL.exec(name)
  if (match === null) return undefined
  const [, head, tool] = match
  return head === '' || tool === '' ? undefined : { server: head, tool }
}

/**
 * Classify one failed MCP tool result.
 * @param {object} result Normalized tool result from `tools/execute`.
 * @param {RegExp[]} patterns Compiled session-invalid expressions.
 * @returns {object|undefined} `{ kind, evidence?, message }`, or undefined when the wrapper must leave the result alone.
 */
export function classifyFailure(result, patterns) {
  if (result === null || typeof result !== 'object' || result.isError !== true) return undefined
  const info = result.error?.info
  const code = typeof info?.code === 'string' ? info.code : undefined
  const message = typeof result.error?.message === 'string' ? result.error.message : ''
  // Only the bridge's catch-all code qualifies: a closed connection or a
  // timeout has an unknown outcome and must never read as "session expired".
  if (code === 'MCP_REQUEST_FAILED') {
    const evidence = sessionInvalidEvidence(message, patterns)
    if (evidence !== undefined) return { kind: 'session-invalid', evidence, message }
    return undefined
  }
  // The bridge reports "the request was not sent" and "no such tool" with
  // their own codes; both are only interesting while a recovery is running.
  if (code === 'MCP_SERVER_UNAVAILABLE') return { kind: 'unavailable', message }
  if (code === 'UNKNOWN_TOOL') return { kind: 'unknown-tool', message }
  return undefined
}

/**
 * Shorten a diagnostic for a model-facing message.
 * @param {string} text Diagnostic.
 * @param {number} maxChars Limit.
 * @returns {string} The first `maxChars` characters with an ellipsis marker when cut.
 */
export function truncate(text, maxChars = ORIGINAL_MAX_CHARS) {
  const value = typeof text === 'string' ? text : String(text)
  return value.length > maxChars ? `${value.slice(0, maxChars)}…` : value
}

/**
 * Failure text of the original result, as the model saw it.
 * @param {object} result Original failed result.
 * @returns {string} The error message, or a placeholder.
 */
function originalText(result) {
  const message = typeof result.error?.message === 'string' ? result.error.message : ''
  return message === '' ? 'unknown error' : message
}

/** Error identity shared by every result this plugin authors. */
const ERROR_NAME = 'McpSessionExpired'

/** Error code: the server is back and the model may call the tool again. */
export const RECONNECTED_CODE = 'MCP_SESSION_RECONNECTED'

/** Error code: the server could not be brought back automatically. */
export const RECONNECT_FAILED_CODE = 'MCP_SESSION_RECONNECT_FAILED'

/**
 * A failed result that tells the model the server is back and to call again.
 * @param {string} message Model-facing explanation.
 * @param {object} [original] The result the tool produced; its error is kept for reference.
 * @returns {object} Normalized error result.
 */
export function reconnectNotice(message, original) {
  const reference = original === undefined ? '' : `\nOriginal error: ${truncate(originalText(original))}`
  return {
    content: [{ type: 'text', text: `Error: ${message}${reference}` }],
    isError: true,
    error: { message, info: { name: ERROR_NAME, code: RECONNECTED_CODE } },
  }
}

/**
 * Build a failed result for a call that was rejected by an expired session
 * after the server has been connected again.
 * @param {object} parts Result inputs.
 * @param {string} parts.server MCP server name.
 * @param {string} parts.toolName Public tool name.
 * @param {string} parts.cause Why the call did not run.
 * @param {string} parts.how How the server came back.
 * @param {number} parts.waitedMs Time spent reconnecting.
 * @param {object} parts.original The result the tool produced.
 * @returns {object} Normalized error result.
 */
export function reconnectedResult({ server, toolName, cause, how, waitedMs, original }) {
  const message = `${cause} The server was reconnected (${how}, ${Math.max(0, Math.round(waitedMs))} ms) and its tools are registered again. `
    + `This call was not executed: call "${toolName}" again.`
  return reconnectNotice(message, original)
}

/**
 * Build a failed result for a call that was rejected by an expired session when
 * the server could not be connected again.
 * @param {object} parts Result inputs.
 * @param {string} parts.server MCP server name.
 * @param {string} parts.toolName Public tool name.
 * @param {string} parts.evidence Matched session-invalid text.
 * @param {number} parts.waitedMs Time spent trying.
 * @param {string} parts.reason Why reconnection did not complete.
 * @param {object} parts.original The result the tool produced.
 * @returns {object} Normalized error result.
 */
export function reconnectFailedResult({ server, toolName, evidence, waitedMs, reason, original }) {
  const message = `MCP server "${server}" rejected the call because its session had expired (${evidence}). `
    + `Automatic reconnection did not restore its tools within ${Math.max(0, Math.round(waitedMs))} ms: ${reason}. `
    + `This call was not executed: once the server is reachable, call "${toolName}" again.`
  return {
    content: [{ type: 'text', text: `Error: ${message}\nOriginal error: ${truncate(originalText(original))}` }],
    isError: true,
    error: { message, info: { name: ERROR_NAME, code: RECONNECT_FAILED_CODE } },
  }
}
