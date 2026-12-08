// Behaviour check for the shipped client.js, driven through a minimal
// hook/effect harness with a fake localStorage and a fake host that echoes
// `setDraft` back into the input state the way the real composer does.
//
//   node test/run-all.mjs
//
// Logic only: this is not browser or UI verification.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const CLIENT_PATH = fileURLToPath(new URL('../client.js', import.meta.url))
const STORAGE_KEY = 'dsh.draft-keeper.v1'
const DAY = 24 * 60 * 60 * 1000

// ---- fake browser ---------------------------------------------------------

const storage = new Map()
/** @type {((key: string, value: string) => void) | undefined} */
let failWrites = undefined

globalThis.window = {
  localStorage: {
    getItem: key => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => {
      if (failWrites !== undefined) {
        const before = failWrites
        failWrites = undefined
        before(key, value)
        return
      }
      storage.set(key, String(value))
    },
    removeItem: key => { storage.delete(key) },
  },
  __ModuleLoader__: {
    load(definition) { globalThis.__loaded = definition },
  },
}
const warn = []
globalThis.console.warn = (...args) => { warn.push(args.join(' ')) }

// ---- fake React -----------------------------------------------------------

const hookSlots = []
let cursor = 0

function sameDeps(a, b) {
  if (a === undefined || b === undefined) return false
  if (a.length !== b.length) return false
  return a.every((value, index) => Object.is(value, b[index]))
}

const React = {
  createElement(type, ownerProps, ...children) {
    const props = { ...(ownerProps ?? {}) }
    if (children.length === 1) props.children = children[0]
    else if (children.length > 1) props.children = children
    return { __element: true, type, props }
  },
  Component: class {
    constructor(props) { this.props = props; this.state = {} }
    setState(next) { this.state = { ...this.state, ...next } }
  },
  useRef(initial) {
    const index = cursor
    cursor += 1
    if (hookSlots[index] === undefined) hookSlots[index] = { kind: 'ref', value: { current: initial } }
    return hookSlots[index].value
  },
  useEffect(effect, deps) {
    const index = cursor
    cursor += 1
    const slot = hookSlots[index]
    if (slot === undefined) {
      hookSlots[index] = { kind: 'effect', deps: undefined, cleanup: undefined, mounted: false, next: { deps, effect } }
      return
    }
    slot.next = { deps, effect }
  },
}

const plugin = globalThis.__loaded ?? undefined
new Function('window', readFileSync(CLIENT_PATH, 'utf8'))(globalThis.window)
const factory = globalThis.__loaded.factory(name => {
  if (name === 'react') return React
  throw new Error('unexpected require: ' + name)
})

let registered
factory.apply({
  slots: {
    inject(key, installer) { installer() },
    register(options, component) { registered = { options, component } },
  },
})
const Component = registered.component

// ---- fake host session ----------------------------------------------------

const host = {
  sessionId: 'sess-new',
  cwd: 'C:/proj',
  blank: true,
  removed: false,
  subagent: null,
  draft: '',
  phase: 'plain',
}

function props() {
  return {
    sessionId: host.sessionId,
    inputActions: {
      setDraft(text) {
        host.draft = text
        render()
      },
      persistDraft() {},
    },
    useInput: selector => selector({
      draft: host.draft, phase: host.phase, attachmentIds: [],
    }),
    useSession: selector => selector({
      blank: host.blank, removed: host.removed, subagent: host.subagent,
    }),
    useSessions: selector => selector({ byId: { [host.sessionId]: { cwd: host.cwd } } }),
  }
}

/** Render the tree, then settle effects in declaration order. */
function render() {
  cursor = 0
  for (const slot of hookSlots) if (slot?.kind === 'effect') slot.next = undefined
  let node = Component(props())
  while (node !== null && typeof node === 'object' && node.__element === true) {
    const { type, props: elementProps } = node
    if (typeof type !== 'function') { node = null; break }
    if (type.prototype !== undefined && typeof type.prototype.render === 'function') {
      node = new type(elementProps).render()
      continue
    }
    node = type(elementProps)
  }
  for (const slot of hookSlots) {
    if (slot?.kind !== 'effect' || slot.next === undefined) continue
    const { deps, effect } = slot.next
    slot.next = undefined
    if (slot.mounted === true && sameDeps(slot.deps, deps)) continue
    if (slot.cleanup !== undefined) slot.cleanup()
    slot.deps = deps
    slot.cleanup = effect()
    slot.mounted = true
  }
}

