/**
 * The transport patch: which failures count as an expired session, when the
 * transport is closed, fail-fast afterwards, and clean uninstall.
 *
 * @module test/suites/05-transport-patch
 */
import { compilePatterns, DEFAULT_SESSION_PATTERNS } from '../../lib/classify.js'
import { installTransportPatch, isHandshake, isSessionInvalid, makeTransportPatch } from '../../lib/transport-patch.js'
import { check, match, strictEqual, test } from '../lib/harness.mjs'
import { REAL_UPSTREAM, sleep } from '../lib/fake-host.mjs'

const patterns = compilePatterns(DEFAULT_SESSION_PATTERNS)
const URL_SRVR = 'http://srv.invalid/mcp'
const URL_OTHER = 'http://other.invalid/mcp'

/** Stand-in for the SDK's `SdkHttpError`: payload in `data`, status behind a getter. */
class FakeSdkHttpError extends Error {
  /**
   * @param {number} status HTTP status.
   * @param {string} text Response body.
   */
  constructor(status, text) {
    super(`Error POSTing to endpoint: ${text}`)
    this.name = 'SdkHttpError'
    this.code = 'CLIENT_HTTP_NOT_IMPLEMENTED'
    this.data = { status, statusText: 'Not Found', text }
  }

  /** @returns {number} The HTTP status. */
  get status() {
    return this.data.status
  }
}

/**
 * An error shaped like the SDK's `SdkHttpError`.
 * @param {number} status HTTP status.
 * @param {string} text Response body.
 * @returns {Error} The error.
 */
function sdkError(status, text) {
  return new FakeSdkHttpError(status, text)
}

/** Stand-in for the SDK's Streamable HTTP transport; `send` is the "original". */
class FakeTransport {
  /**
   * @param {{status?: number, body?: string, listDelay?: number}} options Failure shape and an optional delay for `tools/list`.
   */
  constructor({ status = 404, body = REAL_UPSTREAM, listDelay = 0 } = {}) {
    this.sessionId = 'sess-1'
    this._url = new URL(URL_SRVR)
    this.status = status
    this.body = body
    this.listDelay = listDelay
    this.sent = []
    this.closed = 0
  }

  /**
   * @param {object} message Outgoing message.
   * @returns {Promise<void>} Resolves for the handshake; rejects otherwise.
   */
  async send(message) {
    this.sent.push(message)
    if (message.method === 'initialize') {
      this.sessionId = 'sess-2'
      return
    }
    if (this.listDelay > 0 && message.method === 'tools/list') await sleep(this.listDelay)
    throw sdkError(this.status, this.body)
  }

  /** @returns {Promise<void>} Counts the close. */
  async close() {
    this.closed += 1
  }
}

/**
 * Install the patch on a class the way `installTransportPatch` does.
 * @param {Function} ctor Class with `send` and `close`.
 * @param {object} options Patch inputs.
 * @returns {object} The made patch.
 */
function patchClass(ctor, options) {
  const made = makeTransportPatch(ctor.prototype.send, options)
  ctor.prototype.send = made.send
  return made
}

/**
 * Wait until a condition holds.
 * @param {() => boolean} condition Condition.
 * @param {number} limitMs Budget.
 * @returns {Promise<boolean>} Whether it held in time.
 */
async function until(condition, limitMs = 400) {
  const deadline = Date.now() + limitMs
  while (!condition() && Date.now() < deadline) await sleep(5)
  return condition()
}

const quiet = { warn() {} }
const LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
const CALL = { jsonrpc: '2.0', id: 2, method: 'tools/call' }

