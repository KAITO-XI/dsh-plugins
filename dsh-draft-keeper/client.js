/**
 * Draft Keeper — keeps the unsent composer draft of a not-yet-started Session
 * per workspace, so switching to another Session or another workspace and
 * coming back never loses what was typed.
 *
 * The Harness already mirrors a draft per Session id while the Conversation
 * view is mounted. This bundle adds a second, workspace-scoped copy taken from
 * the live input state, and puts it back into the composer of a blank Session
 * whose draft arrives empty. Existing Sessions are never seeded: only a Session
 * that has not had its first turn can be filled.
 *
 * @module @local/dsh-draft-keeper/client
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-draft-keeper',
  factory(require) {
    const React = require('react')
    const { useEffect, useRef } = React

    /** Slot seat: inside the resident composer card, so it exists for hero and composer alike. */
    const SLOT = 'conversation.input.overlay'
    /** Own cell in that slot; renders nothing. */
    const ENTRY_ID = 'draft-keeper'
    /** Browser-owned stash: one record per workspace path. */
    const STORAGE_KEY = 'dsh.draft-keeper.v1'
    /** Stash lifetime; older records are dropped on the next write. */
    const RETENTION_MS = 3 * 24 * 60 * 60 * 1000
    /** Workspaces kept at most, newest first. */
    const MAX_WORKSPACES = 20
    /** Longer drafts are not mirrored; the quota is shared with the Harness' own draft records. */
    const MAX_TEXT_LENGTH = 20_000
    /** Quiet period before a keystroke reaches storage. */
    const SAVE_DELAY_MS = 250
    /** Quiet period before a deliberately emptied draft drops its stash. */
    const FORGET_DELAY_MS = 1200
    /** Restore attempts; a cold page may not have an editable composer yet. */
    const RESTORE_DELAYS_MS = [40, 200, 600, 1500]

    /** @param record - one stored value. @returns whether it still has a usable shape. */
    function isUsable(record) {
      return record !== null && typeof record === 'object'
        && typeof record.text === 'string'
        && record.text !== ''
        && typeof record.at === 'number'
    }

    /** @returns the persisted workspace records, or an empty map. */
    function readEntries() {
      try {
        const raw = window.localStorage.getItem(STORAGE_KEY)
        if (raw === null) return {}
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return {}
        const entries = parsed.entries
        if (entries === null || typeof entries !== 'object') return {}
        // Unreadable records must never surface later as a restore-time throw.
        const usable = {}
        for (const key of Object.keys(entries)) {
          if (isUsable(entries[key])) usable[key] = entries[key]
        }
        return usable
      } catch (error) {
        return {}
      }
    }

    /** @param entries - the complete workspace map. */
    function writeEntries(entries) {
      const now = Date.now()
      const ordered = Object.keys(entries)
        .map(key => [key, entries[key]])
        .filter(([, record]) => isUsable(record) && now - record.at <= RETENTION_MS)
        .sort((left, right) => right[1].at - left[1].at)
      const fit = count => {
        const next = {}
        for (const [key, record] of ordered.slice(0, count)) next[key] = record
        return next
      }
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, entries: fit(MAX_WORKSPACES) }))
      } catch (error) {
        // Quota is shared with the Harness' own draft records: make room rather
        // than leaving a stale record behind, and give up quietly if it stays full.
        try {
          window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, entries: fit(1) }))
        } catch (retryError) {
          // Storage unavailable: this draft simply keeps no second copy.
        }
      }
    }

    /**
     * Normalize one workspace path into a stable stash key.
     * @param cwd - the Session working directory that identifies its workspace.
     * @returns the key, or undefined for an unusable path.
     */
    function workspaceKey(cwd) {
      if (typeof cwd !== 'string') return undefined
      let key = cwd.trim().replace(/\\/gu, '/')
      while (key.length > 1 && key.endsWith('/')) key = key.slice(0, -1)
      return key === '' ? undefined : key
    }

    /**
     * Mirror one draft under its workspace.
     * @param cwd - Session working directory.
     * @param text - unsent composer text.
     * @param sessionId - owner of this copy.
     */
    function remember(cwd, text, sessionId) {
      const key = workspaceKey(cwd)
      if (key === undefined) return
      if (typeof text !== 'string' || text.trim() === '' || text.length > MAX_TEXT_LENGTH) return
      try {
        const entries = readEntries()
        const previous = entries[key]
        if (previous !== undefined && previous.text === text && previous.owner === sessionId) return
        entries[key] = { text, owner: sessionId, cwd: key, at: Date.now() }
        writeEntries(entries)
      } catch (error) {
        // A malformed record must never break the composer.
      }
    }

    /**
     * Drop the workspace's stash when it still holds exactly `text`.
     * @param cwd - Session working directory.
     * @param text - the text this view saw and no longer holds.
     */
    function forgetMatching(cwd, text) {
      const key = workspaceKey(cwd)
      if (key === undefined || typeof text !== 'string' || text === '') return
      try {
        const entries = readEntries()
        const record = entries[key]
        if (record === undefined || record.text !== text) return
        delete entries[key]
        writeEntries(entries)
      } catch (error) {
        // Nothing to release when the record already disappeared.
      }
    }

    /**
     * Read one workspace's stash, discarding an expired record.
     * @param cwd - Session working directory.
     * @returns the record, when it still holds text.
     */
    function recall(cwd) {
      const key = workspaceKey(cwd)
      if (key === undefined) return undefined
      const record = readEntries()[key]
      if (record === undefined) return undefined
      if (Date.now() - record.at > RETENTION_MS) {
        try {
          const entries = readEntries()
          delete entries[key]
          writeEntries(entries)
        } catch (error) {
          // Expiry housekeeping is best effort.
        }
        return undefined
      }
      return record
    }

    /**
     * Keeps a blank Session's unsent draft in the workspace stash and seeds it
     * back into an empty composer. Renders nothing.
     * @param props - standard Session-scope slot props.
     * @returns null.
     */
    function DraftKeeper({ sessionId, useInput, useSession, useSessions, inputActions }) {
      const draft = useInput(state => state.draft)
      const phase = useInput(state => state.phase)
      const attachmentCount = useInput(state => state.attachmentIds.length)
      const blank = useSession(session => session.blank === true)
      // A removed or subagent Session has no ordinary composer to seed.
      const seedable = useSession(session => session.blank === true
        && session.removed !== true
        && (session.subagent === null || session.subagent === undefined))
      const cwd = useSessions(state => state.byId[sessionId]?.cwd)

      /** Latest committed values, for timers and the unmount flush. */
      const latest = useRef({ sessionId, cwd, blank, draft, phase, attachmentCount })
      /** The last non-empty draft this view held: what an emptied composer released. */
      const lastText = useRef('')
      /** Whether this view ever held text, so an empty draft is a deliberate edit. */
      const sawText = useRef(false)
      const mountedSession = useRef(sessionId)
      const previousBlank = useRef(blank)

      // Committed values only, so a discarded concurrent render cannot leak in.
      useEffect(() => {
        latest.current = { sessionId, cwd, blank, draft, phase, attachmentCount }
      }, [sessionId, cwd, blank, draft, phase, attachmentCount])

      // A different Session under the same mount starts over.
      useEffect(() => {
        if (mountedSession.current === sessionId) return
        mountedSession.current = sessionId
        sawText.current = false
        lastText.current = ''
      }, [sessionId])

      // Track whether this view ever held text: an emptied draft after that is
      // the user's own edit (or a send), never something to put back.
      useEffect(() => {
        if (draft === '') return
        sawText.current = true
        lastText.current = draft
      }, [draft])

      // Mirror every settled keystroke of a not-yet-started Session.
      useEffect(() => {
        if (blank !== true || draft === '') return undefined
        const timer = setTimeout(() => {
          const now = latest.current
          if (now.blank === true && now.draft !== '') remember(now.cwd, now.draft, now.sessionId)
        }, SAVE_DELAY_MS)
        return () => { clearTimeout(timer) }
      }, [draft, blank, cwd])

      // Leaving the view settles both cases the quiet periods would still be
      // waiting for: flush the newest text, or release a draft just emptied.
      useEffect(() => () => {
        const now = latest.current
        if (now.blank !== true) return
        if (now.draft !== '') {
          remember(now.cwd, now.draft, now.sessionId)
          return
        }
        if (sawText.current === true && lastText.current !== '') {
          forgetMatching(now.cwd, lastText.current)
        }
      }, [])

      // The first turn started: the draft was sent, so the stash is spent.
      useEffect(() => {
        const was = previousBlank.current
        previousBlank.current = blank
        if (was === true && blank === false && lastText.current !== '') {
          forgetMatching(cwd, lastText.current)
        }
      }, [blank, cwd])

      // Text the user removed on purpose must not come back later.
      useEffect(() => {
        if (blank !== true || draft !== '' || sawText.current !== true) return undefined
        const timer = setTimeout(() => {
          const now = latest.current
          if (now.blank !== true || now.draft !== '' || now.cwd !== cwd) return
          forgetMatching(cwd, lastText.current)
        }, FORGET_DELAY_MS)
        return () => { clearTimeout(timer) }
      }, [draft, blank, cwd])

      // Seed an empty composer of a not-yet-started Session from its workspace.
      // Only a view that never held text qualifies: once text was there, an
      // empty draft is the user's own edit and the Harness' own restore wins.
      useEffect(() => {
        if (seedable !== true || cwd === undefined) return undefined
        if (draft !== '' || attachmentCount > 0 || phase !== 'plain') return undefined
        if (sawText.current === true) return undefined
        if (inputActions === undefined || typeof inputActions.setDraft !== 'function') return undefined
        const record = recall(cwd)
        if (record === undefined) return undefined
        const text = record.text
        let cancelled = false
        let attempt = 0
        let timer
        const schedule = (delay) => {
          timer = setTimeout(() => {
            if (cancelled) return
            const now = latest.current
            if (now.cwd !== cwd || now.blank !== true) return
            // Anything typed meanwhile, or a busy composer, outranks the stash.
            if (now.draft !== '' || now.attachmentCount > 0 || now.phase !== 'plain') return
            if (sawText.current === true) return
            try {
              inputActions.setDraft(text)
            } catch (error) {
              // The editor is not ready: retry on the next delay.
              attempt += 1
              if (attempt < RESTORE_DELAYS_MS.length) schedule(RESTORE_DELAYS_MS[attempt])
              return
            }
            // Ownership follows the Session that now shows the text, so the
            // next blank Session of this workspace adopts it instead of
            // resurrecting a spent copy.
            remember(cwd, text, sessionId)
          }, delay)
        }
        schedule(RESTORE_DELAYS_MS[0])
        return () => {
          cancelled = true
          clearTimeout(timer)
        }
      }, [sessionId, seedable, cwd, blank, draft, phase, attachmentCount, inputActions])

      return null
    }

    /** Keeps one failing contributor from blanking the composer overlay seat. */
    class Boundary extends React.Component {
      /** @param props - the guarded child. */
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }

      /** @returns the state that hides the subtree after a render failure. */
      static getDerivedStateFromError() {
        return { failed: true }
      }

      /** @param error - the caught render failure; reported once to the console. */
      componentDidCatch(error) {
        console.warn('[draft-keeper] disabled after a render failure:', error)
      }

      /** @returns either the child or nothing. */
      render() {
        return this.state.failed === true ? null : this.props.children
      }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject(SLOT, () => ctx.slots.register({
          name: SLOT,
          id: ENTRY_ID,
          order: 900,
        }, props => React.createElement(Boundary, null, React.createElement(DraftKeeper, props))))
      },
    }
  },
})
