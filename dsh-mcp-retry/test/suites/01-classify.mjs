/**
 * Classification: what counts as an expired MCP session, how tool names map
 * to servers, and what the model is told afterwards.
 *
 * @module test/suites/01-classify
 */
import {
  classifyFailure,
  compilePatterns,
  DEFAULT_SESSION_PATTERNS,
  parseMcpTool,
  RECONNECT_FAILED_CODE,
  RECONNECTED_CODE,
  reconnectFailedResult,
  reconnectedResult,
  sessionInvalidEvidence,
} from '../../lib/classify.js'
import { check, contains, equal, match, rejects, strictEqual, test } from '../lib/harness.mjs'
import { REAL_UPSTREAM, sessionError } from '../lib/fake-host.mjs'

const patterns = compilePatterns(DEFAULT_SESSION_PATTERNS)

/** Run the suite. */
export async function run() {
  await test('the observed upstream failure reads as an expired session', () => {
    const evidence = sessionInvalidEvidence(
      'MCP tool "devops" failed: CLIENT_HTTP_NOT_IMPLEMENTED: Error POSTing to endpoint: ' + REAL_UPSTREAM,
      patterns,
    )
    strictEqual(evidence, 'Session not found', 'the matched fragment names the cause')
  })

  await test('other session-loss wordings and the -32001 code read as expired', () => {
    for (const text of [
      'JSON-RPC error -32001: Session not found',
      '{"jsonrpc":"2.0","error":{"code":-32001,"message":"Session terminated"}}',
      'Bad Request: Mcp-Session-Id header required',
      'The session has expired',
      'Invalid session id',
    ]) {
      check(sessionInvalidEvidence(text, patterns) !== undefined, `expected a session-invalid match for: ${text}`)
    }
  })

  await test('ordinary failures never read as expired', () => {
    for (const text of [
      'MCP tool "x" failed: JSON-RPC error -32000: upstream database unavailable',
      'MCP tool "x" failed: CONNECTION_CLOSED: Connection closed',
      'MCP tool "x" failed: REQUEST_TIMEOUT: Request timed out',
      'fetch failed, cause: connect ECONNREFUSED 10.8.185.55:8080',
      'tool "ping" not found on this server',
    ]) {
      check(sessionInvalidEvidence(text, patterns) === undefined, `expected no match for: ${text}`)
    }
  })

  await test('invalid patterns are rejected with the offending source', async () => {
    await rejects(() => compilePatterns(['(unclosed']), /invalid pattern/, 'an invalid regex fails')
    await rejects(() => compilePatterns('nope'), /array of regex sources/, 'a non-array fails')
    await rejects(() => compilePatterns(['']), /non-empty/, 'an empty source fails')
  })

  await test('public names split into server and tool', () => {
    equal(parseMcpTool('mcp__vcp-mcp-server__devops'), { server: 'vcp-mcp-server', tool: 'devops' }, 'plain split')
    equal(parseMcpTool('mcp__a__b__c'), { server: 'a', tool: 'b__c' }, 'fallback splits at the first separator')
    equal(parseMcpTool('mcp__a__b__c', ['a__b', 'a']), { server: 'a__b', tool: 'c' }, 'a known server name containing the separator wins')
    strictEqual(parseMcpTool('read'), undefined, 'a native tool is not an MCP tool')
    strictEqual(parseMcpTool('mcp__x__'), undefined, 'an empty tool part is rejected')
    strictEqual(parseMcpTool('mcp____y'), undefined, 'an empty server part is rejected')
  })

  await test('only the bridge catch-all code with session text classifies as expired', () => {
    const failure = classifyFailure(sessionError('lark'), patterns)
    strictEqual(failure?.kind, 'session-invalid', 'the real failure classifies')
    strictEqual(failure?.evidence, 'Session not found', 'the evidence is the matched text')
    strictEqual(classifyFailure({ isError: true, error: { message: 'MCP tool "x" failed: CONNECTION_CLOSED: Session not found', info: { name: 'McpToolError', code: 'MCP_CONNECTION_CLOSED' } } }, patterns), undefined, 'an unknown-outcome code is left alone even with session text')
    strictEqual(classifyFailure({ isError: true, error: { message: 'MCP tool "x" failed: REQUEST_TIMEOUT: Request timed out', info: { name: 'McpToolError', code: 'MCP_TIMEOUT' } } }, patterns), undefined, 'a timeout is left alone')
    strictEqual(classifyFailure({ isError: false, value: {}, content: [] }, patterns), undefined, 'a success is left alone')
  })

  await test('unsent and unknown-tool codes are reported for joining only', () => {
    strictEqual(classifyFailure({ isError: true, error: { message: 'x', info: { code: 'MCP_SERVER_UNAVAILABLE' } } }, patterns)?.kind, 'unavailable', 'unsent')
    strictEqual(classifyFailure({ isError: true, error: { message: 'unknown tool "x"', info: { code: 'UNKNOWN_TOOL' } } }, patterns)?.kind, 'unknown-tool', 'unknown tool')
    strictEqual(classifyFailure({ isError: true, error: { message: 'boom', info: { code: 'TOOL_TIMEOUT' } } }, patterns), undefined, 'other codes pass through')
  })

  await test('results carry their own codes, the cause, and the original error', () => {
    const original = sessionError('devops')
    const back = reconnectedResult({ server: 'srv', toolName: 'mcp__srv__devops', cause: 'MCP server "srv" rejected the call because its session had expired (Session not found).', how: 'the MCP client was restarted', waitedMs: 1234.4, original })
    check(back.isError === true, 'still a failed call')
    strictEqual(back.error.info.code, RECONNECTED_CODE, 'reconnected code')
    match(back.error.message, /call "mcp__srv__devops" again/, 'tells the model to call again')
    match(back.error.message, /1234 ms/, 'reports the wait')
    contains(back.content[0].text, 'Original error: MCP tool "devops" failed', 'keeps the original diagnostic')
    const failed = reconnectFailedResult({ server: 'srv', toolName: 'mcp__srv__devops', evidence: 'Session not found', waitedMs: 10, reason: 'its tools were not registered again', original })
    strictEqual(failed.error.info.code, RECONNECT_FAILED_CODE, 'failed code')
    match(failed.error.message, /did not restore its tools within 10 ms: its tools were not registered again/, 'names why')
  })
}
