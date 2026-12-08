/**
 * Plugin config: defaults, types, and unknown fields.
 *
 * @module test/suites/02-config
 */
import { apply, DEFAULT_CONFIG, resolveConfig } from '../../index.js'
import { check, equal, match, rejects, strictEqual, test } from '../lib/harness.mjs'
import { createFakeHost, sleep } from '../lib/fake-host.mjs'

/** Run the suite. */
export async function run() {
  await test('defaults are returned for an absent or empty config', () => {
    strictEqual(resolveConfig(undefined), DEFAULT_CONFIG, 'undefined')
    equal(resolveConfig({}), DEFAULT_CONFIG, 'empty object')
    check(Object.isFrozen(resolveConfig({ cooldownMs: 5 })), 'the resolved config is frozen')
  })

  await test('a value overrides its default and the rest stay', () => {
    const config = resolveConfig({ cooldownMs: 5, patterns: ['x'] })
    strictEqual(config.cooldownMs, 5, 'override')
    strictEqual(config.reconnectTimeoutMs, DEFAULT_CONFIG.reconnectTimeoutMs, 'untouched default')
    equal(config.patterns, ['x'], 'pattern override')
  })

  await test('wrong types, negatives and unknown fields are refused by name', async () => {
    await rejects(() => resolveConfig([]), /config must be an object/, 'array')
    await rejects(() => resolveConfig({ reconnectTimeoutMs: '30000' }), /config\.reconnectTimeoutMs must be a non-negative number/, 'string duration')
    await rejects(() => resolveConfig({ cooldownMs: -1 }), /config\.cooldownMs must be a non-negative number/, 'negative')
    await rejects(() => resolveConfig({ enabled: 'yes' }), /config\.enabled must be a boolean/, 'string switch')
    await rejects(() => resolveConfig({ patterns: '^x$' }), /config\.patterns must be an array/, 'string patterns')
    await rejects(() => resolveConfig({ patterns: [1] }), /config\.patterns must be an array/, 'non-string pattern')
    await rejects(() => resolveConfig({ nativGraceMs: 1 }), /config\.nativGraceMs is not a mcp-retry option/, 'typo in a field name')
  })

  await test('apply registers one prepended wrapper and nothing else when the native path is off', async () => {
    const host = createFakeHost()
    const registrations = []
    const effects = []
    const ctx = {
      ...host.ctx,
      on(event, listener, options) {
        registrations.push({ event, listener, options })
        return () => {}
      },
      effect(execute) {
        effects.push(execute)
        return () => {}
      },
    }
    apply(ctx, { nativeReconnect: false })
    strictEqual(registrations.length, 1, 'one listener')
    strictEqual(registrations[0].event, 'tools/execute', 'on tools/execute')
    check(registrations[0].options?.prepend === true, 'registered in front of the other wrappers')
    strictEqual(effects.length, 0, 'no transport-patch effect')
    match(host.log.lines.at(-1)[1], /native reconnect is off/, 'the mode is logged')
  })

  await test('apply with enabled false registers nothing', () => {
    const host = createFakeHost()
    let count = 0
    apply({ ...host.ctx, on() { count += 1 } }, { enabled: false })
    strictEqual(count, 0, 'no listener')
  })

  await test('apply reports an unusable SDK and keeps the restart fallback', async () => {
    const host = createFakeHost()
    const ctx = {
      ...host.ctx,
      on() { return () => {} },
      effect(execute) {
        execute()
        return () => {}
      },
      get() { return undefined },
    }
    // Outside DSH nothing routes the SDK specifier to the installation, so the import fails.
    apply(ctx, {})
    for (let i = 0; i < 50 && !host.log.lines.some(([, message]) => message.includes('native reconnect is unavailable')); i += 1) await sleep(10)
    check(host.log.lines.some(([, message]) => /native reconnect is unavailable \(cannot import/.test(message)), 'the reason is logged')
  })

  await test('invalid config fails activation loudly', async () => {
    await rejects(() => apply(createFakeHost().ctx, { reconnectTimeoutMs: -5 }), /config\.reconnectTimeoutMs/, 'activation throws')
  })
}
