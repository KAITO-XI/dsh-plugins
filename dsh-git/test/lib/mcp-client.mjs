/**
 * Tiny MCP stdio client used to drive `mcp-server.mjs` as a real child process.
 *
 * The client intentionally does NOT use an MCP SDK (the plugin must be
 * dependency-free and the test must not add dependencies): it writes
 * newline-delimited JSON-RPC frames to the child's stdin, and parses the
 * child's stdout line by line. Every stdout line that is not valid JSON is
 * recorded as protocol pollution, because "stdout carries protocol frames only"
 * is a hard requirement from `docs/CONTRACT.md` §0.
 *
 * @module test/lib/mcp-client
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { PLUGIN_DIR } from './env.mjs'

/** Absolute path of the MCP stdio server under test. */
export const MCP_SERVER_PATH = path.join(PLUGIN_DIR, 'mcp-server.mjs')

/**
 * Start `mcp-server.mjs` as a real subprocess.
 * @param {{ cwd: string, env?: Record<string, string>, requestTimeoutMs?: number }} options Launch options.
 * @returns {object} Client handle.
 */
export function startMcpServer(options) {
  const requestTimeoutMs = options.requestTimeoutMs ?? 30000
  const child = spawn(process.execPath, [MCP_SERVER_PATH], {
    cwd: options.cwd,
    env: { ...process.env, ...(options.env ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })

  /** Every complete stdout line, in order. */
  const outbound = []
  /** stdout lines that could not be parsed as JSON (protocol pollution). */
  const pollution = []
  const stderrChunks = []
  const pending = new Map()
  let stdoutBuffer = ''
  let exited = false
  let exitInfo = null
  const exitWaiters = []

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk
    for (;;) {
      const newline = stdoutBuffer.indexOf('\n')
      if (newline < 0) break
      const line = stdoutBuffer.slice(0, newline)
      stdoutBuffer = stdoutBuffer.slice(newline + 1)
      handleLine(line)
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => stderrChunks.push(chunk))
  child.on('exit', (code, signal) => {
    exited = true
    exitInfo = { code, signal }
    for (const waiter of exitWaiters.splice(0)) waiter(exitInfo)
    for (const [id, entry] of pending) {
      entry.reject(new Error(`server exited (code=${code}) before answering request ${String(id)}`))
    }
    pending.clear()
  })

  /**
   * Route one stdout line: JSON-RPC response, notification, or pollution.
   * @param {string} line Raw line.
   */
  function handleLine(line) {
    const trimmed = line.trim()
    if (trimmed === '') return
    let message
    try {
      message = JSON.parse(trimmed)
    } catch {
      pollution.push(trimmed)
      return
    }
    outbound.push(message)
    if (message !== null && typeof message === 'object' && 'id' in message && pending.has(message.id)) {
      const entry = pending.get(message.id)
      pending.delete(message.id)
      entry.resolve(message)
    }
  }

  /** Send one raw payload (no framing added). */
  function writeRaw(text) {
    child.stdin.write(text)
  }

  /** Send one JSON-RPC frame as a newline-delimited message. */
  function writeMessage(message) {
    writeRaw(`${JSON.stringify(message)}\n`)
  }

  /**
   * Send a request and await the response with the same id.
   * @param {string|number} id Request id.
   * @param {string} method Method name.
   * @param {object} [params] Params.
   * @returns {Promise<object>} Response envelope.
   */
  function request(id, method, params) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`timeout after ${requestTimeoutMs}ms waiting for response to ${method} (id=${String(id)})`))
      }, requestTimeoutMs)
      pending.set(id, {
        resolve: (message) => {
          clearTimeout(timer)
          resolve(message)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      writeMessage({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
    })
  }

  /** Send a notification (no id, no response expected). */
  function notify(method, params) {
    writeMessage({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
  }

  /** Wait `ms` milliseconds (used to prove a notification produced no reply). */
  function idle(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  /** Close stdin and wait for the process to exit (or kill it). */
  async function close(timeoutMs = 5000) {
    if (exited === true) return exitInfo
    child.stdin.end()
    const outcome = await Promise.race([
      new Promise((resolve) => exitWaiters.push(resolve)),
      new Promise((resolve) => setTimeout(() => resolve({ code: 'timeout', signal: null }), timeoutMs)),
    ])
    if (outcome.code === 'timeout') {
      child.kill('SIGKILL')
      return { code: 'timeout-killed', signal: null }
    }
    return outcome
  }

  /** Hard kill (used to avoid leaking processes when a test fails early). */
  function kill() {
    if (exited !== true) child.kill('SIGKILL')
  }

  return {
    child,
    outbound,
    pollution,
    stderrText: () => stderrChunks.join(''),
    isExited: () => exited,
    request,
    notify,
    writeRaw,
    idle,
    close,
    kill,
  }
}

/**
 * Wait until `predicate()` is true or the timeout expires.
 * @param {() => boolean} predicate Condition.
 * @param {number} timeoutMs Budget.
 * @param {number} [stepMs] Poll interval.
 * @returns {Promise<boolean>} Whether the condition became true.
 */
export async function waitFor(predicate, timeoutMs, stepMs = 25) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate() === true) return true
    await new Promise((resolve) => setTimeout(resolve, stepMs))
  }
  return predicate() === true
}
