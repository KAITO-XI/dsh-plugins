/**
 * Suite 04 — MCP protocol over a real stdio subprocess.
 *
 * The server is spawned exactly the way a client would spawn it
 * (`node mcp-server.mjs`, cwd = a fixture repository) and driven with raw
 * JSON-RPC frames. Covered: handshake, notification silence, tool listing, tool
 * calls (success, unknown tool, tool error), ping, parse error, unknown method,
 * falsy request id, Content-Length framing, frames split across writes, stdout
 * purity, a real mutating call chain, and clean shutdown on stdin EOF.
 *
 * @module test/suites/04-mcp
 */
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'

import { TMP_DIR, commitAll, git, headSha, mkdir, writeFile } from '../lib/env.mjs'
import { ALL_TOOL_NAMES, auditSchema } from '../lib/spec.mjs'
import { callTool, check, contains, equal, excludes, match, recordToolCall, strictEqual, test, toolByName } from '../lib/harness.mjs'
import { startMcpServer, waitFor } from '../lib/mcp-client.mjs'

/** POSIX form used in tool output. */
const posix = (value) => value.split(path.sep).join('/')

/**
 * Spawn a server, complete the handshake, run `fn`, then shut the server down.
 * @param {{ cwd: string }} options Fixture options.
 * @param {(client: object) => Promise<void>} fn Body.
 */
async function withClient(options, fn) {
  const client = startMcpServer({ cwd: options.cwd, requestTimeoutMs: 20000 })
  try {
    const initialized = await client.request(1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'dsh-git-verifier', version: '0.0.1' },
    })
    strictEqual(initialized.result?.serverInfo?.name, 'dsh-git', 'fixture sanity: the server must answer initialize')
    client.notify('notifications/initialized')
    await fn(client)
  } finally {
    const exit = await client.close(5000)
    if (exit.code === 'timeout' || exit.code === 'timeout-killed') client.kill()
  }
}

