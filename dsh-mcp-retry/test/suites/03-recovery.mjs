/**
 * Recovery: one reconnect per outage, the two reconnect paths, the cooldown,
 * cancellation, and the failures that are reported instead of hidden.
 *
 * @module test/suites/03-recovery
 */
import { RECONNECT_FAILED_CODE, RECONNECTED_CODE } from '../../lib/classify.js'
import { check, contains, equal, match, strictEqual, test } from '../lib/harness.mjs'
import { codedError, createFakeHost, createPlugin, invoke, sessionError, sleep, stepAdmission } from '../lib/fake-host.mjs'

const ECHO = 'mcp__srv__echo'
const PING = 'mcp__srv__ping'

/** Run the suite. */
export async function run() {
  await test('an expired session restarts the MCP client once and reports a reconnect', async () => {
    const host = createFakeHost()
    const { wrapper } = createPlugin(host)
    const before = host.ctx.tools.get(ECHO)
    const result = await invoke(host, wrapper, ECHO, () => sessionError())
    check(result.isError === true, 'the call still fails: it was not replayed')
    strictEqual(result.error.info.code, RECONNECTED_CODE, 'with the reconnect code')
    match(result.error.message, /MCP server "srv" rejected the call because its session had expired \(Session not found\)/, 'names the server and the cause')
    match(result.error.message, /the MCP client was restarted/, 'names how it reconnected')
    match(result.error.message, /call "mcp__srv__echo" again/, 'tells the model what to do')
    strictEqual(host.stats.restarts, 1, 'one restart')
    check(host.ctx.tools.get(ECHO) !== before, 'the tool is registered as a new definition')
    check(host.log.lines.some(([, message]) => message.includes('reconnected (restart')), 'the recovery is logged')
  })

  await test('calls failing together on one server share a single recovery', async () => {
    const host = createFakeHost()
    const { wrapper } = createPlugin(host)
    const results = await Promise.all([
      invoke(host, wrapper, ECHO, () => sessionError('echo')),
      invoke(host, wrapper, PING, () => sessionError('ping')),
    ])
    strictEqual(host.stats.restarts, 1, 'one restart for two failures')
    check(results.every((result) => result.error.info.code === RECONNECTED_CODE), 'both calls report the reconnect')
  })

  await test('a sibling call still in flight fails with its own reason before the restart', async () => {
    const host = createFakeHost()
    const { wrapper } = createPlugin(host, { config: { drainTimeoutMs: 2000 } })
    const events = []
    const first = invoke(host, wrapper, ECHO, () => sessionError('echo')).then((result) => { events.push('first') ; return result })
    const second = invoke(host, wrapper, PING, async () => { await sleep(150); events.push('second failed'); return sessionError('ping') })
    const original = host.entries[0].fiber.restart.bind(host.entries[0].fiber)
    host.entries[0].fiber.restart = async () => { events.push('restart'); return original() }
    const [a, b] = await Promise.all([first, second])
    equal(events, ['second failed', 'restart', 'first'], 'the restart waits for the sibling, and both join one recovery')
    strictEqual(host.stats.restarts, 1, 'one restart')
    check(a.error.info.code === RECONNECTED_CODE && b.error.info.code === RECONNECTED_CODE, 'both report the reconnect')
  })

  await test('the drain gives up after drainTimeoutMs', async () => {
    const host = createFakeHost()
    const { wrapper } = createPlugin(host, { config: { drainTimeoutMs: 100 } })
    const startedAt = Date.now()
    void invoke(host, wrapper, PING, () => new Promise(() => {}))
    await sleep(20)
    const result = await invoke(host, wrapper, ECHO, () => sessionError())
    const elapsed = Date.now() - startedAt
    check(elapsed >= 100, `the restart waited for the budget (${elapsed} ms)`)
    strictEqual(result.error.info.code, RECONNECTED_CODE, 'the first call still recovers')
    strictEqual(host.stats.restarts, 1, 'one restart')
  })

  await test('a restart that throws is reported with its error', async () => {
    const host = createFakeHost({ restartError: new Error('previous connection cleanup is incomplete') })
    const { wrapper } = createPlugin(host, { config: { reconnectTimeoutMs: 200 } })
    const result = await invoke(host, wrapper, ECHO, () => sessionError())
    strictEqual(result.error.info.code, RECONNECT_FAILED_CODE, 'failed code')
    match(result.error.message, /restarting its MCP client failed: previous connection cleanup is incomplete/, 'names the restart error')
    contains(result.content[0].text, 'Original error:', 'keeps the original diagnostic')
  })

  await test('a server nothing in the profile owns cannot be reconnected', async () => {
    const host = createFakeHost({ servers: [] })
    const { wrapper } = createPlugin(host, { config: { reconnectTimeoutMs: 200 } })
    const result = await invoke(host, wrapper, 'mcp__ghost__echo', () => sessionError())
    strictEqual(result.error.info.code, RECONNECT_FAILED_CODE, 'failed code')
    match(result.error.message, /no MCP client entry or manager in this profile owns the server/, 'names why')
    strictEqual(host.stats.restarts, 0, 'nothing to restart')
  })

  await test('a server that comes back without the tool is reported', async () => {
    const host = createFakeHost()
    const { wrapper } = createPlugin(host, { config: { reconnectTimeoutMs: 200 } })
    const result = await invoke(host, wrapper, 'mcp__srv__gone', () => sessionError('gone'))
    strictEqual(result.error.info.code, RECONNECT_FAILED_CODE, 'failed code')
    match(result.error.message, /its tools were not registered again/, 'names why')
    strictEqual(host.stats.restarts, 1, 'the client was restarted')
  })

  await test('a second outage right after a recovery is not restarted again', async () => {
    const host = createFakeHost({ restartMs: 20 })
    const { wrapper } = createPlugin(host, { config: { cooldownMs: 60000 } })
    const first = await invoke(host, wrapper, ECHO, () => sessionError())
    strictEqual(first.error.info.code, RECONNECTED_CODE, 'first outage recovers')
    const second = await invoke(host, wrapper, ECHO, () => sessionError())
    strictEqual(host.stats.restarts, 1, 'no second restart')
    strictEqual(second.error.info.code, RECONNECT_FAILED_CODE, 'second failure reports no reconnect')
    match(second.error.message, /cooldown 60000 ms/, 'names the cooldown')
    const ok = await invoke(host, wrapper, ECHO, () => ({ isError: false, value: {}, content: [] }))
    check(ok.isError === false, 'a healthy call passes through')
    const third = await invoke(host, wrapper, ECHO, () => sessionError())
    strictEqual(host.stats.restarts, 2, 'a success in between re-arms the restart')
    strictEqual(third.error.info.code, RECONNECTED_CODE, 'third outage recovers')
  })

  await test('the cooldown expires on its own', async () => {
    const host = createFakeHost()
    const { wrapper } = createPlugin(host, { config: { cooldownMs: 150 } })
    await invoke(host, wrapper, ECHO, () => sessionError())
    await sleep(220)
    await invoke(host, wrapper, ECHO, () => sessionError())
    strictEqual(host.stats.restarts, 2, 'the second restart ran after the cooldown')
  })

  await test('any other answer from the server proves the session alive and re-arms the restart', async () => {
    const host = createFakeHost()
    const { wrapper } = createPlugin(host, { config: { cooldownMs: 60000 } })
    await invoke(host, wrapper, ECHO, () => sessionError())
    strictEqual(host.stats.restarts, 1, 'first outage')
    const rejected = codedError('McpToolError', 'MCP_TOOL_ERROR', 'the server rejected the arguments')
    strictEqual(await invoke(host, wrapper, ECHO, () => rejected), rejected, 'a real answer, even an error, passes through')
    await invoke(host, wrapper, ECHO, () => sessionError())
    strictEqual(host.stats.restarts, 2, 'the next outage is recovered without waiting for the cooldown')
  })

  await test('the MCP client\'s own reconnect is preferred when the transport patch saw the expiry', async () => {
    const host = createFakeHost()
    const { wrapper } = createPlugin(host, {
      config: { nativeGraceMs: 1000 },
      patch: { installed: true, recentlyExpired: () => Date.now() },
    })
    const result = await invoke(host, wrapper, ECHO, async () => {
      // DSH's supervisor re-registers the tools after its own backoff.
      setTimeout(() => {
        host.registry.set(ECHO, { name: ECHO, generation: 'native' })
        host.registry.set(PING, { name: PING, generation: 'native' })
        host.emitChange()
      }, 120)
      return sessionError()
    })
    strictEqual(host.stats.restarts, 0, 'no restart')
    strictEqual(result.error.info.code, RECONNECTED_CODE, 'reconnected')
    match(result.error.message, /the MCP client opened a new session/, 'names the native path')
    check(host.log.lines.some(([, message]) => message.includes('reconnecting on its own')), 'logged')
  })

  await test('a native reconnect that does not return escalates to a restart', async () => {
    const host = createFakeHost()
    const { wrapper } = createPlugin(host, {
      config: { nativeGraceMs: 150 },
      patch: { installed: true, recentlyExpired: () => Date.now() },
    })
    const startedAt = Date.now()
    const result = await invoke(host, wrapper, ECHO, () => sessionError())
    check(Date.now() - startedAt >= 150, 'the native grace was awaited')
    strictEqual(host.stats.restarts, 1, 'then restarted')
    strictEqual(result.error.info.code, RECONNECTED_CODE, 'reconnected')
    match(result.error.message, /the MCP client was restarted/, 'names the restart')
    check(host.log.lines.some(([, message]) => message.includes('tools were not back within 150 ms')), 'the escalation is logged')
  })

  await test('a native expiry elsewhere does not delay the restart', async () => {
    const host = createFakeHost()
    const { wrapper } = createPlugin(host, {
      config: { nativeGraceMs: 500 },
      patch: { installed: true, recentlyExpired: (url) => (url === 'http://other.invalid/mcp' ? Date.now() : undefined) },
    })
    const startedAt = Date.now()
    await invoke(host, wrapper, ECHO, () => sessionError())
    check(Date.now() - startedAt < 400, 'no native grace for another endpoint')
    strictEqual(host.stats.restarts, 1, 'restarted at once')
  })

  await test('cancelling the caller during the wait rejects with the caller\'s reason', async () => {
    const host = createFakeHost({ restartMs: 300 })
    const { wrapper } = createPlugin(host)
    const controller = new AbortController()
    const reason = new Error('user cancelled')
    setTimeout(() => controller.abort(reason), 50)
    const error = await invoke(host, wrapper, ECHO, () => sessionError(), { signal: controller.signal }).then(() => undefined, (caught) => caught)
    strictEqual(error, reason, 'the abort reason is rethrown')
    await sleep(350)
    strictEqual(host.stats.restarts, 1, 'the recovery itself still completed')
  })

  await test('an unsent call joins the running recovery and reports the reconnect', async () => {
    const host = createFakeHost({ restartMs: 150 })
    const { wrapper } = createPlugin(host)
    const first = invoke(host, wrapper, ECHO, () => sessionError())
    await sleep(30)
    const second = await invoke(host, wrapper, PING, () => codedError('McpToolError', 'MCP_SERVER_UNAVAILABLE', 'mcp-client(srv): server is disconnected'))
    await first
    strictEqual(host.stats.restarts, 1, 'one restart')
    strictEqual(second.error.info.code, RECONNECTED_CODE, 'the unsent call is explained')
    match(second.error.message, /was reconnecting and did not accept this call/, 'names the state')
  })

  await test('an unsent call with nothing running is left exactly as it was', async () => {
    const host = createFakeHost()
    const { wrapper } = createPlugin(host)
    const original = codedError('McpToolError', 'MCP_SERVER_UNAVAILABLE', 'mcp-client(srv): server is disconnected')
    const result = await invoke(host, wrapper, PING, () => original)
    strictEqual(result, original, 'same object')
    strictEqual(host.stats.restarts, 0, 'no restart')
  })

  await test('a tool missing during the reconnect window is explained once the server is back', async () => {
    const host = createFakeHost({ restartMs: 150 })
    const { wrapper } = createPlugin(host)
    const first = invoke(host, wrapper, ECHO, () => sessionError())
    await sleep(30)
    const second = await invoke(host, wrapper, PING, () => codedError('ToolNotFoundError', 'UNKNOWN_TOOL', 'unknown tool "mcp__srv__ping"'))
    await first
    strictEqual(second.error.info.code, RECONNECTED_CODE, 'explained')
    match(second.error.message, /tools were momentarily unregistered/, 'names the state')
  })

  await test('a call the registry refuses after the reconnect is explained', async () => {
    const host = createFakeHost()
    const { wrapper } = createPlugin(host)
    const admission = stepAdmission(host, [ECHO, PING])
    const first = await invoke(host, wrapper, ECHO, () => sessionError(), { toolSet: admission })
    strictEqual(first.error.info.code, RECONNECTED_CODE, 'the first call recovered the server')
    // The same step's next exclusive call: the admitted (old) definition is gone.
    const second = await invoke(host, wrapper, PING, () => codedError('ToolNotFoundError', 'UNKNOWN_TOOL', `unknown tool "${PING}"`), { toolSet: admission })
    strictEqual(second.error.info.code, RECONNECTED_CODE, 'explained instead of "unknown tool"')
    match(second.error.message, /re-registered its tools while this step was running/, 'names what happened')
    match(second.error.message, /call the tool again in a new step/, 'says what to do')
    strictEqual(host.stats.restarts, 1, 'no extra restart')
  })

  await test('a tool that is really gone stays unknown', async () => {
    const host = createFakeHost()
    const { wrapper } = createPlugin(host, { config: { reconnectTimeoutMs: 100 } })
    const gone = codedError('ToolNotFoundError', 'UNKNOWN_TOOL', 'unknown tool "mcp__srv__gone"')
    strictEqual(await invoke(host, wrapper, 'mcp__srv__gone', () => gone), gone, 'same object')
    strictEqual(host.stats.restarts, 0, 'no restart')
  })
}
