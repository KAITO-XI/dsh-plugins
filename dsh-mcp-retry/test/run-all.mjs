#!/usr/bin/env node
/**
 * One-command entry point for the `@local/dsh-mcp-retry` verification suite.
 *
 *   node dsh-mcp-retry/test/run-all.mjs
 *
 * Exit codes:
 *   0 — every test passed
 *   1 — at least one test failed
 *   2 — the harness itself could not run
 *
 * The suite needs only Node.js (>= 22 for `Promise.withResolvers`); it never
 * touches a DSH profile. The in-host verification is described in README.md.
 *
 * @module test/run-all
 */
import { setSuite, summary, test } from './lib/harness.mjs'

/** Ordered suite modules: label + dynamic import specifier. */
const SUITES = [
  ['01 失效判定与结果构造 (classification + model-facing results)', './suites/01-classify.mjs'],
  ['02 插件配置 (config validation + apply wiring)', './suites/02-config.mjs'],
  ['03 恢复协调 (single-flight, native path, restart, cooldown, cancel)', './suites/03-recovery.mjs'],
  ['04 tools/execute 包装器 (passthrough + fail-open)', './suites/04-wrapper.mjs'],
  ['05 传输层补丁 (transport patch: detect, drain, close, restore)', './suites/05-transport-patch.mjs'],
  ['06 测试用 MCP 服务器 (reproduces the production failure signature)', './suites/06-test-server.mjs'],
]

/**
 * Print one aligned section header.
 * @param {string} text Header text.
 */
function banner(text) {
  process.stdout.write(`\n${'='.repeat(78)}\n${text}\n${'='.repeat(78)}\n`)
}

/**
 * Run every suite in order and report.
 */
async function main() {
  banner('@local/dsh-mcp-retry — verification suite')
  process.stdout.write(`node ${process.version}\n`)
  const startedAt = Date.now()
  for (const [label, specifier] of SUITES) {
    setSuite(label)
    banner(label)
    const suiteStartedAt = Date.now()
    let suiteModule
    try {
      suiteModule = await import(specifier)
    } catch (error) {
      await test(`suite could not be imported (${specifier})`, async () => { throw error })
      continue
    }
    try {
      await suiteModule.run()
    } catch (error) {
      await test('suite aborted with an uncaught harness error', async () => { throw error })
    }
    process.stdout.write(`  ↳ ${((Date.now() - suiteStartedAt) / 1000).toFixed(1)}s\n`)
  }

  const result = summary()
  const passing = result.tests - result.failedTests
  banner('RESULT')
  process.stdout.write(`tests      ${passing}/${result.tests} passed · ${result.failedTests} failed\n`)
  process.stdout.write(`assertions ${result.assertions}\n`)
  process.stdout.write(`duration   ${((Date.now() - startedAt) / 1000).toFixed(1)}s\n`)
  if (result.failures.length > 0) {
    process.stdout.write('\nFAILURES:\n')
    for (const failure of result.failures) process.stdout.write(`  ✗ ${failure.id}\n      ${failure.message.split('\n').join('\n      ')}\n`)
  }
  process.stdout.write(`\nVERDICT: ${result.failedTests === 0 ? 'PASS' : 'FAIL'}\n`)
  process.exitCode = result.failedTests === 0 ? 0 : 1
}

main().catch((error) => {
  banner('HARNESS ERROR')
  process.stdout.write(`${error instanceof Error ? `${error.message}\n${error.stack}` : String(error)}\n`)
  process.exitCode = 2
})