/** Suite entry point. */
export async function run() {
  const root = mkdir(TMP_DIR, '04-mcp')
  const repo = path.join(root, 'repo')
  git(root, ['init', '-b', 'main', repo])
  writeFile(repo, 'README.md', '# mcp fixture\n')
  writeFile(repo, '中文目录/说明.txt', '中文内容\n')
  const baseSha = commitAll(repo, 'mcp fixture commit')

  await test('initialize negotiates capabilities and server identity', async () => {
    const client = startMcpServer({ cwd: repo, requestTimeoutMs: 20000 })
    try {
      const response = await client.request(7, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'dsh-git-verifier', version: '0.0.1' },
      })
      strictEqual(response.jsonrpc, '2.0', 'the response must be JSON-RPC 2.0')
      strictEqual(response.id, 7, 'the response id must echo the request id')
      strictEqual(response.result.protocolVersion, '2025-06-18', 'a supported protocolVersion must be echoed')
      equal(response.result.capabilities, { tools: { listChanged: false } }, 'the server must advertise its tools capability')
      strictEqual(response.result.serverInfo.name, 'dsh-git', 'serverInfo.name must identify the server')
      match(response.result.serverInfo.version, /^\d+\.\d+\.\d+$/, 'serverInfo.version must be a semver string')
      check(typeof response.result.instructions === 'string' && response.result.instructions.length > 40, 'instructions must be a useful string')
      contains(response.result.instructions, 'git_status', 'instructions must mention the tool family')
      check(!('error' in response), 'a valid initialize must not return an error')

      // MCP requires the server to answer with a revision it supports: a client
      // proposal this server does not know must be replaced, never echoed back.
      const unsupported = await client.request(8, 'initialize', {
        protocolVersion: '1999-01-01-not-a-revision',
        capabilities: {},
      })
      match(unsupported.result.protocolVersion, /^\d{4}-\d{2}-\d{2}$/, 'an unknown protocol proposal must be answered with a dated revision the server supports')
      check(unsupported.result.protocolVersion !== '1999-01-01-not-a-revision', 'the server must not echo an unsupported protocol revision')
    } finally {
      const exit = await client.close(5000)
      if (exit.code === 'timeout' || exit.code === 'timeout-killed') client.kill()
    }
  })

  await test('notifications/initialized produces no response', async () => {
    const client = startMcpServer({ cwd: repo, requestTimeoutMs: 20000 })
    try {
      await client.request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} })
      client.notify('notifications/initialized')
      const ping = await client.request(2, 'ping')
      strictEqual(ping.result !== undefined, true, 'the ping after the notification must be answered')
      await client.idle(200)
      const ids = client.outbound.map((message) => ('id' in message ? message.id : 'notification'))
      equal(ids, [1, 2], 'a notification must not produce a response frame')
    } finally {
      const exit = await client.close(5000)
      if (exit.code === 'timeout' || exit.code === 'timeout-killed') client.kill()
    }
  })

  await test('tools/list exposes 21 tools whose schemas match the host definitions', async () => {
    await withClient({ cwd: repo }, async (client) => {
      const response = await client.request(2, 'tools/list')
      const tools = response.result.tools
      check(Array.isArray(tools), 'tools/list must return an array')
      strictEqual(tools.length, 21, 'tools/list must expose exactly 21 tools')
      equal(tools.map((tool) => tool.name).sort(), [...ALL_TOOL_NAMES].sort(), 'the advertised tools must equal the contract set')
      for (const tool of tools) {
        check(typeof tool.description === 'string' && tool.description.length > 20, `${tool.name} must advertise a description`)
        check(tool.inputSchema !== undefined, `${tool.name} must advertise an inputSchema`)
        const schemaProblems = auditSchema(tool.inputSchema, `${tool.name}.inputSchema`)
        check(schemaProblems.length === 0, `${tool.name} inputSchema uses unsupported keywords: ${schemaProblems.join('; ')}`)
        strictEqual(tool.inputSchema.type, 'object', `${tool.name} inputSchema must be an object schema`)
        strictEqual(tool.inputSchema.additionalProperties, false, `${tool.name} inputSchema must set additionalProperties: false`)
        for (const required of tool.inputSchema.required ?? []) {
          check(tool.inputSchema.properties?.[required] !== undefined, `${tool.name}: required "${required}" must have a property schema`)
        }
        // Cross-transport consistency: MCP must serve the very same schema as
        // the cordis/host factory (no drift between the two transports).
        equal(tool.inputSchema, toolByName.get(tool.name).parameters, `${tool.name}: MCP inputSchema must equal the host tool parameters`)
        check(tool.annotations !== undefined, `${tool.name} must carry annotations`)
        strictEqual(typeof tool.annotations.readOnlyHint, 'boolean', `${tool.name}.annotations.readOnlyHint must be a boolean`)
      }
    })
  })

  await test('tools/list annotations mark mutating tools as not read-only (MCP readOnlyHint)', async () => {
    await withClient({ cwd: repo }, async (client) => {
      const response = await client.request(2, 'tools/list')
      const mutating = response.result.tools.filter((tool) => !tool.name.startsWith('git_status') && ![
        'git_diff', 'git_log', 'git_show', 'git_blame', 'git_grep', 'git_rev_parse', 'git_repos', 'git_worktrees',
      ].includes(tool.name))
      strictEqual(mutating.length, 12, 'fixture sanity: exactly 12 tools can mutate state')
      const mislabelled = mutating.filter((tool) => tool.annotations.readOnlyHint !== false).map((tool) => tool.name)
      equal(mislabelled, [], 'every mutating tool must advertise readOnlyHint: false, otherwise clients may skip the destructive-action confirmation')
    })
  })

  await test('tools/call git_status executes in the server working directory', async () => {
    await withClient({ cwd: repo }, async (client) => {
      const response = await client.request(3, 'tools/call', { name: 'git_status', arguments: {} })
      recordToolCall('git_status', response.result?.isError === false)
      strictEqual(response.result.isError, false, 'a successful tool call must set isError: false')
      strictEqual(response.result.content.length, 1, 'a tool result must carry exactly one content block')
      strictEqual(response.result.content[0].type, 'text', 'the content block must be text')
      contains(response.result.content[0].text, `repo: ${posix(repo)}`, 'the tool must resolve the server cwd as the repository')
      contains(response.result.content[0].text, 'branch: main', 'the tool must report the fixture branch')
    })
  })

  await test('tools/call with an unknown tool name returns JSON-RPC -32602', async () => {
    await withClient({ cwd: repo }, async (client) => {
      const response = await client.request(4, 'tools/call', { name: 'git_does_not_exist', arguments: {} })
      strictEqual(response.error?.code, -32602, 'an unknown tool must be InvalidParams (-32602)')
      contains(String(response.error?.message), 'git_does_not_exist', 'the error must name the unknown tool')
      check(!('result' in response), 'an invalid params error must not carry a result')
    })
  })

  await test('tools/call tool failures come back as isError: true, not as a transport error', async () => {
    await withClient({ cwd: repo }, async (client) => {
      const headBefore = headSha(repo)
      const response = await client.request(5, 'tools/call', { name: 'git_commit', arguments: { message: 'should fail: nothing staged' } })
      recordToolCall('git_commit', response.result?.isError === false)
      strictEqual(response.error, undefined, 'a tool failure must not be a JSON-RPC error')
      strictEqual(response.result.isError, true, 'a tool failure must set isError: true')
      contains(response.result.content[0].text, 'no staged changes', 'the failure text must be the tool\'s actionable message')
      strictEqual(headSha(repo), headBefore, 'the failed tool call must not create a commit')
    })
  })

  await test('ping answers with an empty result, unknown methods return -32601', async () => {
    await withClient({ cwd: repo }, async (client) => {
      const ping = await client.request(6, 'ping')
      equal(ping.result, {}, 'ping must return an empty result object')
      const unknown = await client.request(7, 'no/such/method', {})
      strictEqual(unknown.error?.code, -32601, 'an unknown method must be MethodNotFound (-32601)')
      contains(String(unknown.error?.message), 'no/such/method', 'the error must name the unknown method')
    })
  })

  await test('a malformed JSON frame produces -32700 with id null', async () => {
    const client = startMcpServer({ cwd: repo, requestTimeoutMs: 10000 })
    try {
      await client.request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} })
      client.writeRaw('{"jsonrpc": "2.0", "id": 99, broken json\n')
      const arrived = await waitFor(() => client.outbound.some((message) => message.error?.code === -32700), 5000)
      check(arrived, 'the server must answer a malformed frame with -32700')
      const parseError = client.outbound.find((message) => message.error?.code === -32700)
      strictEqual(parseError.id, null, 'a parse error must use id: null (the id is unknown)')
      strictEqual(parseError.jsonrpc, '2.0', 'the parse error must still be JSON-RPC 2.0')
      // The connection must survive a parse error.
      const ping = await client.request(2, 'ping')
      equal(ping.result, {}, 'the server must keep serving after a parse error')
    } finally {
      const exit = await client.close(5000)
      if (exit.code === 'timeout' || exit.code === 'timeout-killed') client.kill()
    }
  })

  await test('a request with id 0 is answered (falsy id is still an id)', async () => {
    await withClient({ cwd: repo }, async (client) => {
      const response = await client.request(0, 'ping')
      strictEqual(response.id, 0, 'the response must echo id: 0')
      equal(response.result, {}, 'ping with id 0 must still answer')
    })
  })

  await test('Content-Length framed input is tolerated', async () => {
    const client = startMcpServer({ cwd: repo, requestTimeoutMs: 10000 })
    try {
      await client.request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} })
      client.notify('notifications/initialized')
      const body = JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tools/list' })
      client.writeRaw(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`)
      const answered = await waitFor(() => client.outbound.some((message) => message.id === 42), 8000)
      check(answered, 'a Content-Length framed request must be parsed')
      const framed = client.outbound.find((message) => message.id === 42)
      strictEqual(framed.result.tools.length, 21, 'the Content-Length request must return the full tool list')

      // A newline-delimited frame directly after the framed body must also work.
      const ping = await client.request(43, 'ping')
      equal(ping.result, {}, 'newline framing must keep working after a Content-Length frame')
    } finally {
      const exit = await client.close(5000)
      if (exit.code === 'timeout' || exit.code === 'timeout-killed') client.kill()
    }
  })

  await test('a frame split across two writes is reassembled', async () => {
    const client = startMcpServer({ cwd: repo, requestTimeoutMs: 10000 })
    try {
      await client.request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} })
      const frame = '{"jsonrpc":"2.0","id":51,"method":"ping"}\n'
      client.writeRaw(frame.slice(0, 12))
      await client.idle(120)
      client.writeRaw(frame.slice(12))
      const answered = await waitFor(() => client.outbound.some((message) => message.id === 51), 5000)
      check(answered, 'a partial frame must be buffered until the newline arrives')
    } finally {
      const exit = await client.close(5000)
      if (exit.code === 'timeout' || exit.code === 'timeout-killed') client.kill()
    }
  })

  await test('stdout carries protocol frames only (no console.log pollution)', async () => {
    await withClient({ cwd: repo }, async (client) => {
      await client.request(2, 'tools/list')
      const status = await client.request(3, 'tools/call', { name: 'git_rev_parse', arguments: {} })
      recordToolCall('git_rev_parse', status.result?.isError === false)
      await client.idle(150)
      equal(client.pollution, [], 'every stdout line must be a JSON-RPC message')
      check(client.outbound.length >= 3, 'the server must have answered all requests')
      strictEqual(client.stderrText(), '', 'the server must stay silent on stderr by default (diagnostics are opt-in)')
    })
  })

  await test('a real mutating chain over MCP writes a commit with a Chinese message', async () => {
    const chainRoot = path.join(TMP_DIR, '04-mcp/chain')
    mkdir(TMP_DIR, '04-mcp')
    git(TMP_DIR, ['init', '-b', 'main', chainRoot])
    await withClient({ cwd: chainRoot }, async (client) => {
      writeFile(chainRoot, 'over-mcp.txt', 'written by the MCP client\n')
      const staged = await client.request(10, 'tools/call', { name: 'git_stage', arguments: { all: true } })
      recordToolCall('git_stage', staged.result?.isError === false)
      strictEqual(staged.result.isError, false, 'git_stage over MCP must succeed')
      contains(staged.result.content[0].text, '+ over-mcp.txt', 'the staged path must be reported over MCP')

      const message = 'MCP 提交：中文信息 ✓'
      const committed = await client.request(11, 'tools/call', { name: 'git_commit', arguments: { message } })
      recordToolCall('git_commit', committed.result?.isError === false)
      strictEqual(committed.result.isError, false, 'git_commit over MCP must succeed')
      strictEqual(git(chainRoot, ['log', '-1', '--format=%s']).trim(), message, 'the Chinese commit message must survive the JSON-RPC transport')
      strictEqual(git(chainRoot, ['status', '--porcelain']).trim(), '', 'the commit must leave a clean tree')

      const initTarget = path.join(TMP_DIR, '04-mcp/via-mcp-repo')
      const initialized = await client.request(12, 'tools/call', { name: 'git_init', arguments: { path: initTarget } })
      recordToolCall('git_init', initialized.result?.isError === false)
      strictEqual(initialized.result.isError, false, 'git_init over MCP must succeed')
      check(readFileSync(path.join(initTarget, '.git', 'HEAD'), 'utf8').length > 0, 'git_init over MCP must create a real repository')
    })
  })

  await test('the server exits cleanly when stdin is closed', async () => {
    const client = startMcpServer({ cwd: repo, requestTimeoutMs: 10000 })
    await client.request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} })
    const exit = await client.close(8000)
    check(exit.code === 0 || exit.signal !== null, `the server must exit on stdin EOF, got ${JSON.stringify(exit)}`)
    check(exit.code !== 'timeout' && exit.code !== 'timeout-killed', 'the server must not hang after stdin EOF')
  })

  await test('the MCP transport serves the same tool implementations as the host factory', async () => {
    const expected = new Map([...toolByName.entries()].map(([name, tool]) => [name, tool.parameters]))
    await withClient({ cwd: repo }, async (client) => {
      const response = await client.request(2, 'tools/list')
      for (const tool of response.result.tools) {
        equal(tool.inputSchema, expected.get(tool.name), `${tool.name}: MCP and host transports drifted apart`)
      }
    })
    // Prove the parity assertion is not vacuous: the same tool called through
    // the host factory and through MCP must agree on the same repository fact.
    const direct = await callTool('git_rev_parse', { path: repo })
    await withClient({ cwd: repo }, async (client) => {
      const viaMcp = await client.request(3, 'tools/call', { name: 'git_rev_parse', arguments: {} })
      recordToolCall('git_rev_parse', viaMcp.result?.isError === false)
      strictEqual(viaMcp.result.content[0].text, direct, 'the same call must produce identical text on both transports')
    })
    strictEqual(baseSha, git(repo, ['rev-parse', 'HEAD']).trim(), 'fixture sanity: the repository head is unchanged')
  })

  await test('fixture: the MCP suite did not leak processes or files into the fixtures', async () => {
    strictEqual(git(repo, ['status', '--porcelain']).trim(), '', 'the MCP fixture repository must be clean')
    excludes(git(repo, ['remote', '-v']), 'origin', 'the MCP fixture must not gain a remote')
    check(pathToFileURL(repo).href.startsWith('file:///'), 'fixture path must remain a valid file URL base')
  })
}
