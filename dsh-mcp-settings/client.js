/**
 * Browser half of the MCP Settings bundle: the Settings → MCP 服务器 page.
 *
 * The page reads and writes the eight managed `@deepseek-ai/dsh-mcp-client`
 * slots through the Host route `/mcp-settings`. It never edits profile files
 * itself: the Host persists through `configEditor` and `pluginManager`.
 *
 * @module @local/dsh-mcp-settings/client
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-mcp-settings',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useState } = React

    /** Locale namespace owned by this bundle. */
    const NS = 'mcpSettings'
    /** Browser route served by the Host half. */
    const ROUTE = 'mcp-settings'
    /** Browser route served by the Host half for the session-permission switch. */
    const PERMISSION_ROUTE = 'session-permissions'
    /** `@deepseek-ai/dsh-mcp-client` server-name contract. */
    const SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/

    const zh = {
      nav: 'MCP 服务器',
      title: 'MCP 服务器',
      intro: '连接外部 Model Context Protocol 服务器。连接成功后，它的工具会以 mcp__<服务器名>__<工具名> 的形式提供给模型；本页会把配置写入当前 profile 的 cordis.patch.yml，并立即重载对应服务器。',
      add: '添加服务器',
      addTitle: '添加 MCP 服务器',
      editTitle: '编辑 MCP 服务器',
      slotLabel: '槽位 {slot}',
      edit: '编辑',
      enable: '启用',
      disable: '停用',
      remove: '删除',
      confirmRemove: '确认删除',
      cancel: '取消',
      save: '保存',
      saving: '保存中…',
      loading: '正在读取 MCP 配置…',
      empty: '还没有配置 MCP 服务器。',
      freeSlots: '还剩 {n} 个空槽位，共 {total} 个。',
      noFree: '所有槽位都已使用；请先删除一个服务器。',
      saved: '已保存并重载 MCP 服务器。',
      removed: '已删除并停用该槽位。',
      disabled: '已停用',
      failed: '启动失败',
      tools: '{n} 个工具',
      noTools: '已启用，未发现工具',
      test: '测试连接',
      testing: '测试中…',
      testOk: '连接成功，发现 {n} 个工具',
      testOkNoTools: '连接成功，服务器未提供工具',
      testFailed: '连接失败：{message}',
      testTimeout: '连接超时',
      stdio: '本地命令 (stdio)',
      http: '远程服务 (Streamable HTTP)',
      fieldServerName: '服务器名称',
      fieldServerNameHint: '作为工具名前缀，只能包含字母、数字、下划线、连字符，最长 32 个字符。',
      fieldTransport: '传输方式',
      fieldCommand: '命令',
      fieldCommandHint: '本地可执行文件，例如 npx、uvx、node、python。',
      fieldArgs: '参数（每行一个）',
      fieldCwd: '工作目录（可选）',
      fieldEnv: '环境变量（每行 KEY=VALUE）',
      fieldUrl: '服务地址',
      fieldUrlHint: '例如 https://example.com/mcp。',
      fieldHeaders: '请求头（每行 KEY=VALUE）',
      fieldTimeout: '调用超时（毫秒，可选）',
      errorServerName: '服务器名称格式不正确。',
      errorCommand: '请填写命令。',
      errorUrl: '请填写以 http:// 或 https:// 开头的地址。',
      errorTimeout: '超时必须是正数。',
      errorLoad: '读取 MCP 配置失败：{message}',
      errorSave: '保存失败：{message}',
      errorAction: '操作失败：{message}',
      permNav: '会话权限',
      permTitle: '会话权限',
      permIntro: '一键设置新会话的默认权限预设，并可选择同时应用到当前运行中的全部会话。已关闭的会话在重新打开时保留各自记录的权限。',
      permDefaultLabel: '权限预设',
      permCurrentDefault: '当前默认：{preset}',
      permApplyLive: '同时应用到当前运行中的会话（{n} 个）',
      permApply: '应用',
      permApplying: '应用中…',
      permArmed: '确认开启完全权限',
      permWarningTitle: '警告：完全权限',
      permWarning: '完全权限（danger-full-access）会关闭沙箱与全部确认提示：敏感操作、文件修改、外部命令都将直接执行，包括工作区之外的文件。仅在信任后续所有任务时使用。',
      permStoredNote: '另有 {n} 个已关闭会话，重新打开时保留各自原权限，可在会话内单独切换。',
      permApplied: '新会话默认预设已设为 {preset}；已切换 {n} 个运行中会话。',
      permAppliedNoLive: '新会话默认预设已设为 {preset}。',
      permError: '读取权限状态失败：{message}',
      permErrorApply: '应用失败：{message}',
    }

    const en = {
      nav: 'MCP servers',
      title: 'MCP servers',
      intro: 'Connect external Model Context Protocol servers. Once connected, each server exposes its tools as mcp__<serverName>__<toolName>. This page writes the configuration into the active profile’s cordis.patch.yml and reloads that server immediately.',
      add: 'Add server',
      addTitle: 'Add MCP server',
      editTitle: 'Edit MCP server',
      slotLabel: 'Slot {slot}',
      edit: 'Edit',
      enable: 'Enable',
      disable: 'Disable',
      remove: 'Remove',
      confirmRemove: 'Confirm remove',
      cancel: 'Cancel',
      save: 'Save',
      saving: 'Saving…',
      loading: 'Reading MCP configuration…',
      empty: 'No MCP servers are configured yet.',
      freeSlots: '{n} of {total} slots are free.',
      noFree: 'All slots are in use; remove one first.',
      saved: 'MCP server saved and reloaded.',
      removed: 'Slot removed and disabled.',
      disabled: 'Disabled',
      failed: 'Failed to start',
      tools: '{n} tools',
      noTools: 'Enabled, no tools discovered',
      test: 'Test connection',
      testing: 'Testing…',
      testOk: 'Connected; {n} tool(s) discovered',
      testOkNoTools: 'Connected; the server exposes no tools',
      testFailed: 'Connection failed: {message}',
      testTimeout: 'Connection timed out',
      stdio: 'Local command (stdio)',
      http: 'Remote service (Streamable HTTP)',
      fieldServerName: 'Server name',
      fieldServerNameHint: 'Used as the tool-name namespace: letters, digits, underscore and hyphen, up to 32 characters.',
      fieldTransport: 'Transport',
      fieldCommand: 'Command',
      fieldCommandHint: 'Local executable, for example npx, uvx, node or python.',
      fieldArgs: 'Arguments (one per line)',
      fieldCwd: 'Working directory (optional)',
      fieldEnv: 'Environment (one KEY=VALUE per line)',
      fieldUrl: 'Server URL',
      fieldUrlHint: 'For example https://example.com/mcp.',
      fieldHeaders: 'Headers (one KEY=VALUE per line)',
      fieldTimeout: 'Call timeout (ms, optional)',
      errorServerName: 'The server name is not valid.',
      errorCommand: 'Enter a command.',
      errorUrl: 'Enter a URL starting with http:// or https://.',
      errorTimeout: 'The timeout must be a positive number.',
      errorLoad: 'Could not read MCP configuration: {message}',
      errorSave: 'Could not save: {message}',
      errorAction: 'Action failed: {message}',
      permNav: 'Session permissions',
      permTitle: 'Session permissions',
      permIntro: 'Set the default permission preset for future sessions in one switch, optionally applying it to every live session at the same time. Closed sessions keep their recorded permission when reopened.',
      permDefaultLabel: 'Permission preset',
      permCurrentDefault: 'Current default: {preset}',
      permApplyLive: 'Also apply to currently live sessions ({n})',
      permApply: 'Apply',
      permApplying: 'Applying…',
      permArmed: 'Confirm full access',
      permWarningTitle: 'Warning: full access',
      permWarning: 'Full access (danger-full-access) disables the sandbox and every approval prompt: sensitive operations, file changes, and external commands run directly, including files outside the workspace. Only use it when you trust every task that follows.',
      permStoredNote: '{n} closed sessions keep their own permission when reopened; switch them individually inside each session.',
      permApplied: 'Default preset for new sessions is now {preset}; switched {n} live session(s).',
      permAppliedNoLive: 'Default preset for new sessions is now {preset}.',
      permError: 'Could not read permission state: {message}',
      permErrorApply: 'Could not apply: {message}',
    }

    const CSS = `
.mcp-section{box-sizing:border-box;max-width:720px;display:flex;flex-direction:column;gap:12px;color:var(--dsw-alias-label-primary)}
.mcp-title{margin:0;font-size:18px;font-weight:600}
.mcp-intro{margin:0;font-size:13px;line-height:1.55;color:var(--dsw-alias-label-tertiary)}
.mcp-error{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);white-space:pre-wrap}
.mcp-ok{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-business-primary)}
.mcp-toolbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.mcp-free{font-size:12px;color:var(--dsw-alias-label-tertiary)}
.mcp-list{display:flex;flex-direction:column;gap:10px}
.mcp-card{display:flex;flex-direction:column;gap:8px;padding:14px 16px;border:.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-settings-card-fill)}
.mcp-cardHead{display:flex;align-items:center;justify-content:space-between;gap:12px}
.mcp-cardTitle{display:flex;align-items:baseline;gap:8px;min-width:0}
.mcp-name{font-size:14px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mcp-slot{font-size:11px;color:var(--dsw-alias-label-tertiary);flex:none}
.mcp-state{flex:none;font-size:11px;line-height:16px;padding:2px 8px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l3);color:var(--dsw-alias-label-secondary)}
.mcp-state[data-tone=ok]{color:var(--dsw-alias-state-business-primary);border-color:currentColor}
.mcp-state[data-tone=error]{color:var(--dsw-alias-state-error-primary);border-color:currentColor}
.mcp-state[data-tone=warn]{color:var(--dsw-alias-label-secondary)}
.mcp-state[data-tone=idle]{color:var(--dsw-alias-label-tertiary)}
.mcp-meta{margin:0;font-family:ui-monospace,SFMono-Regular,Consolas,'Liberation Mono',monospace;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);word-break:break-all}
.mcp-test{margin:0;font-size:11px;line-height:16px;white-space:pre-wrap;word-break:break-word}
.mcp-test[data-tone=ok]{color:var(--dsw-alias-state-business-primary)}
.mcp-test[data-tone=error]{color:var(--dsw-alias-state-error-primary)}
.mcp-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.mcp-btn{box-sizing:border-box;height:30px;padding:0 12px;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap}
.mcp-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.mcp-btn:disabled{opacity:.4;cursor:default}
.mcp-btn.mcp-primary{border-color:transparent;background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}
.mcp-btn.mcp-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}
.mcp-btn.mcp-danger{color:var(--dsw-alias-state-error-primary)}
.mcp-form{display:flex;flex-direction:column;gap:10px;padding:16px;border:.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-settings-card-fill)}
.mcp-formHead{display:flex;align-items:baseline;justify-content:space-between;gap:10px}
.mcp-formTitle{margin:0;font-size:14px;font-weight:600}
.mcp-field{display:flex;flex-direction:column;gap:5px}
.mcp-label{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary)}
.mcp-hint{margin:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.mcp-input{box-sizing:border-box;width:100%;min-height:32px;padding:6px 10px;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;outline:none}
.mcp-input::placeholder{color:var(--dsw-alias-label-caption)}
.mcp-input:focus{border-color:var(--dsw-alias-state-business-primary)}
.mcp-seg{box-sizing:border-box;display:flex;gap:4px;width:100%;padding:3px;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md)}
.mcp-segItem{flex:1 1 0;min-width:0;height:26px;padding:0 8px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mcp-segItem:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.mcp-segItem[data-active]{background:var(--dsw-alias-interactive-bg-active);color:var(--dsw-alias-label-primary);font-weight:600}
.mcp-segItem:disabled{opacity:.4;cursor:default}
.mcp-mono{font-family:ui-monospace,SFMono-Regular,Consolas,'Liberation Mono',monospace;font-size:12px}
textarea.mcp-input{min-height:64px;resize:vertical;line-height:18px}
.mcp-formActions{display:flex;align-items:center;gap:8px;justify-content:flex-end}
.mcp-empty{padding:18px;border:.5px dashed var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-xl);color:var(--dsw-alias-label-tertiary);font-size:13px;text-align:center}
.mcp-row{display:flex;gap:10px;flex-wrap:wrap}
.mcp-row>.mcp-field{flex:1 1 220px}
.mcp-permList{display:flex;flex-direction:column;gap:8px}
.mcp-permItem{display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);cursor:pointer}
.mcp-permItem:hover{background:var(--dsw-alias-interactive-bg-hover)}
.mcp-permItem[data-active]{border-color:var(--dsw-alias-state-business-primary)}
.mcp-permItem input{flex:none;margin-top:2px;accent-color:var(--dsw-alias-state-business-primary)}
.mcp-permText{display:flex;flex-direction:column;gap:2px;min-width:0}
.mcp-permName{font-size:13px;font-weight:600}
.mcp-permDesc{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.mcp-check{display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer}
.mcp-check input{flex:none;accent-color:var(--dsw-alias-state-business-primary)}
.mcp-permWarn{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border:.5px solid var(--dsw-alias-state-error-primary);border-radius:var(--dsw-radius-md)}
.mcp-permWarnTitle{margin:0;font-size:12px;font-weight:700;color:var(--dsw-alias-state-error-primary)}
.mcp-permWarnText{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary)}
`

    /**
     * Post one management request.
     * @param {object} body Request payload.
     * @param {string} route Host route to post to.
     * @returns {Promise<object>} Response payload.
     */
    async function post(body, route = ROUTE) {
      const response = await fetch(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok || payload?.ok !== true) throw new Error(payload?.error ?? `HTTP ${response.status}`)
      return payload
    }

    /** Readable message of an unknown thrown value. */
    function messageOf(reason) {
      if (reason !== null && typeof reason === 'object' && typeof reason.message === 'string') return reason.message
      return String(reason)
    }

    /** Render a string map as one `KEY=VALUE` line per entry. */
    function pairsToText(value) {
      if (value === undefined || value === null || typeof value !== 'object') return ''
      return Object.entries(value).map(([key, item]) => `${key}=${item}`).join('\n')
    }

    /** Parse `KEY=VALUE` lines into an object; blank lines are ignored. */
    function textToPairs(text) {
      const out = {}
      for (const raw of String(text).split('\n')) {
        const line = raw.trim()
        if (line === '') continue
        const at = line.indexOf('=')
        if (at <= 0) continue
        out[line.slice(0, at).trim()] = line.slice(at + 1)
      }
      return out
    }

    /** Render an argument list as one line per argument. */
    function argsToText(args) {
      return Array.isArray(args) ? args.join('\n') : ''
    }

    /** Parse one-argument-per-line text. */
    function textToArgs(text) {
      return String(text).split('\n').map((line) => line.trim()).filter((line) => line !== '')
    }

    /** One-line transport summary for a card. */
    function summaryOf(config) {
      if (config.transport === 'streamable-http') return config.url
      return [config.command, ...(config.args ?? [])].filter((part) => part !== '').join(' ')
    }

    /** Status label and tone for one slot. */
    function statusOf(slot, t) {
      if (!slot.enabled) return { tone: 'idle', text: t('disabled') }
      if (slot.phase === 'failed') return { tone: 'error', text: t('failed') }
      if (slot.tools > 0) return { tone: 'ok', text: t('tools', { n: slot.tools }) }
      return { tone: 'warn', text: t('noTools') }
    }

    /** An empty form draft. */
    function emptyDraft(slot, mode) {
      return {
        slot,
        mode,
        serverName: '',
        transport: 'stdio',
        command: '',
        args: '',
        cwd: '',
        env: '',
        url: '',
        headers: '',
        timeout: '',
      }
    }

    /** A draft seeded from one slot's current config. */
    function draftOf(slot) {
      const config = slot.config
      return {
        slot: slot.slot,
        mode: 'edit',
        serverName: config.serverName,
        transport: config.transport,
        command: config.command ?? '',
        args: argsToText(config.args),
        cwd: config.cwd ?? '',
        env: pairsToText(config.env),
        url: config.url ?? '',
        headers: pairsToText(config.headers),
        timeout: config.toolCallTimeoutMs === undefined ? '' : String(config.toolCallTimeoutMs),
      }
    }

    /** Build the Host config payload from the form draft. */
    function draftConfig(draft) {
      const config = { serverName: draft.serverName.trim(), transport: draft.transport }
      if (draft.transport === 'stdio') {
        config.command = draft.command.trim()
        const args = textToArgs(draft.args)
        if (args.length > 0) config.args = args
        if (draft.cwd.trim() !== '') config.cwd = draft.cwd.trim()
        const env = textToPairs(draft.env)
        if (Object.keys(env).length > 0) config.env = env
      } else {
        config.url = draft.url.trim()
        const headers = textToPairs(draft.headers)
        if (Object.keys(headers).length > 0) config.headers = headers
      }
      if (draft.timeout.trim() !== '') config.toolCallTimeoutMs = Number(draft.timeout)
      return config
    }

    /** Display text for one probe result. */
    function testText(result, t) {
      if (result.ok) return result.tools > 0 ? t('testOk', { n: result.tools }) : t('testOkNoTools')
      if (result.phase === 'timeout') return t('testTimeout')
      return t('testFailed', { message: result.message || '' })
    }

    /**
     * The Settings page body.
     * @param {object} props Locale seat.
     */
    function McpSection({ t }) {
      const [state, setState] = useState(null)
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)
      const [draft, setDraft] = useState(null)
      const [busy, setBusy] = useState(false)
      const [confirmSlot, setConfirmSlot] = useState(null)
      const [testing, setTesting] = useState(null)
      const [testResults, setTestResults] = useState({})

      const load = useCallback(async () => {
        setLoading(true)
        try {
          const next = await post({ action: 'state' })
          setState(next)
          setError(null)
        } catch (reason) {
          setError(t('errorLoad', { message: messageOf(reason) }))
        } finally {
          setLoading(false)
        }
      }, [])

      useEffect(() => {
        void load()
      }, [load])

      const change = (key, value) => setDraft((current) => current === null ? current : { ...current, [key]: value })

      const clearTest = (key) => setTestResults((current) => {
        if (current[key] === undefined) return current
        const next = { ...current }
        delete next[key]
        return next
      })

      const runTest = async (key, payload) => {
        if (testing !== null) return
        setTesting(key)
        clearTest(key)
        try {
          const response = await post({ action: 'test', ...payload })
          setState({ slots: response.slots, free: response.free, total: response.total })
          setTestResults((current) => ({ ...current, [key]: response.result }))
        } catch (reason) {
          setTestResults((current) => ({ ...current, [key]: { ok: false, tools: 0, phase: 'error', message: messageOf(reason) } }))
        } finally {
          setTesting(null)
        }
      }

      const startAdd = () => {
        setNotice(null)
        setError(null)
        const free = state?.slots.find((slot) => !slot.configured && !slot.enabled)
        if (free === undefined) {
          setError(t('noFree'))
          return
        }
        setDraft(emptyDraft(free.slot, 'new'))
        clearTest('draft')
      }

      const startEdit = (slot) => {
        setNotice(null)
        setError(null)
        setConfirmSlot(null)
        setDraft(draftOf(slot))
        clearTest('draft')
      }

      const save = async () => {
        if (draft === null || busy) return
        const serverName = draft.serverName.trim()
        if (!SERVER_NAME.test(serverName)) {
          setError(t('errorServerName'))
          return
        }
        if (draft.transport === 'stdio' && draft.command.trim() === '') {
          setError(t('errorCommand'))
          return
        }
        if (draft.transport === 'streamable-http' && !/^https?:\/\//i.test(draft.url.trim())) {
          setError(t('errorUrl'))
          return
        }
        if (draft.timeout.trim() !== '' && !(Number(draft.timeout) > 0)) {
          setError(t('errorTimeout'))
          return
        }
        const config = draftConfig(draft)
        setBusy(true)
        setError(null)
        setNotice(null)
        try {
          const next = await post({ action: 'save', slot: draft.slot, config })
          setState(next)
          clearTest('draft')
          clearTest(String(draft.slot))
          setDraft(null)
          setNotice(t('saved'))
        } catch (reason) {
          setError(t('errorSave', { message: messageOf(reason) }))
        } finally {
          setBusy(false)
        }
      }

      const toggle = async (slot) => {
        if (busy) return
        setBusy(true)
        setError(null)
        setNotice(null)
        setConfirmSlot(null)
        try {
          const next = await post({ action: slot.enabled ? 'disable' : 'enable', slot: slot.slot })
          setState(next)
        } catch (reason) {
          setError(t('errorAction', { message: messageOf(reason) }))
        } finally {
          setBusy(false)
        }
      }

      const remove = async (slot) => {
        if (busy) return
        setBusy(true)
        setError(null)
        setNotice(null)
        try {
          const next = await post({ action: 'remove', slot: slot.slot })
          setState(next)
          setConfirmSlot(null)
          clearTest(String(slot.slot))
          clearTest('draft')
          setDraft((current) => current !== null && current.slot === slot.slot ? null : current)
          setNotice(t('removed'))
        } catch (reason) {
          setError(t('errorAction', { message: messageOf(reason) }))
        } finally {
          setBusy(false)
        }
      }

      const visible = state === null ? [] : state.slots.filter((slot) => slot.configured || slot.enabled)

      const form = draft === null ? null : h('section', { className: 'mcp-form' },
        h('div', { className: 'mcp-formHead' },
          h('h3', { className: 'mcp-formTitle' }, draft.mode === 'new' ? t('addTitle') : t('editTitle')),
          h('span', { className: 'mcp-slot' }, t('slotLabel', { slot: draft.slot }))),
        h('label', { className: 'mcp-field' },
          h('span', { className: 'mcp-label' }, t('fieldServerName')),
          h('input', {
            className: 'mcp-input mcp-mono',
            value: draft.serverName,
            placeholder: 'github',
            disabled: busy,
            onChange: (event) => change('serverName', event.target.value),
          }),
          h('span', { className: 'mcp-hint' }, t('fieldServerNameHint'))),
        h('div', { className: 'mcp-field' },
          h('span', { className: 'mcp-label' }, t('fieldTransport')),
          h('div', { className: 'mcp-seg', role: 'radiogroup', 'aria-label': t('fieldTransport') },
            h('button', {
              type: 'button',
              role: 'radio',
              className: 'mcp-segItem',
              'aria-checked': draft.transport === 'stdio',
              'data-active': draft.transport === 'stdio' || undefined,
              disabled: busy,
              onClick: () => change('transport', 'stdio'),
            }, t('stdio')),
            h('button', {
              type: 'button',
              role: 'radio',
              className: 'mcp-segItem',
              'aria-checked': draft.transport === 'streamable-http',
              'data-active': draft.transport === 'streamable-http' || undefined,
              disabled: busy,
              onClick: () => change('transport', 'streamable-http'),
            }, t('http')))),
        draft.transport === 'stdio' ? h(React.Fragment, null,
          h('label', { className: 'mcp-field' },
            h('span', { className: 'mcp-label' }, t('fieldCommand')),
            h('input', {
              className: 'mcp-input mcp-mono',
              value: draft.command,
              placeholder: 'npx',
              disabled: busy,
              onChange: (event) => change('command', event.target.value),
            }),
            h('span', { className: 'mcp-hint' }, t('fieldCommandHint'))),
          h('label', { className: 'mcp-field' },
            h('span', { className: 'mcp-label' }, t('fieldArgs')),
            h('textarea', {
              className: 'mcp-input mcp-mono',
              value: draft.args,
              placeholder: '-y\n@modelcontextprotocol/server-github',
              disabled: busy,
              onChange: (event) => change('args', event.target.value),
            })),
          h('div', { className: 'mcp-row' },
            h('label', { className: 'mcp-field' },
              h('span', { className: 'mcp-label' }, t('fieldCwd')),
              h('input', {
                className: 'mcp-input mcp-mono',
                value: draft.cwd,
                disabled: busy,
                onChange: (event) => change('cwd', event.target.value),
              })),
            h('label', { className: 'mcp-field' },
              h('span', { className: 'mcp-label' }, t('fieldTimeout')),
              h('input', {
                className: 'mcp-input mcp-mono',
                value: draft.timeout,
                placeholder: '60000',
                inputMode: 'numeric',
                disabled: busy,
                onChange: (event) => change('timeout', event.target.value),
              }))),
          h('label', { className: 'mcp-field' },
            h('span', { className: 'mcp-label' }, t('fieldEnv')),
            h('textarea', {
              className: 'mcp-input mcp-mono',
              value: draft.env,
              placeholder: 'GITHUB_TOKEN=…',
              disabled: busy,
              onChange: (event) => change('env', event.target.value),
            })))
          : h(React.Fragment, null,
            h('label', { className: 'mcp-field' },
              h('span', { className: 'mcp-label' }, t('fieldUrl')),
              h('input', {
                className: 'mcp-input mcp-mono',
                value: draft.url,
                placeholder: 'https://example.com/mcp',
                disabled: busy,
                onChange: (event) => change('url', event.target.value),
              }),
              h('span', { className: 'mcp-hint' }, t('fieldUrlHint'))),
            h('label', { className: 'mcp-field' },
              h('span', { className: 'mcp-label' }, t('fieldTimeout')),
              h('input', {
                className: 'mcp-input mcp-mono',
                value: draft.timeout,
                placeholder: '60000',
                inputMode: 'numeric',
                disabled: busy,
                onChange: (event) => change('timeout', event.target.value),
              })),
            h('label', { className: 'mcp-field' },
              h('span', { className: 'mcp-label' }, t('fieldHeaders')),
              h('textarea', {
                className: 'mcp-input mcp-mono',
                value: draft.headers,
                placeholder: 'Authorization=Bearer …',
                disabled: busy,
                onChange: (event) => change('headers', event.target.value),
              }))),
        testResults.draft !== undefined
          ? h('p', { className: 'mcp-test', 'data-tone': testResults.draft.ok ? 'ok' : 'error' }, testText(testResults.draft, t))
          : null,
        h('div', { className: 'mcp-formActions' },
          h('button', {
            type: 'button',
            className: 'mcp-btn',
            disabled: busy || testing !== null,
            onClick: () => {
              if (!SERVER_NAME.test(draft.serverName.trim())) {
                setTestResults((current) => ({ ...current, draft: { ok: false, tools: 0, phase: 'error', message: t('errorServerName') } }))
                return
              }
              runTest('draft', { config: draftConfig(draft) })
            },
          }, testing === 'draft' ? t('testing') : t('test')),
          h('button', { type: 'button', className: 'mcp-btn', disabled: busy || testing !== null, onClick: () => setDraft(null) }, t('cancel')),
          h('button', { type: 'button', className: 'mcp-btn mcp-primary', disabled: busy || testing !== null, onClick: save }, busy ? t('saving') : t('save'))))

      const cards = visible.map((slot) => {
        const status = statusOf(slot, t)
        const removing = confirmSlot === slot.slot
        const testKey = String(slot.slot)
        const result = testResults[testKey]
        return h('article', { className: 'mcp-card', key: slot.slot },
          h('div', { className: 'mcp-cardHead' },
            h('div', { className: 'mcp-cardTitle' },
              h('span', { className: 'mcp-name' }, slot.config.serverName),
              h('span', { className: 'mcp-slot' }, t('slotLabel', { slot: slot.slot }))),
            h('span', { className: 'mcp-state', 'data-tone': status.tone }, status.text)),
          h('p', { className: 'mcp-meta' }, summaryOf(slot.config)),
          result !== undefined
            ? h('p', { className: 'mcp-test', 'data-tone': result.ok ? 'ok' : 'error', title: result.message || undefined }, testText(result, t))
            : null,
          h('div', { className: 'mcp-actions' },
            h('button', { type: 'button', className: 'mcp-btn', disabled: busy || testing !== null, onClick: () => runTest(testKey, { slot: slot.slot }) }, testing === testKey ? t('testing') : t('test')),
            h('button', { type: 'button', className: 'mcp-btn', disabled: busy || testing !== null, onClick: () => startEdit(slot) }, t('edit')),
            h('button', { type: 'button', className: 'mcp-btn', disabled: busy || testing !== null, onClick: () => toggle(slot) }, slot.enabled ? t('disable') : t('enable')),
            removing
              ? h(React.Fragment, null,
                h('button', { type: 'button', className: 'mcp-btn mcp-danger', disabled: busy || testing !== null, onClick: () => remove(slot) }, t('confirmRemove')),
                h('button', { type: 'button', className: 'mcp-btn', disabled: busy || testing !== null, onClick: () => setConfirmSlot(null) }, t('cancel')))
              : h('button', { type: 'button', className: 'mcp-btn mcp-danger', disabled: busy || testing !== null, onClick: () => setConfirmSlot(slot.slot) }, t('remove'))))
      })

      return h('section', { className: 'mcp-section' },
        h('style', { 'data-mcp-settings': 'styles' }, CSS),
        h('h2', { className: 'mcp-title' }, t('title')),
        h('p', { className: 'mcp-intro' }, t('intro')),
        loading ? h('p', { className: 'mcp-free' }, t('loading')) : null,
        error !== null ? h('p', { className: 'mcp-error', role: 'alert' }, error) : null,
        notice !== null ? h('p', { className: 'mcp-ok', role: 'status' }, notice) : null,
        form,
        state !== null ? h('div', { className: 'mcp-toolbar' },
          h('button', {
            type: 'button',
            className: 'mcp-btn mcp-primary',
            disabled: busy || draft !== null || state.free === 0,
            onClick: startAdd,
          }, t('add')),
          h('span', { className: 'mcp-free' }, t('freeSlots', { n: state.free, total: state.total }))) : null,
        state !== null && visible.length === 0 && draft === null
          ? h('div', { className: 'mcp-empty' }, t('empty'))
          : h('div', { className: 'mcp-list' }, cards))
    }

    /**
     * The Session-permission Settings page body.
     * @param {object} props Locale seat.
     */
    function PermissionSection({ t }) {
      const [state, setState] = useState(null)
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)
      const [selected, setSelected] = useState(null)
      const [applyToLive, setApplyToLive] = useState(true)
      const [armed, setArmed] = useState(false)
      const [busy, setBusy] = useState(false)

      const load = useCallback(async () => {
        setLoading(true)
        try {
          const next = await post({ action: 'state' }, PERMISSION_ROUTE)
          setState(next)
          setError(null)
          setSelected((current) => current ?? next.catalog.defaultPreset)
        } catch (reason) {
          setError(t('permError', { message: messageOf(reason) }))
        } finally {
          setLoading(false)
        }
      }, [])

      useEffect(() => {
        void load()
      }, [load])

      const isDanger = selected === 'danger-full-access'

      const apply = async () => {
        if (busy || selected === null) return
        if (isDanger && !armed) {
          setArmed(true)
          return
        }
        setBusy(true)
        try {
          const response = await post({ action: 'apply', preset: selected, applyToLive }, PERMISSION_ROUTE)
          setState({ catalog: response.catalog, live: response.live, storedCount: response.storedCount })
          setNotice(t(response.result.switched.length > 0 ? 'permApplied' : 'permAppliedNoLive', {
            preset: response.result.defaultPreset,
            n: response.result.switched.length,
          }))
          setError(null)
        } catch (reason) {
          setError(t('permErrorApply', { message: messageOf(reason) }))
        } finally {
          setBusy(false)
          setArmed(false)
        }
      }

      return h('section', { className: 'mcp-section' },
        h('style', { 'data-mcp-settings': 'styles' }, CSS),
        h('h2', { className: 'mcp-title' }, t('permTitle')),
        h('p', { className: 'mcp-intro' }, t('permIntro')),
        loading ? h('p', { className: 'mcp-free' }, t('loading')) : null,
        error !== null ? h('p', { className: 'mcp-error', role: 'alert' }, error) : null,
        notice !== null ? h('p', { className: 'mcp-ok', role: 'status' }, notice) : null,
        state !== null ? h('div', { className: 'mcp-form' },
          h('div', { className: 'mcp-formHead' },
            h('h3', { className: 'mcp-formTitle' }, t('permDefaultLabel')),
            h('span', { className: 'mcp-slot' }, t('permCurrentDefault', { preset: state.catalog.defaultPreset }))),
          h('div', { className: 'mcp-permList' },
            state.catalog.defaultOptions.map((option) => h('label', {
              key: option.value,
              className: 'mcp-permItem',
              'data-active': selected === option.value ? '' : undefined,
            },
              h('input', {
                type: 'radio',
                name: 'mcp-perm-preset',
                checked: selected === option.value,
                disabled: busy,
                onChange: () => {
                  setSelected(option.value)
                  setArmed(false)
                },
              }),
              h('span', { className: 'mcp-permText' },
                h('span', { className: 'mcp-permName' }, option.name ?? option.value),
                option.description !== undefined ? h('span', { className: 'mcp-permDesc' }, option.description) : null)))),
          h('label', { className: 'mcp-check' },
            h('input', {
              type: 'checkbox',
              checked: applyToLive,
              disabled: busy,
              onChange: (event) => setApplyToLive(event.target.checked),
            }),
            h('span', null, t('permApplyLive', { n: state.live.length }))),
          isDanger ? h('div', { className: 'mcp-permWarn', role: 'alert' },
            h('p', { className: 'mcp-permWarnTitle' }, t('permWarningTitle')),
            h('p', { className: 'mcp-permWarnText' }, t('permWarning'))) : null,
          state.storedCount !== undefined ? h('p', { className: 'mcp-hint' }, t('permStoredNote', { n: state.storedCount })) : null,
          h('div', { className: 'mcp-formActions' },
            armed ? h('button', {
              type: 'button',
              className: 'mcp-btn',
              disabled: busy,
              onClick: () => setArmed(false),
            }, t('cancel')) : null,
            h('button', {
              type: 'button',
              className: isDanger && armed ? 'mcp-btn mcp-danger' : 'mcp-btn mcp-primary',
              disabled: busy || selected === null,
              onClick: apply,
            }, busy ? t('permApplying') : isDanger && armed ? t('permArmed') : t('permApply')))) : null)
    }

    /** Required Client services. */
    const inject = ['slots', 'locale']

    /**
     * Register the dictionaries and the Settings section.
     * @param {object} ctx Client root context.
     */
    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'mcp-settings: dictionaries')
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'mcp',
        order: 60,
        label: () => t('nav'),
        locale: NS,
      }, McpSection))
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'permissions',
        order: 61,
        label: () => t('permNav'),
        locale: NS,
      }, PermissionSection))
    }

    return { inject, apply, McpSection, PermissionSection }
  },
})