function unmount() {
  for (const slot of hookSlots) {
    if (slot?.kind === 'effect' && slot.cleanup !== undefined) {
      slot.cleanup()
      slot.cleanup = undefined
    }
  }
  hookSlots.length = 0
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

// ---- storage helpers ------------------------------------------------------

function stash() {
  const raw = storage.get(STORAGE_KEY)
  return raw === undefined ? undefined : JSON.parse(raw).entries
}

function seed(text, { owner = 'sess-old', cwd = host.cwd, at = Date.now() } = {}) {
  storage.set(STORAGE_KEY, JSON.stringify({
    version: 1, entries: { [cwd]: { text, owner, cwd, at } },
  }))
}

function reset({ sessionId = 'sess-new', cwd = 'C:/proj', blank = true } = {}) {
  unmount()
  storage.clear()
  host.sessionId = sessionId
  host.cwd = cwd
  host.blank = blank
  host.removed = false
  host.subagent = null
  host.draft = ''
  host.phase = 'plain'
}

// ---- checks ---------------------------------------------------------------

const results = []
function check(name, condition, detail) {
  results.push((condition ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : ' — ' + detail))
}

// 1. Restore into an empty blank session, then hand ownership to it.
reset()
seed('hello world')
render()
await wait(300)
check('restores a workspace draft into an empty blank session', host.draft === 'hello world', JSON.stringify(host.draft))
check('adopts ownership after restoring', stash()?.['C:/proj']?.owner === 'sess-new', JSON.stringify(stash()?.['C:/proj']))

// 2. Mirror settled keystrokes.
host.draft = 'hello world, more'
render()
await wait(320)
check('mirrors settled keystrokes', stash()['C:/proj']?.text === 'hello world, more', JSON.stringify(stash()['C:/proj']))

// 3. Leaving flushes inside the quiet period.
host.draft = 'flushed on leave'
render()
unmount()
check('flushes on unmount', stash()['C:/proj']?.text === 'flushed on leave', JSON.stringify(stash()['C:/proj']))

// 4. A session that sent its first message drops the stash.
reset()
seed('sent away', { owner: 'sess-new' })
render()
await wait(300)
host.draft = ''
host.blank = false
render()
check('clears the stash once the first message is sent', stash()['C:/proj'] === undefined, JSON.stringify(stash()))

// 5. Deleting a restored draft must stick: nothing may bounce back.
reset()
seed('delete me')
render()
await wait(300)
check('restored text is in the composer before the delete', host.draft === 'delete me', JSON.stringify(host.draft))
host.draft = ''
render()
await wait(200)
check('a deleted draft stays deleted', host.draft === '', JSON.stringify(host.draft))
await wait(1200)
check('a deleted draft drops its stash', stash()['C:/proj'] === undefined, JSON.stringify(stash()))

// 6. Same, without a restore: type, delete, and wait.
reset()
for (const text of ['h', 'he', 'hello']) {
  host.draft = text
  render()
}
await wait(320)
check('typed text reached the stash', stash()['C:/proj']?.text === 'hello', JSON.stringify(stash()))
host.draft = ''
render()
await wait(200)
check('typing then deleting still leaves an empty draft', host.draft === '', JSON.stringify(host.draft))
await wait(1300)
check('typing then deleting drops its stash', stash()['C:/proj'] === undefined, JSON.stringify(stash()))

// 7. Deleting and leaving at once also releases the stash.
reset()
seed('gone at once')
render()
await wait(300)
host.draft = ''
render()
unmount()
check('cleared draft is dropped when the user leaves at once', stash()['C:/proj'] === undefined, JSON.stringify(stash()))

// 8. A session that already has messages is never seeded.
reset()
seed('from a live conversation')
host.blank = false
render()
await wait(300)
check('never seeds a session that already has messages', host.draft === '', JSON.stringify(host.draft))

// 9. Expired records are ignored.
reset()
seed('stale', { at: Date.now() - 4 * DAY })
render()
await wait(300)
check('ignores an expired stash', host.draft === '', JSON.stringify(host.draft))

// 10. Two workspaces keep their own drafts.
reset({ sessionId: 'sess-a', cwd: 'C:/one' })
host.draft = 'draft of one'
render()
await wait(320)
host.sessionId = 'sess-b'
host.cwd = 'C:/two'
host.draft = 'draft of two'
render()
await wait(320)
const both = stash()
check('keeps one draft per workspace',
  both['C:/one']?.text === 'draft of one' && both['C:/two']?.text === 'draft of two',
  JSON.stringify(both))

// 11. A malformed record neither throws nor restores.
reset()
storage.set(STORAGE_KEY, JSON.stringify({ version: 1, entries: { 'C:/proj': { text: 42, at: 'x' } } }))
render()
await wait(300)
check('ignores a malformed record', host.draft === '' && warn.length === 0, JSON.stringify({ draft: host.draft, warn }))

// 12. A full quota falls back to the newest record instead of failing.
reset()
seed('older')
await wait(10)
host.draft = 'newest'
render()
await wait(320)
check('mirrors a keystroke before the quota squeeze', stash()['C:/proj']?.text === 'newest', JSON.stringify(stash()))
failWrites = () => { throw new Error('QuotaExceededError') }
host.draft = 'newest and longer'
render()
await wait(320)
check('survives a quota failure', stash()['C:/proj']?.text === 'newest and longer', JSON.stringify(stash()))

// 13. No render failure along the way.
check('no render failure was reported', warn.length === 0, JSON.stringify(warn))
unmount()

for (const line of results) console.log(line)
const failed = results.filter(line => line.startsWith('FAIL')).length
console.log(failed === 0 ? 'ALL CHECKS PASSED (' + results.length + ')' : failed + ' CHECK(S) FAILED')
process.exit(failed === 0 ? 0 : 1)
