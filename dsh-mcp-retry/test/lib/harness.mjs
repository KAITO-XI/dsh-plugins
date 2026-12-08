/**
 * Minimal sequential test harness for the `@local/dsh-mcp-retry` suite.
 *
 * A failing assertion never aborts the remaining tests, but it always fails
 * the process exit code; every `check` counts as one assertion.
 *
 * @module test/lib/harness
 */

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
}

/** Switch the current suite label (used in report ids). */
export function setSuite(name) {
  state.suite = name
}

/** Run one test; failures are recorded, not rethrown. */
export async function test(name, fn) {
  const startedAt = Date.now()
  try {
    await fn()
    state.tests.push({ suite: state.suite, name, ok: true, durationMs: Date.now() - startedAt })
    process.stdout.write(`  ✓ ${name} (${Date.now() - startedAt}ms)\n`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    state.tests.push({ suite: state.suite, name, ok: false, durationMs: Date.now() - startedAt })
    state.failures.push({ id: `${state.suite} › ${name}`, message })
    process.stdout.write(`  ✗ ${name}\n      ${message.split('\n').join('\n      ')}\n`)
  }
}

/** One assertion. Throws on failure so the enclosing test stops. */
export function check(condition, message) {
  state.assertions += 1
  if (condition !== true) throw new AssertionFailure(message)
}

/** Strict scalar equality with readable types. */
export function strictEqual(actual, expected, message) {
  state.assertions += 1
  if (actual !== expected) {
    throw new AssertionFailure(`${message}\n    expected: ${JSON.stringify(expected)} (${typeof expected})\n    actual:   ${JSON.stringify(actual)} (${typeof actual})`)
  }
}

/** Deep structural equality. */
export function equal(actual, expected, message) {
  state.assertions += 1
  const left = JSON.stringify(actual)
  const right = JSON.stringify(expected)
  if (left !== right) throw new AssertionFailure(`${message}\n    expected: ${right}\n    actual:   ${left}`)
}

/** `value` must match the regular expression. */
export function match(value, pattern, message) {
  state.assertions += 1
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new AssertionFailure(`${message}\n    pattern: ${pattern}\n    value:   ${JSON.stringify(typeof value === 'string' ? value.slice(0, 400) : value)}`)
  }
}

/** `haystack` must contain `needle`. */
export function contains(haystack, needle, message) {
  state.assertions += 1
  if (typeof haystack !== 'string' || !haystack.includes(needle)) {
    throw new AssertionFailure(`${message}\n    missing: ${JSON.stringify(needle)}\n    in:      ${JSON.stringify(typeof haystack === 'string' ? haystack.slice(0, 500) : haystack)}`)
  }
}

/**
 * Assert that `fn` rejects, optionally matching the message, and return the error.
 * @param {() => Promise<any>} fn Callback expected to throw.
 * @param {RegExp|undefined} pattern Message matcher.
 * @param {string} message Assertion description.
 * @returns {Promise<Error>} The thrown error.
 */
export async function rejects(fn, pattern, message) {
  state.assertions += 1
  let error
  try {
    await fn()
  } catch (caught) {
    error = caught
  }
  if (error === undefined) throw new AssertionFailure(`${message}: expected the call to fail, but it succeeded`)
  if (pattern !== undefined) match(error instanceof Error ? error.message : String(error), pattern, `${message}: error message does not match`)
  return error
}

/**
 * Execute `fn` and return either its value or the thrown error, without failing the test.
 * @param {() => any} fn Callback.
 * @returns {Promise<{ok: boolean, value?: any, error?: any}>} Outcome.
 */
export async function capture(fn) {
  try {
    return { ok: true, value: await fn() }
  } catch (error) {
    return { ok: false, error }
  }
}

/** Structured run summary. */
export function summary() {
  return {
    assertions: state.assertions,
    tests: state.tests.length,
    failedTests: state.tests.filter((entry) => entry.ok !== true).length,
    failures: state.failures,
  }
}
