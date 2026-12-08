/**
 * A minimal stateful Streamable HTTP MCP server for tests.
 *
 * It speaks the 2025-06-18 protocol the way the servers that motivated this
 * plugin do: sessions in the `mcp-session-id` header, JSON-RPC answers as SSE
 * frames, and — for any request that carries an unknown or missing session —
 * HTTP 404 with `Session not found. Please re-initialize.`. A control endpoint
 * forgets every session on demand, which is what a server restart or an idle
 * timeout does to a real one.
 *
 * Binds to the loopback interface only.
 *
 * @module test/lib/session-mcp-server
 */
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'

/** Protocol versions this server answers `initialize` with. */
const SUPPORTED = ['2025-06-18', '2025-03-26']

/** The one tool: it echoes the text and the session it was served from. */
const TOOLS = [{
  name: 'echo',
  description: 'Echo the text back together with the session that served the call.',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
}]

/**
 * Read a request body as text.
 * @param {import('node:http').IncomingMessage} req Request.
 * @returns {Promise<string>} Body.
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * Send a JSON body.
 * @param {import('node:http').ServerResponse} res Response.
 * @param {number} status HTTP status.
 * @param {unknown} body JSON value.
 * @param {Record<string, string>} headers Extra headers.
 */
function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), ...headers })
  res.end(text)
}

/**
 * Send one JSON-RPC message as the SSE frame the real servers use.
 * @param {import('node:http').ServerResponse} res Response.
 * @param {unknown} message JSON-RPC response.
 * @param {string} session Session id, echoed like the real server does.
 */
function sendSse(res, message, session) {
  const text = `event: message\ndata: ${JSON.stringify(message)}\n\n`
  res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': session, 'cache-control': 'no-cache' })
  res.end(text)
}

/**
 * The failure signature of an expired session.
 * @param {unknown} id JSON-RPC id of the offending request, or null.
 * @returns {object} JSON-RPC error body.
 */
function sessionNotFound(id) {
  return { jsonrpc: '2.0', error: { code: -32000, message: 'Session not found. Please re-initialize.' }, id: id === undefined ? null : id }
}

/**
 * Answer one JSON-RPC message on a valid session.
 * @param {object} message JSON-RPC message.
 * @param {string} session Session id.
 * @returns {object|undefined} A response, or undefined for a notification.
 */
function answer(message, session) {
  if (message.id === undefined) return undefined
  const reply = (result) => ({ jsonrpc: '2.0', id: message.id, result })
  if (message.method === 'ping') return reply({})
  if (message.method === 'tools/list') return reply({ tools: TOOLS })
  if (message.method === 'tools/call') {
    const text = message.params?.arguments?.text
    return reply({ content: [{ type: 'text', text: `echo: ${String(text)} (session ${session.slice(0, 8)})` }] })
  }
  return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } }
}

/**
 * Start the server.
 * @param {{port?: number, host?: string}} options Listen options.
 * @returns {Promise<object>} `{ url, control, close }`; `url` is the MCP endpoint.
 */
export async function startSessionServer({ port = 0, host = '127.0.0.1' } = {}) {
  const sessions = new Map()
  const requests = []
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname === '/__control/drop' && req.method === 'POST') {
      const dropped = sessions.size
      sessions.clear()
      sendJson(res, 200, { dropped })
      return
    }
    if (url.pathname === '/__control/state' && req.method === 'GET') {
      sendJson(res, 200, { sessions: [...sessions.keys()], requests: requests.length })
      return
    }
    if (url.pathname !== '/mcp') {
      sendJson(res, 404, { error: 'not found' })
      return
    }
    if (req.method === 'DELETE') {
      sessions.delete(String(req.headers['mcp-session-id'] ?? ''))
      res.writeHead(200).end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST, DELETE' }).end()
      return
    }
    let parsed
    try {
      parsed = JSON.parse(await readBody(req))
    } catch {
      sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null })
      return
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed]
    const headerSession = req.headers['mcp-session-id']
    const session = typeof headerSession === 'string' ? headerSession : undefined
    requests.push({ methods: messages.map((message) => message?.method), session })

    const initialize = messages.find((message) => message?.method === 'initialize')
    if (initialize !== undefined) {
      if (!Array.isArray(parsed)) {
        const id = randomUUID()
        sessions.set(id, { createdAt: Date.now() })
        const requested = initialize.params?.protocolVersion
        const protocolVersion = typeof requested === 'string' && requested.startsWith('2025-') ? requested : SUPPORTED[0]
        sendSse(res, {
          jsonrpc: '2.0',
          id: initialize.id,
          result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'session-test-server', version: '1.0.0' } },
        }, id)
        return
      }
    }
    if (session === undefined || !sessions.has(session)) {
      const first = messages.find((message) => message?.id !== undefined)
      sendJson(res, 404, sessionNotFound(first?.id))
      return
    }
    const responses = messages.map((message) => answer(message, session)).filter((value) => value !== undefined)
    if (responses.length === 0) {
      res.writeHead(202).end()
      return
    }
    sendSse(res, responses[0], session)
  })
  await new Promise((resolve) => server.listen(port, host, resolve))
  const address = server.address()
  const base = `http://${host}:${typeof address === 'object' && address !== null ? address.port : port}`
  return {
    url: `${base}/mcp`,
    control: {
      /** Forget every session, as a server restart would. */
      drop: () => fetch(`${base}/__control/drop`, { method: 'POST' }).then((response) => response.json()),
      /** Current session ids and the number of handled MCP requests. */
      state: () => fetch(`${base}/__control/state`).then((response) => response.json()),
    },
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}
