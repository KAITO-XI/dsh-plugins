/**
 * Minimal sequential test harness for the `@local/dsh-git` verification suite.
 *
 * Design goals:
 * - a failing assertion never aborts the remaining tests (one defect must not
 *   hide the next one), but it always fails the process exit code;
 * - every `check()` counts as one assertion, so the report can state an exact
 *   coverage number;
 * - tool executions go through an instrumented facade that records which of the
 *   21 tools were actually exercised and how often.
 *
 * @module test/lib/harness
 */
import { createReadTools } from '../../lib/tools-read.mjs'
import { createWriteTools } from '../../lib/tools-write.mjs'

/** Error type thrown by the assertion helpers. */
export class AssertionFailure extends Error {
  constructor(message) {
    super(message)
    this.name = 'AssertionFailure'
  }
}

const state = {
  suite: '(none)',
  assertions: 0,
  tests: [],
  failures: [],
  warnings: [],
  toolCalls: new Map(),
}

/** Switch the current suite label (used in test ids). */
export function setSuite(name) {
  state.suite = name
}

/** Default per-test watchdog (a hung git call must not hang the whole suite). */
const TEST_TIMEOUT_MS = 120000

/** Run one test; failures are recorded, not rethrown. */
export async function test(name, fn) {
  const id = `${state.suite} › ${name}`
  const startedAt = Date.now()
  let timer
  try {
    await Promise.race([
      fn(),
      new Promise((_resolve, rejectFn) => {
        timer = setTimeout(() => rejectFn(new AssertionFailure(`test exceeded ${TEST_TIMEOUT_MS / 1000}s watchdog`)), TEST_TIMEOUT_MS)
        if (typeof timer.unref === 'function') timer.unref()
      }),
    ])
    clearTimeout(timer)
    state.tests.push({ suite: state.suite, name, ok: true, durationMs: Date.now() - startedAt })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const stack = error instanceof Error && typeof error.stack === 'string'
      ? error.stack.split('\n').slice(1, 4).map((line) => line.trim()).join(' | ')
      : ''
    state.tests.push({ suite: state.suite, name, ok: false, durationMs: Date.now() - startedAt, error: message, stack })
    state.failures.push({ id, message, stack })
  }
}

/**
 * Record a non-blocking finding: a deviation worth reporting that is not part of
 * the frozen contract's hard requirements (e.g. style or MCP-spec nicety).
 */
export function warning(message) {
  state.warnings.push({ suite: state.suite, message })
}

/** One assertion. Throws on failure so the enclosing test stops. */
export function check(condition, message) {
  state.assertions += 1
  if (condition !== true) throw new AssertionFailure(message)
}

/** Deep structural equality. */
export function equal(actual, expected, message) {
  state.assertions += 1
  const left = JSON.stringify(actual)
  const right = JSON.stringify(expected)
  if (left !== right) throw new AssertionFailure(`${message}\n    expected: ${right}\n    actual:   ${left}`)
}

/** Strict scalar equality with readable types. */
export function strictEqual(actual, expected, message) {
  state.assertions += 1
  if (actual !== expected) {
    throw new AssertionFailure(`${message}\n    expected: ${JSON.stringify(expected)} (${typeof expected})\n    actual:   ${JSON.stringify(actual)} (${typeof actual})`)
  }
}

/** `value` must match the regular expression. */
export function match(value, pattern, message) {
  state.assertions += 1
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new AssertionFailure(`${message}\n    pattern: ${pattern}\n    value:   ${typeof value === 'string' ? JSON.stringify(value.slice(0, 400)) : JSON.stringify(value)}`)
  }
}

/** `value` must NOT match the regular expression. */
export function notMatch(value, pattern, message) {
  state.assertions += 1
  if (typeof value === 'string' && pattern.test(value)) {
    throw new AssertionFailure(`${message}\n    pattern: ${pattern}\n    value:   ${JSON.stringify(value.slice(0, 400))}`)
  }
}

