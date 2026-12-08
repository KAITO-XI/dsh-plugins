/**
 * The `tools/execute` wrapper: what it leaves alone, what it reports, and how
 * it fails open.
 *
 * @module test/suites/04-wrapper
 */
import { check, match, strictEqual, test } from '../lib/harness.mjs'
import { codedError, createFakeHost, createPlugin, invoke, sessionError, success } from '../lib/fake-host.mjs'

const ECHO = 'mcp__srv__echo'

/** Run the suite. */
export async function run() {
  await test('tools that are not MCP tools are delegated untouched', async () => {
    const host = createFakeHost()
    const { wrapper } = createPlugin(host)
    let calls = 0
    const value = success('x')
    const result = await wrapper({ name: 'read' }, async () => { calls += 1; return value })
    strictEqual(calls, 1, 'delegated once')
    strictEqual(result, value, 'same result object')
    strictEqual(await wrapper({ name: 42 }, async () => { calls += 1; return value }), value, 'a non-string name delegates')
    strictEqual(await wrapper(undefined, async () => { calls += 1; return value }), value, 'a missing execution delegates')
    strictEqual(calls, 3, 'three delegations')
  })

  await test('a successful MCP call is returned as is', async () => {
    const host = createFakeHost()
    const { wrapper } = createPlugin(host)
    const value = success('pong')
    strictEqual(await invoke(host, wrapper, ECHO, () => value), value, 'same result object')
    strictEqual(host.stats.restarts, 0, 'no restart')
    strictEqual(host.log.lines.length, 0, 'nothing logged')
  })

  await test('failures that are not an expired session keep their identity', async () => {
    const host = createFakeHost()
    const { wrapper } = createPlugin(host)
    for (const failure of [
      codedError('McpToolError', 'MCP_TOOL_ERROR', 'the server rejected the arguments'),
      codedError('McpLocalError', 'MCP_CONNECTION_CLOSED', 'MCP tool "echo" failed: MCP connection closed'),
      codedError('McpToolError', 'MCP_TIMEOUT', 'MCP tool "echo" failed: REQUEST_TIMEOUT: Request timed out'),
      codedError('McpToolError', 'MCP_REQUEST_FAILED', 'MCP tool "echo" failed: JSON-RPC error -32000: upstream database unavailable'),
      codedError('ToolTimeoutError', 'TOOL_TIMEOUT', 'tool call timed out after 1000ms'),
    ]) {
      strictEqual(await invoke(host, wrapper, ECHO, () => failure), failure, `${failure.error.info.code} is passed through`)
    }
    strictEqual(host.stats.restarts, 0, 'no restart')
    strictEqual(host.log.lines.length, 0, 'nothing logged')
  })

  await test('the definition that ran the call is handed to the recovery', async () => {
    const host = createFakeHost()
    const { wrapper, coordinator } = createPlugin(host, { config: { reconnectTimeoutMs: 100 } })
    let seen
    coordinator.handle = async (request) => { seen = request; return undefined }
    const failure = sessionError()
    const result = await invoke(host, wrapper, ECHO, () => failure)
    strictEqual(result, failure, 'no replacement result: the original is returned')
    strictEqual(seen.failedDef, host.ctx.tools.get(ECHO), 'the definition captured before the call')
    strictEqual(seen.original, failure, 'the original result')
    strictEqual(seen.toolName, ECHO, 'the public name')
    strictEqual(seen.server, 'srv', 'the server')
    strictEqual(seen.scope, undefined, 'the calling scope')
  })

  await test('an internal error of the wrapper never replaces the tool result', async () => {
    const host = createFakeHost()
    const { wrapper, coordinator } = createPlugin(host)
    coordinator.handle = async () => { throw new Error('bug in recovery') }
    const failure = sessionError()
    const result = await invoke(host, wrapper, ECHO, () => failure)
    strictEqual(result, failure, 'the original failure is returned')
    match(host.log.lines.at(-1)[1], /recovering "srv" after a session failure threw: bug in recovery/, 'the bug is logged')
  })

  await test('a cancelled caller keeps its cancellation', async () => {
    const host = createFakeHost()
    const { wrapper, coordinator } = createPlugin(host)
    coordinator.handle = async () => { throw new Error('cancelled') }
    const controller = new AbortController()
    controller.abort()
    const error = await invoke(host, wrapper, ECHO, () => sessionError(), { signal: controller.signal }).then(() => undefined, (caught) => caught)
    strictEqual(error?.message, 'cancelled', 'the rejection propagates')
  })

  await test('a call is counted as in flight exactly while its body runs', async () => {
    const host = createFakeHost()
    const { wrapper, coordinator } = createPlugin(host, { config: { drainTimeoutMs: 400 } })
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    const slow = invoke(host, wrapper, 'mcp__srv__ping', () => { entered.resolve(); return release.promise })
    await entered.promise
    const startedAt = Date.now()
    const fast = await invoke(host, wrapper, ECHO, () => sessionError())
    const elapsed = Date.now() - startedAt
    check(elapsed >= 380, `the restart waited for the slow sibling's body or the drain budget (${elapsed} ms)`)
    release.resolve(sessionError('ping'))
    const late = await slow
    check(late.isError === true, 'the slow call failed on its own')
    strictEqual(host.stats.restarts, 1, 'one restart')
  })
}
