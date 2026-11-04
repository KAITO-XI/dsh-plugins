/**
 * Browser half of the WSL Workspaces bundle.
 *
 * Adds one action beside Settings in the sidebar foot. It opens a small panel
 * where a project directory inside a WSL distribution can be entered as a
 * Linux absolute path (`/home/me/project` plus a distribution) or as a complete
 * UNC path (`\\wsl.localhost\Ubuntu-22.04\home\me\project`), previews the UNC
 * path the Host will use, and registers it as a DSH workspace through the
 * generated Workspace Remote namespace.
 *
 * No Harness client package is imported: React comes from the browser module
 * table and every control is local to this bundle.
 *
 * @module @local/dsh-wsl-workspaces/client
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-wsl-workspaces',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } = React

    /** Locale namespace owned by this bundle. */
    const NS = 'wsl-workspaces'
    /** UNC server name the Windows Path Translator mounts WSL distributions under. */
    const MOUNT = 'wsl.localhost'
    /** Distributions offered as autocomplete suggestions; free text stays allowed. */
    const SUGGESTED_DISTROS = [
      'Ubuntu-22.04',
      'Ubuntu-24.04',
      'Ubuntu-20.04',
      'Ubuntu',
      'Debian',
      'kali-linux',
      'docker-desktop',
    ]
    /** `\\wsl.localhost\<distro>[\...]` or `\\wsl$\<distro>[\...]`, in either separator spelling. */
    const WSL_UNC = /^[\\/]{2}(wsl\.localhost|wsl\$)[\\/]+([^\\/]+)(?:[\\/]+(.*))?$/i

    const zh = {
      'meta.title': 'WSL 项目',
      'meta.description': '把 WSL 项目添加为 DSH 工作区，并在会话工作路径打开 WSL 或 Windows 终端。',
      'action.label': 'WSL 项目',
      'action.aria': '添加 WSL 项目',
      'panel.title': '添加 WSL 项目',
      'panel.intro': '把 WSL 发行版中的项目目录注册为工作区。可以粘贴 Linux 绝对路径（并选择发行版），也可以直接粘贴 \\\\wsl.localhost\\... 形式的 UNC 路径。',
      'field.distro': '发行版',
      'field.distro.placeholder': '例如 Ubuntu-22.04',
      'field.path': '项目路径',
      'field.path.placeholder': '/home/you/project 或 \\\\wsl.localhost\\Ubuntu-22.04\\home\\you\\project',
      'field.path.hint': 'Linux 路径需要发行版；UNC 路径会自动识别发行版。目录必须已存在。',
      'preview': '将添加：{path}',
      'browse': '浏览…',
      'browse.title': '选择 WSL 目录',
      'browse.up': '上一级',
      'browse.pick': '选择此目录',
      'browse.cancel': '取消浏览',
      'browse.loading': '正在读取目录…',
      'browse.empty': '没有子目录',
      'browse.failed': '无法读取目录：{message}',
      'error.empty': '请填写项目路径。',
      'error.distro': '请填写 WSL 发行版名称。',
      'error.unsupported': '只支持以 / 开头的 Linux 绝对路径，或 \\\\wsl.localhost\\... 形式的 UNC 路径。',
      'error.browseUnsupported': '当前目录选择器不支持浏览，请直接粘贴路径。',
      'add': '添加工作区',
      'adding': '正在添加…',
      'cancel': '取消',
      'close': '关闭',
      'added': '工作区已就绪：「{name}」',
      'failed': '添加失败：{message}',
      'terminal.aria': '在工作路径打开终端',
      'terminal.wsl': '在 WSL 中打开终端',
      'terminal.windows': '在 Windows 中打开终端',
      'terminal.menu.wsl': '打开 WSL 终端',
      'terminal.menu.windows': '打开 Windows 终端',
      'terminal.opening': '正在打开终端…',
      'terminal.noCwd': '会话尚未确定工作目录',
      'terminal.failed': '无法打开终端：{message}',
    }

    const en = {
      'meta.title': 'WSL Projects',
      'meta.description': 'Add a WSL project as a DSH workspace and open a WSL or Windows terminal at a session\'s working path.',
      'action.label': 'WSL project',
      'action.aria': 'Add WSL project',
      'panel.title': 'Add WSL project',
      'panel.intro': 'Register a project directory inside a WSL distribution as a workspace. Paste a Linux absolute path and pick its distribution, or paste a complete \\\\wsl.localhost\\... UNC path.',
      'field.distro': 'Distribution',
      'field.distro.placeholder': 'e.g. Ubuntu-22.04',
      'field.path': 'Project path',
      'field.path.placeholder': '/home/you/project or \\\\wsl.localhost\\Ubuntu-22.04\\home\\you\\project',
      'field.path.hint': 'A Linux path needs a distribution; a UNC path implies it. The directory must already exist.',
      'preview': 'Will add: {path}',
      'browse': 'Browse…',
      'browse.title': 'Choose a WSL directory',
      'browse.up': 'Up',
      'browse.pick': 'Use this directory',
      'browse.cancel': 'Cancel browse',
      'browse.loading': 'Reading directory…',
      'browse.empty': 'No subdirectories',
      'browse.failed': 'Cannot read directory: {message}',
      'error.empty': 'Enter a project path.',
      'error.distro': 'Enter the WSL distribution name.',
      'error.unsupported': 'Only a Linux absolute path starting with / or a \\\\wsl.localhost\\... UNC path is supported.',
      'error.browseUnsupported': 'This directory picker cannot browse; paste the path instead.',
      'add': 'Add workspace',
      'adding': 'Adding…',
      'cancel': 'Cancel',
      'close': 'Close',
      'added': 'Workspace ready: “{name}”',
      'failed': 'Could not add workspace: {message}',
      'terminal.aria': 'Open a terminal at the working path',
      'terminal.wsl': 'Open a terminal in WSL',
      'terminal.windows': 'Open a terminal on Windows',
      'terminal.menu.wsl': 'Open WSL terminal',
      'terminal.menu.windows': 'Open Windows terminal',
      'terminal.opening': 'Opening terminal…',
      'terminal.noCwd': 'The session has no working directory yet',
      'terminal.failed': 'Could not open a terminal: {message}',
    }

    const CSS = `
.wslw-root{box-sizing:border-box;width:100%;min-width:0;display:flex}
.wslw-action{box-sizing:border-box;width:calc(100% + 4px);height:42px;margin:0 -2px;padding:0 10px 0 8px;display:inline-flex;align-items:center;gap:8px;border:0;border-radius:var(--dsw-radius-lg);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:20px;cursor:pointer;overflow:hidden}
.wslw-action:hover,.wslw-action[data-open]{background:var(--dsw-alias-interactive-bg-hover)}
.wslw-actionLabel{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wslw-action.wslw-rail{width:36px;height:36px;margin:0;padding:0;border-radius:50%;justify-content:center}
.wslw-backdrop{position:fixed;inset:0;z-index:60;background:transparent}
.wslw-panel{position:fixed;z-index:61;width:min(460px,calc(100vw - 24px));display:flex;flex-direction:column;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-prominent);overflow:hidden}
.wslw-head{flex:none;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:14px 12px 8px 18px}
.wslw-title{font-size:15px;font-weight:600;line-height:22px}
.wslw-close{flex:none;width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font-size:18px;line-height:1;cursor:pointer}
.wslw-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.wslw-body{min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:12px;padding:0 18px 14px}
.wslw-intro{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.wslw-field{display:flex;flex-direction:column;gap:6px}
.wslw-label{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary)}
.wslw-input{box-sizing:border-box;width:100%;height:34px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;outline:none}
.wslw-input::placeholder{color:var(--dsw-alias-label-caption)}
.wslw-input:focus{border-color:var(--dsw-alias-state-business-primary)}
.wslw-mono{font-family:ui-monospace,SFMono-Regular,Consolas,'Liberation Mono',monospace;font-size:12px}
.wslw-hint{margin:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.wslw-preview{margin:0;font-family:ui-monospace,SFMono-Regular,Consolas,'Liberation Mono',monospace;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);word-break:break-all}
.wslw-error{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);white-space:pre-wrap}
.wslw-ok{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-business-primary)}
.wslw-foot{flex:none;display:flex;align-items:center;gap:8px;padding:10px 14px 14px 18px;border-top:1px solid var(--dsw-alias-border-l3)}
.wslw-grow{flex:1 1 0;min-width:0}
.wslw-btn{box-sizing:border-box;height:32px;padding:0 14px;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;font-weight:500;cursor:pointer;white-space:nowrap}
.wslw-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.wslw-btn:disabled{opacity:.4;cursor:default}
.wslw-btn.wslw-primary{border-color:transparent;background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}
.wslw-btn.wslw-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}
.wslw-link{border:0;background:transparent;color:var(--dsw-alias-link);padding:0;height:auto;font-size:12px;font-weight:500;cursor:pointer}
.wslw-link:disabled{opacity:.4;cursor:default}
.wslw-list{display:flex;flex-direction:column;gap:2px;max-height:220px;overflow-y:auto;box-sizing:border-box;padding:4px;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md)}
.wslw-item{flex:none;display:flex;align-items:center;gap:8px;height:28px;padding:0 8px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;text-align:left;cursor:pointer;overflow:hidden}
.wslw-item:hover{background:var(--dsw-alias-interactive-bg-hover)}
.wslw-itemName{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wslw-crumbs{font-family:ui-monospace,SFMono-Regular,Consolas,'Liberation Mono',monospace;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);word-break:break-all}
.tmn-root{position:relative;display:inline-flex;flex:none}
.tmn-btn{box-sizing:border-box;width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.tmn-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.tmn-btn:disabled{opacity:.4;cursor:default}
.tmn-btn[data-busy]{opacity:.55}
.tmn-btn[data-error]{color:var(--dsw-alias-state-error-primary)}
.tmn-error{position:fixed;z-index:70;box-sizing:border-box;max-width:320px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);color:var(--dsw-alias-state-error-primary);box-shadow:var(--dsw-elevation-prominent);font-size:12px;line-height:18px;white-space:pre-wrap}
.tmn-menu{box-sizing:border-box;display:flex;align-items:center;gap:8px;width:100%;min-height:32px;padding:6px 10px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;text-align:left;cursor:pointer;overflow:hidden}
.tmn-menu:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.tmn-menu:disabled{opacity:.45;cursor:default}
.tmn-menuLabel{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tmn-menuError{flex:0 1 auto;max-width:45%;color:var(--dsw-alias-state-error-primary);font-size:11px;line-height:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@supports not (backdrop-filter: blur(4px)){.wslw-panel,.tmn-error{background:var(--dsw-alias-bg-base)}}
`

    /**
     * Join a UNC root and a path tail with single backslashes.
     * @param {string} mount UNC server name.
     * @param {string} distro WSL distribution (UNC share).
     * @param {string|undefined} tail Path below the distribution root.
     * @returns {string} Normalized UNC path.
     */
    function uncPath(mount, distro, tail) {
      const rest = (tail === undefined ? '' : tail).replace(/[\\/]+/g, '\\').replace(/^\\+|\\+$/g, '')
      return `\\\\${mount}\\${distro}${rest === '' ? '' : `\\${rest}`}`
    }

    /**
     * Resolve user input into the target UNC path.
     * @param {string} raw Path field value.
     * @param {string} distro Distribution field value.
     * @returns {{path: string, distro: string}|{error: 'empty'|'distro'|'unsupported'}} Resolved target or a locale error key.
     */
    function resolveTarget(raw, distro) {
      const value = raw.trim()
      if (value === '') return { error: 'empty' }
      const unc = WSL_UNC.exec(value)
      if (unc !== null) return { path: uncPath(unc[1], unc[2], unc[3]), distro: unc[2] }
      if (value.startsWith('/')) {
        const selected = distro.trim()
        if (selected === '') return { error: 'distro' }
        return { path: uncPath(MOUNT, selected, value.slice(1)), distro: selected }
      }
      return { error: 'unsupported' }
    }

    /**
     * Parent of one UNC path, or the same path at the share root.
     * @param {string} path UNC path.
     * @returns {string} Parent UNC path.
     */
    function parentUnc(path) {
      const parts = path.split('\\').filter((part) => part !== '')
      if (parts.length <= 2) return path
      parts.pop()
      return `\\\\${parts.join('\\')}`
    }

    /**
     * Readable message of an unknown thrown value.
     * @param {unknown} reason Thrown value.
     * @returns {string} Message text.
     */
    function messageOf(reason) {
      if (reason !== null && typeof reason === 'object' && typeof reason.message === 'string') return reason.message
      return String(reason)
    }

    /**
     * Ask the Host to open a terminal at one directory.
     * @param {string} path Existing working directory.
     * @returns {Promise<object>} Host acknowledgement.
     */
    async function requestTerminal(path) {
      const response = await fetch('wsl-workspaces/terminal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path }),
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok || payload?.ok !== true) throw new Error(payload?.error ?? `HTTP ${response.status}`)
      return payload
    }

    /** Terminal-with-prompt glyph drawn in the current text color. */
    function WslGlyph({ size }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        'aria-hidden': true, focusable: 'false',
      },
        h('rect', { x: 2.5, y: 4, width: 19, height: 16, rx: 3, stroke: 'currentColor', strokeWidth: 1.6 }),
        h('path', { d: 'M6.8 9.5 9.8 12l-3 2.5', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M12.4 15h4.6', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }))
    }

    /** Terminal-with-prompt glyph drawn in the current text color. */
    function TerminalGlyph({ size }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        'aria-hidden': true, focusable: 'false',
      },
        h('rect', { x: 2.5, y: 4, width: 19, height: 16, rx: 3, stroke: 'currentColor', strokeWidth: 1.7 }),
        h('path', { d: 'M7 9.5 10 12l-3 2.5', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M12.5 15h4.5', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' }))
    }

    /**
     * Sidebar-foot action plus its WSL project panel.
     * @param {object} props Slot owner props plus injected helpers and locale seat.
     */
    function WslFooterAction(props) {
      const { wide, t: translate, useWorkspaces, createWorkspace, pickDirectory, listDirectory } = props
      const t = typeof translate === 'function' ? translate : (key) => key
      const items = typeof useWorkspaces === 'function' ? useWorkspaces((state) => state.items) : []
      const [open, setOpen] = useState(false)
      const [distro, setDistro] = useState('')
      const [path, setPath] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)
      const [anchor, setAnchor] = useState({ left: 12, bottom: 96 })
      const [maxHeight, setMaxHeight] = useState(560)
      const [browser, setBrowser] = useState(null)
      const rootRef = useRef(null)
      const pathRef = useRef(null)
      const loadSeq = useRef(0)

      const detected = useMemo(() => {
        const found = []
        for (const item of items) {
          const match = WSL_UNC.exec(item.path)
          if (match !== null && !found.includes(match[2])) found.push(match[2])
        }
        return found
      }, [items])

      const suggestions = useMemo(() => {
        const extra = SUGGESTED_DISTROS.filter((name) => !detected.includes(name))
        return [...detected, ...extra]
      }, [detected])

      const target = useMemo(() => resolveTarget(path, distro), [path, distro])

      useEffect(() => {
        if (distro !== '' || detected.length === 0) return
        setDistro(detected[0])
      }, [detected, distro])

      useLayoutEffect(() => {
        if (!open) return undefined
        const place = () => {
          const rect = rootRef.current?.getBoundingClientRect()
          if (rect === undefined) return
          const width = Math.min(460, window.innerWidth - 24)
          const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12))
          const bottom = Math.max(12, window.innerHeight - rect.top + 8)
          setAnchor({ left, bottom })
          setMaxHeight(Math.max(240, Math.min(560, window.innerHeight - bottom - 24)))
        }
        place()
        window.addEventListener('resize', place)
        return () => window.removeEventListener('resize', place)
      }, [open])

      useEffect(() => {
        if (!open) return undefined
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            setOpen(false)
          }
        }
        window.addEventListener('keydown', onKeyDown, true)
        const timer = window.setTimeout(() => pathRef.current?.focus(), 0)
        return () => {
          window.removeEventListener('keydown', onKeyDown, true)
          window.clearTimeout(timer)
        }
      }, [open])

      const loadDirectory = useCallback(async (location) => {
        const seq = ++loadSeq.current
        setBrowser((current) => ({ path: location, entries: [], crumbs: [], error: undefined, loading: true, parent: current?.parent ?? location }))
        try {
          const listing = await listDirectory(location)
          if (seq !== loadSeq.current) return
          setBrowser({ path: listing.path, entries: listing.entries ?? [], crumbs: listing.crumbs ?? [], error: undefined, loading: false })
        } catch (reason) {
          if (seq !== loadSeq.current) return
          setBrowser({ path: location, entries: [], crumbs: [], error: messageOf(reason), loading: false })
        }
      }, [listDirectory])

      const startBrowse = useCallback(async () => {
        setError(null)
        setNotice(null)
        try {
          const picked = await pickDirectory()
          if (picked === null) return
          if (typeof picked === 'string' && picked !== '') {
            setPath(picked)
            const match = WSL_UNC.exec(picked)
            if (match !== null) setDistro(match[2])
            return
          }
        } catch (reason) {
          if (reason?.code !== 'directory-picker/unavailable') {
            setError(t('browse.failed', { message: messageOf(reason) }))
            return
          }
        }
        const base = resolveTarget(path, distro)
        if ('error' in base) {
          if (base.error === 'empty' && distro.trim() !== '') {
            await loadDirectory(uncPath(MOUNT, distro.trim()))
            return
          }
          setError(t(`error.${base.error}`))
          return
        }
        const start = parentUnc(base.path)
        await loadDirectory(start)
      }, [distro, listDirectory, loadDirectory, path, pickDirectory, t])

      const submit = useCallback(async () => {
        const resolved = resolveTarget(path, distro)
        if ('error' in resolved) {
          setError(t(`error.${resolved.error}`))
          return
        }
        setBusy(true)
        setError(null)
        setNotice(null)
        try {
          const workspace = await createWorkspace({ path: resolved.path })
          setNotice(t('added', { name: workspace?.title ?? resolved.path }))
          setPath('')
          setBrowser(null)
        } catch (reason) {
          setError(t('failed', { message: messageOf(reason) }))
        } finally {
          setBusy(false)
        }
      }, [createWorkspace, distro, path, t])

      const close = useCallback(() => {
        if (busy) return
        setOpen(false)
        setBrowser(null)
        setError(null)
        setNotice(null)
      }, [busy])

      const distroField = h('label', { className: 'wslw-field' },
        h('span', { className: 'wslw-label' }, t('field.distro')),
        h('input', {
          className: 'wslw-input',
          list: 'wslw-distros',
          value: distro,
          placeholder: t('field.distro.placeholder'),
          spellCheck: false,
          autoComplete: 'off',
          disabled: busy,
          onChange: (event) => {
            setDistro(event.target.value)
            setError(null)
            setNotice(null)
          },
        }),
        h('datalist', { id: 'wslw-distros' }, suggestions.map((name) => h('option', { key: name, value: name }))))

      const pathField = h('label', { className: 'wslw-field' },
        h('span', { className: 'wslw-label' }, t('field.path')),
        h('input', {
          className: 'wslw-input wslw-mono',
          ref: pathRef,
          value: path,
          placeholder: t('field.path.placeholder'),
          spellCheck: false,
          autoComplete: 'off',
          disabled: busy,
          onChange: (event) => {
            const next = event.target.value
            setPath(next)
            setError(null)
            setNotice(null)
            const match = WSL_UNC.exec(next.trim())
            if (match !== null) setDistro(match[2])
          },
          onKeyDown: (event) => {
            if (event.key === 'Enter' && !busy) {
              event.preventDefault()
              submit()
            }
          },
        }),
        h('span', { className: 'wslw-hint' }, t('field.path.hint')))

      const browserSection = browser === null ? null : h('div', { className: 'wslw-field' },
        h('span', { className: 'wslw-label' }, t('browse.title')),
        h('div', { className: 'wslw-crumbs' }, browser.path),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('button', {
            type: 'button',
            className: 'wslw-btn',
            disabled: browser.loading || parentUnc(browser.path) === browser.path,
            onClick: () => loadDirectory(parentUnc(browser.path)),
          }, t('browse.up')),
          h('button', {
            type: 'button',
            className: 'wslw-link',
            disabled: browser.loading,
            onClick: () => setBrowser(null),
          }, t('browse.cancel')),
          h('div', { className: 'wslw-grow' }),
          h('button', {
            type: 'button',
            className: 'wslw-btn wslw-primary',
            disabled: browser.loading || browser.error !== undefined,
            onClick: () => {
              setPath(browser.path)
              setBrowser(null)
            },
          }, t('browse.pick'))),
        browser.loading ? h('p', { className: 'wslw-hint' }, t('browse.loading')) : null,
        browser.error !== undefined ? h('p', { className: 'wslw-error', role: 'alert' }, t('browse.failed', { message: browser.error })) : null,
        browser.loading || browser.error !== undefined ? null : h('div', { className: 'wslw-list' },
          browser.entries.length === 0
            ? h('span', { className: 'wslw-hint' }, t('browse.empty'))
            : browser.entries.map((entry) => h('button', {
              key: entry.path,
              type: 'button',
              className: 'wslw-item',
              title: entry.path,
              onClick: () => loadDirectory(entry.path),
            }, h('span', { className: 'wslw-itemName' }, entry.name)))))

      return h(React.Fragment, null,
        h('style', { 'data-wsl-workspaces': 'styles' }, CSS),
        h('div', { className: 'wslw-root', ref: rootRef },
          h('button', {
            type: 'button',
            className: wide ? 'wslw-action' : 'wslw-action wslw-rail',
            'aria-label': t('action.aria'),
            'aria-expanded': open,
            'data-open': open || undefined,
            title: wide ? undefined : t('action.label'),
            onClick: () => {
              if (open) {
                close()
                return
              }
              setError(null)
              setNotice(null)
              setBrowser(null)
              setOpen(true)
            },
          },
            h(WslGlyph, { size: wide ? 16 : 18 }),
            wide ? h('span', { className: 'wslw-actionLabel' }, t('action.label')) : null),
          open ? h(React.Fragment, null,
            h('div', { className: 'wslw-backdrop', onClick: close }),
            h('section', {
              className: 'wslw-panel',
              'data-menu-material': '',
              role: 'dialog',
              'aria-label': t('panel.title'),
              style: { left: anchor.left, bottom: anchor.bottom, maxHeight },
            },
              h('header', { className: 'wslw-head' },
                h('span', { className: 'wslw-title' }, t('panel.title')),
                h('button', { type: 'button', className: 'wslw-close', 'aria-label': t('close'), onClick: close }, '×')),
              h('div', { className: 'wslw-body' },
                h('p', { className: 'wslw-intro' }, t('panel.intro')),
                distroField,
                pathField,
                'error' in target ? null : h('p', { className: 'wslw-preview' }, t('preview', { path: target.path })),
                error !== null ? h('p', { className: 'wslw-error', role: 'alert' }, error) : null,
                notice !== null ? h('p', { className: 'wslw-ok', role: 'status' }, notice) : null,
                browserSection),
              h('footer', { className: 'wslw-foot' },
                h('button', {
                  type: 'button',
                  className: 'wslw-link',
                  disabled: busy,
                  onClick: startBrowse,
                }, t('browse')),
                h('div', { className: 'wslw-grow' }),
                h('button', { type: 'button', className: 'wslw-btn', disabled: busy, onClick: close }, t('cancel')),
                h('button', {
                  type: 'button',
                  className: 'wslw-btn wslw-primary',
                  disabled: busy || 'error' in target,
                  onClick: submit,
                }, busy ? t('adding') : t('add'))))) : null))
    }

    /**
     * Session “...” menu row: opens a terminal at that Session's working
     * directory and dismisses the menu on success. Failures keep the menu open
     * and report the Host diagnostic in the row.
     * @param {object} props Session row props, menu hook, and locale seat.
     */
    function TerminalMenuItem(props) {
      const { sessionId, useSessions, useMenuOpenState, t: translate } = props
      const t = typeof translate === 'function' ? translate : (key) => key
      const menu = typeof useMenuOpenState === 'function' ? useMenuOpenState() : [undefined, () => {}]
      const closeMenu = typeof menu[1] === 'function' ? menu[1] : () => {}
      const cwd = typeof useSessions === 'function' ? useSessions((state) => state.byId[sessionId]?.cwd) : undefined
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const hasCwd = typeof cwd === 'string' && cwd.trim() !== ''
      const isWsl = typeof cwd === 'string' && WSL_UNC.test(cwd)
      const label = isWsl ? t('terminal.menu.wsl') : t('terminal.menu.windows')

      const launch = async () => {
        if (busy) return
        if (!hasCwd) {
          setError(t('terminal.noCwd'))
          return
        }
        setBusy(true)
        setError(null)
        try {
          await requestTerminal(cwd)
          closeMenu()
        } catch (reason) {
          setError(t('terminal.failed', { message: messageOf(reason) }))
        } finally {
          setBusy(false)
        }
      }

      return h('button', {
        type: 'button',
        role: 'menuitem',
        className: 'tmn-menu',
        disabled: busy || !hasCwd,
        title: hasCwd ? `${label}\n${cwd}` : t('terminal.noCwd'),
        onClick: launch,
      },
        h(TerminalGlyph, { size: 15 }),
        h('span', { className: 'tmn-menuLabel' }, busy ? t('terminal.opening') : label),
        error !== null ? h('span', { className: 'tmn-menuError', role: 'alert', title: error }, error) : null)
    }

    /**
     * Session-header terminal action: opens an operating-system terminal at the
     * Session's current working directory. The Host route selects a WSL shell
     * for a WSL UNC directory and Windows Terminal/PowerShell otherwise.
     * @param {object} props Session standard props and locale seat.
     */
    function TerminalAction(props) {
      const { sessionId, useSessions, t: translate } = props
      const t = typeof translate === 'function' ? translate : (key) => key
      const cwd = typeof useSessions === 'function' ? useSessions((state) => state.byId[sessionId]?.cwd) : undefined
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const [anchor, setAnchor] = useState(null)
      const rootRef = useRef(null)
      const isWsl = typeof cwd === 'string' && WSL_UNC.test(cwd)
      const label = isWsl ? t('terminal.wsl') : t('terminal.windows')

      useEffect(() => {
        if (error === null) return undefined
        const timer = window.setTimeout(() => setError(null), 8000)
        return () => window.clearTimeout(timer)
      }, [error])

      const placeError = () => {
        const rect = rootRef.current?.getBoundingClientRect()
        if (rect === undefined) return
        const width = Math.min(320, window.innerWidth - 16)
        setAnchor({
          top: Math.min(rect.bottom + 6, window.innerHeight - 80),
          left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
        })
      }

      const launch = async () => {
        if (busy) return
        if (typeof cwd !== 'string' || cwd.trim() === '') {
          placeError()
          setError(t('terminal.noCwd'))
          return
        }
        setBusy(true)
        setError(null)
        try {
          await requestTerminal(cwd)
        } catch (reason) {
          placeError()
          setError(t('terminal.failed', { message: messageOf(reason) }))
        } finally {
          setBusy(false)
        }
      }

      const hasCwd = typeof cwd === 'string' && cwd.trim() !== ''
      return h('div', { className: 'tmn-root', ref: rootRef },
        h('button', {
          type: 'button',
          className: 'tmn-btn',
          'aria-label': label,
          'data-busy': busy || undefined,
          'data-error': error !== null || undefined,
          title: hasCwd ? `${label}\n${cwd}` : t('terminal.noCwd'),
          disabled: busy || !hasCwd,
          onClick: launch,
        }, h(TerminalGlyph, { size: 16 })),
        error !== null && anchor !== null
          ? h('div', { className: 'tmn-error', 'data-menu-material': '', role: 'alert', style: anchor }, error)
          : null)
    }

    /** Required Client services: slot registry, locale registry, and the Remote namespaces. */
    const inject = ['slots', 'locale', 'remote']

    /**
     * Register the dictionaries and the sidebar-foot action.
     * @param {object} ctx Client root context.
     */
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'wsl-workspaces: dictionaries')
      ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
        name: 'sidebar.footer.action',
        id: 'wsl-workspaces',
        order: 40,
        locale: NS,
        inject: () => ({
          createWorkspace: async (input) => {
            const service = ctx.get('workspaces')
            if (service !== undefined) return await service.create(input)
            const result = await ctx.remote.workspace.create(input)
            if (!result.ok) throw new Error(result.error.message)
            return result.value.workspace
          },
          pickDirectory: async () => {
            const picker = ctx.remote.directoryPicker
            if (picker === undefined) throw new Error('directory picker is unavailable')
            const result = await picker.pick()
            if (result.ok) return result.value
            const error = new Error(result.error.message)
            error.code = result.error.code
            throw error
          },
          listDirectory: async (path, signal) => {
            const picker = ctx.remote.directoryPicker
            if (picker === undefined) throw new Error('directory picker is unavailable')
            const result = await picker.list(path, signal)
            if (result.ok) return result.value
            const error = new Error(result.error.message)
            error.code = result.error.code
            throw error
          },
        }),
      }, WslFooterAction))
      ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
        name: 'conversation.session.header.utilities',
        id: 'wsl-workspaces-terminal',
        order: 0,
        locale: NS,
      }, TerminalAction))
      ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
        name: 'sidebar.workspaces.session.menu.item',
        id: 'wsl-workspaces-terminal',
        order: 500,
        locale: NS,
      }, TerminalMenuItem))
    }

    return { inject, apply, WslFooterAction, TerminalAction, TerminalMenuItem, resolveTarget, uncPath }
  },
})
