#!/usr/bin/env node
/**
 * Standalone MCP stdio server exposing the same git tools as the host plugin.
 *
 * Why both transports exist: the host plugin (`index.js`) needs a profile
 * install and an application restart, while this server can be mounted into an
 * MCP slot and is usable immediately. Both share `lib/tools-*.mjs`.
 *
 * Protocol: JSON-RPC 2.0 over stdio, one JSON message per line (MCP spec).
 * `Content-Length`-framed input is tolerated for clients that still emit it.
 * stdout carries protocol frames only; diagnostics go to stderr behind
 * `DSH_GIT_MCP_DEBUG=1`.
 *
 * @module @local/dsh-git/mcp-server
 */
import { createReadTools } from './lib/tools-read.mjs'
import { createWriteTools } from './lib/tools-write.mjs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

/** Server identity reported during `initialize`. */
export const SERVER_INFO = { name: 'dsh-git', version: '0.1.0' }

/** Newest protocol revision this server implements; also the answer for unknown proposals. */
const DEFAULT_PROTOCOL_VERSION = '2025-11-25'

/** Protocol revisions this server can serve; the newest one is answered when a client proposes an unknown revision. */
const SUPPORTED_PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']

/** Tools that never mutate the repository (advertised as `readOnlyHint`). */
const READ_ONLY_TOOLS = new Set([
  'git_status',
  'git_diff',
  'git_log',
  'git_show',
  'git_blame',
  'git_grep',
  'git_rev_parse',
  'git_repos',
  'git_worktrees',
])

/** One-line instructions handed to the client during `initialize`. */
const INSTRUCTIONS = [
  'Git tools for the user\'s repositories.',
  'Every tool accepts an optional `path` (repository root or a directory inside it); omit it to use the server working directory.',
  'Read-only tools: git_status, git_diff, git_log, git_show, git_blame, git_grep, git_rev_parse, git_repos, git_worktrees.',
  'Mutating tools: git_stage, git_commit, git_checkout, git_branch, git_tag, git_stash, git_remote, git_merge, git_reset, git_sync, git_clone, git_init.',
  'Destructive actions (amend, reset --hard, branch -D, tag -d, remote remove, stash drop, checkout --force, push --force) require `confirm: true`.',
].join(' ')

/**
 * Build the tool list once per process.
 * @returns {object[]} Tool definitions in registration order.
 */
export function createTools() {
  return [...createReadTools(), ...createWriteTools()]
}

/**
 * Diagnostics helper: stderr only, silent unless explicitly enabled.
 * @param {string} message One log line.
 */
function debug(message) {
  if (process.env.DSH_GIT_MCP_DEBUG === '1') process.stderr.write(`[dsh-git-mcp] ${message}\n`)
}

/**
 * Serialize one JSON-RPC message as a single newline-delimited frame.
 * @param {object} message JSON-RPC message.
 * @returns {Buffer} Frame bytes.
 */
function encodeFrame(message) {
  return Buffer.from(`${JSON.stringify(message)}\n`, 'utf8')
}

/**
 * Current ISO timestamp for diagnostics.
 * @returns {string} Timestamp.
 */
function now() {
  return new Date().toISOString()
}

/**
 * Incremental stdio frame reader: newline-delimited JSON, with tolerance for
 * `Content-Length:` headers.
 */
class FrameReader {
  /**
   * @param {(message: unknown) => void} onMessage Parsed JSON payload handler.
   */
  constructor(onMessage) {
    this.onMessage = onMessage
    this.buffer = Buffer.alloc(0)
  }

  /**
   * Append raw bytes and drain every complete frame.
   * @param {Buffer} chunk Incoming bytes.
   */
  push(chunk) {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    for (;;) {
      const drained = this.drainOne()
      if (drained !== true) return
    }
  }

  /**
   * Consume one frame when it is fully buffered.
   * @returns {boolean} True when a frame was consumed.
   */
  drainOne() {
    if (this.buffer.length === 0) return false
    const headerEnd = this.buffer.indexOf('\r\n\r\n')
    const looksLikeHeaders = /^Content-Length:/i.test(this.buffer.subarray(0, Math.min(16, this.buffer.length)).toString('latin1'))
    if (looksLikeHeaders) {
      if (headerEnd < 0) return false
      const header = this.buffer.subarray(0, headerEnd).toString('latin1')
      const match = /Content-Length:\s*(\d+)/i.exec(header)
      if (match === null) {
        // Unparseable header block: drop it and keep going.
        this.buffer = this.buffer.subarray(headerEnd + 4)
        return true
      }
      const length = Number(match[1])
      const bodyStart = headerEnd + 4
      if (this.buffer.length < bodyStart + length) return false
      const body = this.buffer.subarray(bodyStart, bodyStart + length).toString('utf8')
      this.buffer = this.buffer.subarray(bodyStart + length)
      this.deliver(body)
      return true
    }
    const newline = this.buffer.indexOf('\n')
    if (newline < 0) return false
    const line = this.buffer.subarray(0, newline).toString('utf8').replace(/\r$/, '')
    this.buffer = this.buffer.subarray(newline + 1)
    if (line.trim() === '') return true
    this.deliver(line)
    return true
  }

