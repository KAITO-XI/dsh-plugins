/**
 * The test MCP server itself: it must reproduce the failure signature of the
 * servers that lose sessions, so that the live verification means something.
 *
 * @module test/suites/06-test-server
 */
import { REAL_UPSTREAM } from '../lib/fake-host.mjs'
import { startSessionServer } from '../lib/session-mcp-server.mjs'
import { check, contains, equal, match, strictEqual, test } from '../lib/harness.mjs'

/**
 * Read an SSE frame's JSON-RPC message.
 * @param {Response} response SSE response.
 * @returns {Promise<object>} The message.
 */
async function sseMessage(response) {
  const text = await response.text()
  const line = text.split('\n').find((entry) => entry.startsWith('data: '))
  return JSON.parse(line.slice(6))
}

/** Run the suite. */
export async function run() {
  const server = await startSessionServer()
  try {
    let session

    await test('initialize opens a session and answers as an SSE frame', async () => {
      const response = await fetch(server.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } }),
      })
      strictEqual(response.status, 200, 'HTTP 200')
      match(response.headers.get('content-type'), /text\/event-stream/, 'SSE like the real server')
      session = response.headers.get('mcp-session-id')
      check(typeof session === 'string' && session.length >= 16, 'a session id header')
      const message = await sseMessage(response)
      strictEqual(message.result.protocolVersion, '2025-06-18', 'echoes the requested legacy version')
      equal(message.result.capabilities, { tools: {} }, 'advertises tools')
    })

    const post = (message, extra = {}) => fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extra },
      body: JSON.stringify(message),
    })

    await test('a valid session lists and calls the echo tool', async () => {
      await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-session-id': session })
      const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-session-id': session })
      strictEqual((await sseMessage(list)).result.tools[0].name, 'echo', 'one tool')
      const call = await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hi' } } }, { 'mcp-session-id': session })
      const text = (await sseMessage(call)).result.content[0].text
      contains(text, 'echo: hi', 'echoes the text')
      contains(text, session.slice(0, 8), 'names the serving session')
      strictEqual((await post({ jsonrpc: '2.0', id: 4, method: 'server/discover' }, { 'mcp-session-id': session })).status, 200, 'an unknown method is a JSON-RPC error, not a transport failure')
    })

    await test('an unknown or missing session gets the exact production failure', async () => {
      for (const headers of [{ 'mcp-session-id': 'bogus' }, {}]) {
        const response = await post({ jsonrpc: '2.0', id: 9, method: 'tools/list' }, headers)
        strictEqual(response.status, 404, 'HTTP 404')
        match(response.headers.get('content-type'), /application\/json/, 'JSON body')
        const body = await response.json()
        equal(body, JSON.parse(REAL_UPSTREAM.replace('"id":53', '"id":9')), 'the production signature with the request id')
      }
    })

    await test('dropping sessions turns the next call into that failure, and re-initializing recovers', async () => {
      strictEqual((await post({ jsonrpc: '2.0', id: 5, method: 'ping' }, { 'mcp-session-id': session })).status, 200, 'healthy before the drop')
      equal(await server.control.drop(), { dropped: 1 }, 'one session dropped')
      const dead = await post({ jsonrpc: '2.0', id: 6, method: 'ping' }, { 'mcp-session-id': session })
      strictEqual(dead.status, 404, 'the old session is rejected')
      equal((await dead.json()).error.message, 'Session not found. Please re-initialize.', 'with the production message')
      const again = await post({ jsonrpc: '2.0', id: 10, method: 'ping' }, { 'mcp-session-id': session })
      strictEqual(again.status, 404, 'and stays rejected without a new handshake')
      const fresh = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } })
      const next = fresh.headers.get('mcp-session-id')
      check(next !== session, 'a different session id')
      strictEqual((await post({ jsonrpc: '2.0', id: 11, method: 'ping' }, { 'mcp-session-id': next })).status, 200, 'the new session works')
      const state = await server.control.state()
      equal(state.sessions, [next], 'exactly the new session is live')
    })

    await test('other methods on the endpoint are refused the spec-conformant way', async () => {
      strictEqual((await fetch(server.url)).status, 405, 'GET without a standalone stream')
      strictEqual((await fetch(server.url, { method: 'DELETE', headers: { 'mcp-session-id': 'none' } })).status, 200, 'DELETE is tolerated')
      strictEqual((await fetch(`${server.url.replace('/mcp', '/elsewhere')}`)).status, 404, 'other paths are 404')
    })
  } finally {
    await server.close()
  }
}