/** Run the suite. */
export async function run() {
  await test('classification of transport failures', () => {
    const withSession = new FakeTransport()
    const noSession = new FakeTransport()
    noSession.sessionId = undefined
    check(isSessionInvalid(sdkError(404, REAL_UPSTREAM), withSession, patterns), '404 on a session is expired')
    check(!isSessionInvalid(sdkError(404, '<html>Not Found</html>'), noSession, patterns), '404 without a session (bad endpoint) is not')
    check(!isSessionInvalid(sdkError(404, REAL_UPSTREAM), noSession, patterns), 'the session text on a session-less transport is not: that is the era probe being answered')
    check(!isSessionInvalid(sdkError(400, 'Bad Request: Session not found'), noSession, patterns), 'same for another status')
    check(!isSessionInvalid(sdkError(500, 'internal error'), withSession, patterns), 'a 5xx is not')
    check(isSessionInvalid(sdkError(400, 'Bad Request: Session not found'), withSession, patterns), 'session text with another status is')
    check(!isSessionInvalid(sdkError(400, 'Bad Request: invalid params'), withSession, patterns), 'an ordinary 400 is not')
    const abort = new Error('This operation was aborted')
    abort.name = 'AbortError'
    check(!isSessionInvalid(abort, withSession, patterns), 'a cancellation is not')
    check(!isSessionInvalid('Session not found', withSession, patterns), 'a thrown string is not')
    check(isHandshake({ jsonrpc: '2.0', id: 1, method: 'initialize' }), 'a single initialize')
    check(isHandshake([{ jsonrpc: '2.0', id: 1, method: 'initialize' }]), 'a batch with initialize')
    check(!isHandshake(LIST), 'a request')
  })

  await test('an expired session is remembered, rethrown as is, and the transport is closed', async () => {
    class T extends FakeTransport {}
    let now = 1000
    const made = patchClass(T, { patterns, closeGraceMs: 500, log: quiet, clock: () => now })
    const transport = new T()
    let thrown
    try {
      await transport.send(LIST)
    } catch (error) {
      thrown = error
    }
    check(thrown instanceof Error, 'the failure is rethrown')
    strictEqual(thrown.status, 404, 'with the SDK shape intact')
    strictEqual(made.recentlyExpired(undefined, 10000), 1000, 'remembered for any endpoint')
    strictEqual(made.recentlyExpired(URL_SRVR, 10000), 1000, 'remembered for its endpoint')
    strictEqual(made.recentlyExpired(URL_OTHER, 10000), undefined, 'not for another endpoint')
    now = 1600
    strictEqual(made.recentlyExpired(URL_SRVR, 500), undefined, 'not outside the window')
    check(await until(() => transport.closed === 1), 'closed once the in-flight request settled')
  })

  await test('the handshake and other failures leave the transport alone', async () => {
    class T extends FakeTransport {}
    const made = patchClass(T, { patterns, closeGraceMs: 100, log: quiet, clock: () => Date.now() })
    const transport = new T()
    await transport.send({ jsonrpc: '2.0', id: 1, method: 'initialize' })
    strictEqual(transport.sessionId, 'sess-2', 'the handshake ran')
    const broken = new T({ status: 500, body: 'internal error' })
    await broken.send(LIST).catch(() => {})
    const noSession = new T({ body: '<html>Not Found</html>' })
    noSession.sessionId = undefined
    await noSession.send(LIST).catch(() => {})
    await sleep(120)
    strictEqual(transport.closed, 0, 'the handshake does not close')
    strictEqual(broken.closed, 0, 'a 5xx does not close')
    strictEqual(noSession.closed, 0, 'a 404 without a session does not close')
    strictEqual(made.recentlyExpired(undefined, 10000), undefined, 'nothing remembered')
  })

  await test('the era probe of a fresh transport is never an expiry and the handshake still follows', async () => {
    // Regression: servers answer the SDK's session-less `server/discover` probe
    // with the production "Session not found" body, and the SDK then performs
    // the legacy handshake on the same transport.
    class T extends FakeTransport {}
    const made = patchClass(T, { patterns, closeGraceMs: 10, log: quiet, clock: () => Date.now() })
    const transport = new T()
    transport.sessionId = undefined
    const probe = await transport.send({ jsonrpc: '2.0', id: 'server-discover-probe-1', method: 'server/discover' }).catch((error) => error)
    check(probe instanceof FakeSdkHttpError && probe.status === 404, 'the probe failure is rethrown for the SDK to classify')
    strictEqual(made.recentlyExpired(undefined, 10000), undefined, 'not remembered as an expiry')
    await transport.send({ jsonrpc: '2.0', id: 1, method: 'initialize' })
    strictEqual(transport.sessionId, 'sess-2', 'the handshake went through instead of failing fast')
    await sleep(40)
    strictEqual(transport.closed, 0, 'nothing was closed')
    const expired = await transport.send(LIST).catch((error) => error)
    check(expired instanceof FakeSdkHttpError, 'the same failure is an expiry once the session is held')
    check(made.recentlyExpired(undefined, 10000) !== undefined, 'and remembered')
  })

  await test('the close is deferred until the failure has reached its caller', async () => {
    // Regression seen live: closing in the tick of the failure aborted the MCP
    // client's generation first, and the tool layer reported "MCP connection
    // closed" instead of the session failure that caused it.
    class T extends FakeTransport {}
    patchClass(T, { patterns, closeGraceMs: 500, log: quiet, clock: () => Date.now() })
    const transport = new T()
    const startedAt = Date.now()
    const error = await transport.send(LIST).catch((caught) => caught)
    check(error instanceof FakeSdkHttpError, 'the caller sees the session failure')
    strictEqual(transport.closed, 0, 'the transport is still open when the failure is reported')
    check(await until(() => transport.closed === 1), 'and closes shortly after')
    check(Date.now() - startedAt >= 40, `not before the report delay (${Date.now() - startedAt} ms)`)
  })

  await test('the close waits for the request already in flight', async () => {
    class T extends FakeTransport {}
    patchClass(T, { patterns, closeGraceMs: 5000, log: quiet, clock: () => Date.now() })
    const transport = new T({ listDelay: 120 })
    const slow = transport.send(LIST).catch((error) => error)
    const fast = transport.send(CALL).catch((error) => error)
    const first = await fast
    check(first instanceof Error, 'the fast request failed')
    await sleep(40)
    strictEqual(transport.closed, 0, 'not closed while the slow request is in flight')
    const second = await slow
    check(second instanceof Error, 'the slow request failed with its own error')
    check(await until(() => transport.closed === 1), 'closed after it settled')
  })

  await test('the close no longer waits once the grace is over', async () => {
    class T extends FakeTransport {}
    patchClass(T, { patterns, closeGraceMs: 60, log: quiet, clock: () => Date.now() })
    const transport = new T({ listDelay: 1500 })
    void transport.send(LIST).catch(() => {})
    await sleep(10)
    const startedAt = Date.now()
    await transport.send(CALL).catch(() => {})
    check(await until(() => transport.closed === 1), 'closed')
    check(Date.now() - startedAt < 1000, 'long before the hanging request settles')
  })

  await test('after the expiry every further send fails at once with the same reason', async () => {
    class T extends FakeTransport {}
    patchClass(T, { patterns, closeGraceMs: 500, log: quiet, clock: () => Date.now() })
    const transport = new T()
    const first = await transport.send(LIST).catch((error) => error)
    const second = await transport.send(CALL).catch((error) => error)
    check(second instanceof Error, 'fails')
    check(second !== first, 'with its own error object')
    check(second instanceof FakeSdkHttpError, 'of the SDK class')
    strictEqual(second.message, first.message, 'same message')
    strictEqual(second.code, 'CLIENT_HTTP_NOT_IMPLEMENTED', 'same SDK code')
    strictEqual(second.status, 404, 'same status through the class getter')
    strictEqual(transport.sent.length, 1, 'the second request never reached the wire')
  })

  await test('install patches the class, survives reinstall, and restores the original on dispose', async () => {
    class T extends FakeTransport {}
    const original = T.prototype.send
    const options = { patterns, closeGraceMs: 10, log: quiet, load: async () => ({ StreamableHTTPClientTransport: T }) }
    const first = await installTransportPatch(options)
    check(first.installed === true, 'installed')
    check(T.prototype.send !== original, 'patched')
    const second = await installTransportPatch(options)
    check(second.installed === true, 'reinstalled over the patch')
    first.dispose()
    check(T.prototype.send !== original, 'the first instance does not undo the second')
    second.dispose()
    strictEqual(T.prototype.send, original, 'the original is back')
    second.dispose()
    strictEqual(T.prototype.send, original, 'disposing twice is harmless')
  })

  await test('install refuses what it cannot patch and says why', async () => {
    const base = { patterns, closeGraceMs: 10, log: quiet }
    const failed = await installTransportPatch({ ...base, load: async () => { throw new Error('ERR_MODULE_NOT_FOUND') } })
    check(failed.installed === false, 'import failure')
    match(failed.reason, /cannot import @modelcontextprotocol\/client: ERR_MODULE_NOT_FOUND/, 'reason')
    const noExport = await installTransportPatch({ ...base, load: async () => ({}) })
    match(noExport.reason, /does not export StreamableHTTPClientTransport/, 'missing export')
    class NoClose { async send() {} }
    const noClose = await installTransportPatch({ ...base, load: async () => ({ StreamableHTTPClientTransport: NoClose }) })
    match(noClose.reason, /no longer has send\(\) and close\(\)/, 'changed class')
  })

  await test('the expiry observer runs right before the close and its failure is contained', async () => {
    class T extends FakeTransport {}
    let observed = 0
    patchClass(T, { patterns, closeGraceMs: 10, log: quiet, onExpired: () => { observed += 1; throw new Error('observer bug') } })
    const transport = new T()
    await transport.send(LIST).catch(() => {})
    check(await until(() => transport.closed === 1), 'still closed')
    strictEqual(observed, 1, 'the observer ran once')
  })
}
