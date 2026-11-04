#!/usr/bin/env node
/**
 * One-command entry point for the independent `@local/dsh-git` verification
 * suite.
 *
 *   node impl/dsh-git/test/run-all.mjs
 *
 * Exit codes:
 *   0 — every suite passed (no failing test, no harness error)
 *   1 — at least one test failed (see the failure list; the implementation is
 *       expected to be fixed, or the deviation to be accepted explicitly)
 *   2 — the harness itself could not run (e.g. a suite could not be imported)
 *
 * Everything the suite writes lives in `test/tmp/`, which is wiped at startup,
 * so a run never touches the developer's repositories or git configuration.
 *
 * @module test/run-all
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { TMP_DIR, isolateProcessEnv, resetTmp } from './lib/env.mjs'
import { setSuite, summary, test } from './lib/harness.mjs'

/** Ordered suite modules: label + dynamic import specifier. */
const SUITES = [
  ['01 工具定义合规 (.mjs factory contract)', './suites/01-definitions.mjs'],
  ['02a 真实仓库集成 · 只读工具 (9 read tools)', './suites/02a-repository-read.mjs'],
  ['02b 真实仓库集成 · 写/网络工具 (12 write tools)', './suites/02b-repository-write.mjs'],
  ['03a 安全红线反证 (confirm guards + state proof)', './suites/03-safety.mjs'],
  ['03b 参数注入反证 (option smuggling + regressions)', './suites/03b-injection.mjs'],
  ['04 MCP 协议全链路 (stdio subprocess)', './suites/04-mcp.mjs'],
  ['05 cordis host 契约 (index.js + 静态约束)', './suites/05-cordis.mjs'],
  ['06 编码与 Windows 边界 (UTF-8 / CRLF / quotepath)', './suites/06-encoding.mjs'],
  ['07 健壮性 (截断 / 边界 / 超时 / 无状态残留)', './suites/07-robustness.mjs'],
]

/**
 * Print one aligned section header.
 * @param {string} text Header text.
 */
function banner(text) {
  process.stdout.write(`\n${'='.repeat(78)}\n${text}\n${'='.repeat(78)}\n`)
}

/**
 * Run every suite in order and return the collected summary.
 * @returns {Promise<ReturnType<typeof summary>>} Run summary.
 */
async function main() {
  banner('@local/dsh-git — independent verification suite (verifier, not the implementer)')
  process.stdout.write(`node ${process.version} · git ${(await import('node:child_process')).execFileSync('git', ['--version'], { encoding: 'utf8' }).trim()}\n`)
  process.stdout.write(`cwd  ${process.cwd()}\n`)

  resetTmp()
  isolateProcessEnv()
  process.stdout.write(`tmp  ${TMP_DIR} (wiped at startup)\n`)

  const startedAt = Date.now()
  for (const [label, specifier] of SUITES) {
    setSuite(label)
    banner(label)
    const suiteStarted = Date.now()
    let suiteModule
    try {
      suiteModule = await import(specifier)
    } catch (error) {
      await test(`suite could not be imported (${specifier})`, async () => {
        throw error
      })
      continue
    }
    try {
      await suiteModule.run()
    } catch (error) {
      await test('suite aborted with an uncaught harness error', async () => {
        throw error
      })
    }
    process.stdout.write(`  ↳ ${((Date.now() - suiteStarted) / 1000).toFixed(1)}s\n`)
  }

  const result = summary()
  const durationSeconds = ((Date.now() - startedAt) / 1000).toFixed(1)

  banner('RESULT')
  const passingTests = result.tests - result.failedTests
  process.stdout.write(
    `tests      ${passingTests}/${result.tests} passed · ${result.failedTests} failed\n`
    + `assertions ${result.assertions}\n`
    + `scenarios  ${result.tests} (one per independent behaviour)\n`
    + `tools      ${result.coveredTools.length}/21 exercised\n`
    + `duration   ${durationSeconds}s\n`,
  )

  if (result.warnings.length > 0) {
    process.stdout.write(`\nWARNINGS (${result.warnings.length}, not counted as failures):\n`)
    for (const entry of result.warnings) process.stdout.write(`  ⚠ [${entry.suite}] ${entry.message}\n`)
  }

  if (result.failures.length > 0) {
    process.stdout.write(`\nFAILURES (${result.failures.length}):\n`)
    for (const failure of result.failures) {
      process.stdout.write(`  ✗ ${failure.id}\n`)
      for (const line of String(failure.message).split('\n')) process.stdout.write(`      ${line}\n`)
      if (failure.stack !== '') process.stdout.write(`      at ${failure.stack}\n`)
    }
  } else {
    process.stdout.write('\nFAILURES: none\n')
  }

  process.stdout.write('\nPER-TOOL COVERAGE:\n')
  const names = Object.keys(result.toolCalls)
  for (const name of names) {
    const stats = result.toolCalls[name]
    process.stdout.write(`  ${name.padEnd(15)} calls=${String(stats.total).padStart(3)} ok=${String(stats.ok).padStart(3)} failed=${String(stats.failed).padStart(2)}\n`)
  }

  mkdirSync(TMP_DIR, { recursive: true })
  const reportPath = path.join(TMP_DIR, 'last-run.json')
  writeFileSync(reportPath, `${JSON.stringify({ ...result, durationSeconds, generatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8')
  process.stdout.write(`\nfull report: ${reportPath}\n`)

  if (result.failedTests > 0) {
    process.stdout.write(`\nVERDICT: FAIL — ${result.failedTests} failing test(s)\n`)
    process.exitCode = 1
  } else {
    process.stdout.write('\nVERDICT: PASS — every contract assertion held\n')
    process.exitCode = 0
  }
}

main().catch((error) => {
  banner('HARNESS ERROR')
  process.stdout.write(`${error instanceof Error ? `${error.message}\n${error.stack}` : String(error)}\n`)
  process.exitCode = 2
})