/** `haystack` must contain `needle`. */
export function contains(haystack, needle, message) {
  state.assertions += 1
  if (typeof haystack !== 'string' || !haystack.includes(needle)) {
    throw new AssertionFailure(`${message}\n    missing: ${JSON.stringify(needle)}\n    in:      ${JSON.stringify(typeof haystack === 'string' ? haystack.slice(0, 500) : haystack)}`)
  }
}

/** `haystack` must not contain `needle`. */
export function excludes(haystack, needle, message) {
  state.assertions += 1
  if (typeof haystack === 'string' && haystack.includes(needle)) {
    throw new AssertionFailure(`${message}\n    unexpected: ${JSON.stringify(needle)}`)
  }
}

/**
 * Call one plugin tool through the instrumented facade.
 * @param {string} name Tool name.
 * @param {object} args Tool arguments.
 * @returns {Promise<string>} Tool output.
 */
export async function callTool(name, args) {
  const tool = toolMap.get(name)
  if (tool === undefined) throw new AssertionFailure(`unknown tool requested by test: ${name}`)
  const stats = state.toolCalls.get(name) ?? { ok: 0, failed: 0, total: 0 }
  state.toolCalls.set(name, stats)
  stats.total += 1
  try {
    const value = await tool.execute(args)
    stats.ok += 1
    state.assertions += 1
    if (typeof value !== 'string' || value.trim() === '') {
      throw new AssertionFailure(`${name}: execute must return a non-empty string, got ${typeof value} ${JSON.stringify(value)?.slice(0, 120)}`)
    }
    return value
  } catch (error) {
    stats.failed += 1
    throw error
  }
}

/** Record a tool execution performed outside `callTool` (e.g. over MCP). */
export function recordToolCall(name, ok) {
  const stats = state.toolCalls.get(name) ?? { ok: 0, failed: 0, total: 0 }
  state.toolCalls.set(name, stats)
  stats.total += 1
  stats[ok === true ? 'ok' : 'failed'] += 1
}

/**
 * Execute `fn` and return either its value or the thrown error, without failing
 * the test.
 * @param {() => Promise<any>} fn Callback.
 * @returns {Promise<{ ok: boolean, value?: any, error?: Error }>} Outcome.
 */
export async function capture(fn) {
  try {
    return { ok: true, value: await fn() }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error : new Error(String(error)) }
  }
}

/**
 * Assert that `fn` rejects, optionally matching the error message, and return
 * the error so the caller can assert further facts about it.
 * @param {() => Promise<any>} fn Callback expected to throw.
 * @param {RegExp|undefined} pattern Message matcher.
 * @param {string} message Assertion description.
 * @returns {Promise<Error>} The thrown error.
 */
export async function rejects(fn, pattern, message) {
  const outcome = await capture(fn)
  state.assertions += 1
  if (outcome.ok === true) {
    throw new AssertionFailure(`${message}: expected the call to fail, but it succeeded with: ${JSON.stringify(String(outcome.value).slice(0, 300))}`)
  }
  if (pattern !== undefined) {
    match(outcome.error.message, pattern, `${message}: error message does not match`)
  }
  return outcome.error
}

/** Total concrete count of assertions executed so far. */
export function assertionCount() {
  return state.assertions
}

/** Structured run summary for the runner / report. */
export function summary() {
  const tests = state.tests
  return {
    assertions: state.assertions,
    tests: tests.length,
    failedTests: tests.filter((entry) => entry.ok !== true).length,
    suites: [...new Set(tests.map((entry) => entry.suite))].length,
    failures: state.failures,
    warnings: state.warnings,
    toolCalls: Object.fromEntries([...state.toolCalls.entries()].sort(([a], [b]) => a.localeCompare(b))),
    coveredTools: [...state.toolCalls.entries()].filter(([, stats]) => stats.total > 0).map(([name]) => name),
    testRecords: tests,
  }
}

/** Instrumented facade over the shipped tool definitions (read + write). */
const toolMap = new Map(
  [...createReadTools(), ...createWriteTools()].map((definition) => [definition.name, definition]),
)

/** Access to the raw (unwrapped) definitions, for definition audits. */
export const rawReadTools = createReadTools()
export const rawWriteTools = createWriteTools()
export const allDefinitions = [...rawReadTools, ...rawWriteTools]
export const toolByName = toolMap