  /**
   * Parse and forward one payload; a malformed frame becomes a parse error.
   * @param {string} text Raw payload text.
   */
  deliver(text) {
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      this.onMessage({ __parseError: error instanceof Error ? error.message : String(error), __raw: text.slice(0, 200) })
      return
    }
    this.onMessage(parsed)
  }
}

/**
 * JSON-RPC error object.
 * @param {number} code Error code.
 * @param {string} message Error message.
 * @returns {{ code: number, message: string }} Error payload.
 */
function rpcError(code, message) {
  return { code, message }
}

/**
 * Run the server on already-provided streams (also the test seam).
 * @param {NodeJS.ReadableStream} input Message source.
 * @param {NodeJS.WritableStream} output Frame sink.
 * @returns {{ dispose: () => void }} Handle for teardown.
 */
export function startServer(input = process.stdin, output = process.stdout) {
  const tools = createTools()
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  debug(`serving ${tools.length} tool(s); cwd=${process.cwd()}`)

  /**
   * Write one response frame unless the request was a notification.
   * @param {{ id?: unknown, method?: string }} request Request envelope.
   * @param {object} payload JSON-RPC response payload.
   */
  const respond = (request, payload) => {
    if (request === undefined || request === null || !('id' in request) || request.id === undefined || request.id === null) return
    output.write(encodeFrame({ jsonrpc: '2.0', id: request.id, ...payload }))
  }

  /**
   * Handle one JSON-RPC request/notification.
   * @param {any} message Parsed message.
   */
  const handle = async (message) => {
    if (message === null || typeof message !== 'object') return
    if (message.__parseError !== undefined) {
      output.write(encodeFrame({ jsonrpc: '2.0', id: null, error: rpcError(-32700, `Parse error: ${message.__parseError}`) }))
      return
    }
    if (Array.isArray(message)) {
      for (const item of message) await handle(item)
      return
    }
    const method = typeof message.method === 'string' ? message.method : ''
    const params = message.params !== null && typeof message.params === 'object' ? message.params : {}
    debug(`${now()} ${method}${'id' in message ? ` #${String(message.id)}` : ''}`)
    if (method === 'initialize') {
      const proposed = typeof params.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION
      respond(message, {
        result: {
          // MCP requires the server to answer with a revision it supports: echo
          // the client's proposal when it is known, otherwise answer with the
          // newest revision this server implements so the client can decide.
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(proposed) ? proposed : DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { ...SERVER_INFO },
          instructions: INSTRUCTIONS,
        },
      })
      return
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return
    if (method === 'ping') {
      respond(message, { result: {} })
      return
    }
    if (method === 'tools/list') {
      respond(message, {
        result: {
          tools: tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.parameters,
            annotations: { readOnlyHint: READ_ONLY_TOOLS.has(tool.name) },
          })),
        },
      })
      return
    }
    if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name : ''
      const tool = byName.get(toolName)
      if (tool === undefined) {
        respond(message, { error: rpcError(-32602, `Unknown tool: ${toolName || '(missing name)'}`) })
        return
      }
      const args = params.arguments !== null && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {}
      try {
        const value = await tool.execute(args, undefined)
        const text = typeof value === 'string' ? value : String(value)
        respond(message, { result: { content: [{ type: 'text', text }], isError: false } })
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error)
        debug(`tool ${toolName} failed: ${text}`)
        respond(message, { result: { content: [{ type: 'text', text }], isError: true } })
      }
      return
    }
    if (method === 'resources/list') {
      respond(message, { result: { resources: [] } })
      return
    }
    if (method === 'resources/templates/list') {
      respond(message, { result: { resourceTemplates: [] } })
      return
    }
    if (method === 'prompts/list') {
      respond(message, { result: { prompts: [] } })
      return
    }
    respond(message, { error: rpcError(-32601, `Method not found: ${method || '(missing method)'}`) })
  }

  const reader = new FrameReader((message) => { void handle(message) })
  const onData = (chunk) => {
    reader.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'))
  }
  input.on('data', onData)
  input.on('end', () => { debug('stdin closed; exiting') })
  if (typeof input.resume === 'function') input.resume()

  return {
    dispose: () => {
      input.off('data', onData)
    },
  }
}

/**
 * Entry point: start the server when this file is executed, stay inert when it
 * is imported (tests import `startServer`).
 */
function main() {
  if (process.argv[1] === undefined) return
  const invoked = path.resolve(process.argv[1])
  const self = path.resolve(fileURLToPath(import.meta.url))
  if (invoked.toLowerCase() !== self.toLowerCase()) return
  process.on('uncaughtException', (error) => {
    process.stderr.write(`[dsh-git-mcp] uncaught: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  })
  process.on('unhandledRejection', (error) => {
    process.stderr.write(`[dsh-git-mcp] unhandled rejection: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  })
  startServer(process.stdin, process.stdout)
}

main()
