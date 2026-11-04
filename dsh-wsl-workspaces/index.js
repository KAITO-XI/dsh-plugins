/**
 * Host half of the WSL Workspaces bundle.
 *
 * Two capabilities share one path vocabulary:
 *
 * - `wsl_add_workspace` registers an existing directory inside a WSL
 *   distribution as a DSH workspace, accepting a Linux absolute path plus a
 *   distribution or a complete `\\wsl.localhost\<distro>\...` UNC path.
 * - `POST /wsl-workspaces/terminal` opens an operating-system terminal at an
 *   existing directory. A WSL UNC path opens a WSL shell inside the matching
 *   Linux directory; a Windows path opens Windows Terminal or PowerShell in
 *   that directory. The browser button in `client.js` calls this route.
 *
 * The module deliberately imports nothing but Node.js builtins: a bundle
 * linked into a profile resolves `@deepseek-ai/*` only from the Harness
 * installation, so every Harness contract here is expressed as a plain object
 * (raw JSON Schema parameters and a `{ schema, render }` output) instead of a
 * helper import.
 *
 * @module @local/dsh-wsl-workspaces
 */
import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'

/** Cordis plugin identity. */
export const name = 'wsl-workspaces'

/** Services the tool needs: the tool registry and the durable Workspace registry. */
export const inject = ['tools', 'workspaceRegistry']

/** Route the browser terminal button posts to. */
export const TERMINAL_ROUTE = '/wsl-workspaces/terminal'

/** `\\wsl.localhost\<distro>[\...]` or `\\wsl$\<distro>[\...]`, in either separator spelling. */
const WSL_UNC = /^[\\/]{2}(wsl\.localhost|wsl\$)[\\/]+([^\\/]+)(?:[\\/]+(.*))?$/i

/** Environment variables a launched terminal may inherit; everything else is dropped. */
const ENV_ALLOW = new Set([
  'ALLUSERSPROFILE',
  'APPDATA',
  'COMSPEC',
  'HOMEDRIVE',
  'HOMEPATH',
  'LOCALAPPDATA',
  'NUMBER_OF_PROCESSORS',
  'OS',
  'PATH',
  'PATHEXT',
  'PROCESSOR_ARCHITECTURE',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'SYSTEMDRIVE',
  'SYSTEMROOT',
  'TEMP',
  'TMP',
  'USERDOMAIN',
  'USERNAME',
  'USERPROFILE',
  'WINDIR',
  'WSL_DISTRO_NAME',
  'WSLENV',
])

/**
 * Join a UNC root and a path tail with single backslashes.
 * @param {string} mount UNC server name (`wsl.localhost`).
 * @param {string} distro WSL distribution (the UNC share).
 * @param {string|undefined} tail Optional path below the distribution root.
 * @returns {string} The normalized UNC path.
 */
function uncPath(mount, distro, tail) {
  const rest = (tail === undefined ? '' : tail).replace(/[\\/]+/g, '\\').replace(/^\\+|\\+$/g, '')
  return `\\\\${mount}\\${distro}${rest === '' ? '' : `\\${rest}`}`
}

/**
 * Translate one user-supplied WSL path into the Windows UNC spelling the Host
 * filesystem accepts.
 * @param {string} value Linux absolute path or a WSL UNC path.
 * @param {string|undefined} distro Distribution for a Linux path; ignored for a UNC path.
 * @param {string} mountName UNC server spelling used for Linux paths.
 * @returns {{path: string, distro: string}} The UNC path and the distribution it names.
 * @throws {TypeError} When the value is neither spelling, or a Linux path has no distribution.
 */
export function wslUncPath(value, distro, mountName) {
  const input = String(value).trim()
  if (input === '') throw new TypeError('WSL path must not be blank')
  const unc = WSL_UNC.exec(input)
  if (unc !== null) return { path: uncPath(unc[1], unc[2], unc[3]), distro: unc[2] }
  if (input.startsWith('/')) {
    const selected = String(distro ?? '').trim()
    if (selected === '') {
      throw new TypeError(`WSL path '${input}' needs a distribution name; pass it as the distro argument`)
    }
    return { path: uncPath(mountName, selected, input.slice(1)), distro: selected }
  }
  throw new TypeError(`'${input}' is not a WSL path; pass a Linux absolute path (/home/you/project) or a \\\\wsl.localhost\\<distro>\\... UNC path`)
}

/**
 * Classify a directory path for terminal launching.
 * @param {string} value Session working directory or workspace path.
 * @param {string|undefined} defaultDistro Distribution used for a bare Linux path on Windows.
 * @returns {{kind: 'wsl', distro: string, linux: string}|{kind: 'windows'|'unc'|'native', path: string}} Launch target.
 * @throws {TypeError} When the path is not absolute.
 */
export function terminalTarget(value, defaultDistro) {
  const input = String(value).trim()
  if (input === '') throw new TypeError('terminal path must not be blank')
  const unc = WSL_UNC.exec(input)
  if (unc !== null) {
    const tail = (unc[3] ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    return { kind: 'wsl', distro: unc[2], linux: `/${tail}` }
  }
  if (input.startsWith('/')) {
    if (process.platform !== 'win32') return { kind: 'native', path: input }
    const distro = String(defaultDistro ?? '').trim()
    if (distro === '') throw new TypeError(`'${input}' is a Linux path but no WSL distribution is configured`)
    return { kind: 'wsl', distro, linux: input }
  }
  if (/^[A-Za-z]:[\\/]/.test(input)) return { kind: 'windows', path: input }
  if (/^[\\/]{2}/.test(input)) return { kind: 'unc', path: input }
  throw new TypeError(`'${input}' is not an absolute path`)
}

/**
 * Candidate launchers for one target, most capable first.
 * @param {ReturnType<typeof terminalTarget>} target Classified path.
 * @returns {Array<{label: string, command: string, args: string[], cwd?: string}>} Detached launch candidates.
 */
export function terminalLaunchers(target) {
  if (target.kind === 'wsl') {
    // Launch wsl.exe directly: Windows Terminal re-parses a nested `wsl.exe -d`
    // command line as its own `-d` (startingDirectory), which drops `--cd` and
    // opens the distribution's default directory instead of the workspace.
    // A console launch still opens in the user's default terminal on Windows 11.
    const args = ['-d', target.distro, '--cd', target.linux]
    return [
      { label: 'wsl', command: 'wsl.exe', args },
      { label: 'wsl', command: 'C:\\Windows\\System32\\wsl.exe', args },
    ]
  }
  if (target.kind === 'windows') {
    return [
      { label: 'windows-terminal', command: 'wt.exe', args: ['-d', target.path] },
      { label: 'powershell', command: 'powershell.exe', args: ['-NoLogo', '-NoExit'], cwd: target.path },
      { label: 'powershell', command: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', args: ['-NoLogo', '-NoExit'], cwd: target.path },
      { label: 'cmd', command: process.env.ComSpec ?? 'cmd.exe', args: ['/K'], cwd: target.path },
    ]
  }
  if (target.kind === 'unc') {
    return [
      { label: 'windows-terminal', command: 'wt.exe', args: ['-d', target.path] },
      { label: 'cmd', command: process.env.ComSpec ?? 'cmd.exe', args: ['/K', `pushd "${target.path.replace(/"/g, '')}"`] },
    ]
  }
  return [
    { label: 'shell', command: process.env.SHELL ?? '/bin/sh', args: [], cwd: target.path },
  ]
}

/** Environment for a launched terminal: an allowlist plus shell locale hints, never credentials. */
function terminalEnvironment() {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    const upper = key.toUpperCase()
    if (ENV_ALLOW.has(upper) || /^(WSL|WT_|LANG|LC_|TERM$)/.test(upper)) {
      if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/.test(upper)) continue
      env[key] = value
    }
  }
  if (env.TERM === undefined) env.TERM = 'xterm-256color'
  return env
}

/**
 * Spawn one detached process and resolve once Windows accepted it.
 * @param {{command: string, args: string[], cwd?: string}} candidate Launch candidate.
 * @returns {Promise<void>} Resolves on the spawn event or after the launch watch window.
 */
function spawnDetached(candidate) {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer
    const child = spawn(candidate.command, candidate.args, {
      cwd: candidate.cwd,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      env: terminalEnvironment(),
    })
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error !== undefined) {
        reject(error)
        return
      }
      child.unref()
      resolve()
    }
    timer = setTimeout(() => finish(undefined), 1500)
    child.once('spawn', () => finish(undefined))
    child.once('error', (error) => finish(error))
  })
}

/** Send one JSON response without caching. */
function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/**
 * Read a bounded UTF-8 request body.
 * @returns {Promise<string|null>} The body, or null past the ceiling.
 */
function readBoundedBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        done = true
        resolve(null)
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!done) resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (error) => {
      if (done) return
      done = true
      reject(error)
    })
  })
}

/**
 * Answer one terminal launch request.
 * @param {object} ctx Context with `connection` and `webServer`.
 * @param {string|undefined} defaultDistro Configured distribution for bare Linux paths.
 * @param {import('node:http').IncomingMessage} req Request.
 * @param {import('node:http').ServerResponse} res Response.
 */
async function handleTerminal(ctx, defaultDistro, req, res) {
  const connection = ctx.get('connection')
  const rejection = connection === undefined ? 503 : connection.requestRejection(req)
  if (rejection !== undefined) {
    res.statusCode = rejection
    res.end()
    return
  }
  if (req.method !== 'POST') {
    res.statusCode = 405
    res.setHeader('allow', 'POST')
    res.end()
    return
  }
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) {
    sendJson(res, 415, { ok: false, error: 'content-type must be application/json' })
    return
  }
  const body = await readBoundedBody(req, 65536)
  if (body === null) {
    sendJson(res, 413, { ok: false, error: 'request body is too large' })
    return
  }
  let request
  try {
    request = JSON.parse(body)
  } catch {
    sendJson(res, 400, { ok: false, error: 'request body is not valid JSON' })
    return
  }
  const path = request !== null && typeof request === 'object' ? request.path : undefined
  if (typeof path !== 'string' || path.trim() === '') {
    sendJson(res, 400, { ok: false, error: 'path must be a non-empty string' })
    return
  }
  const target = String(path).trim()
  let info
  try {
    info = await stat(target)
  } catch {
    sendJson(res, 400, { ok: false, error: `'${target}' is not reachable` })
    return
  }
  if (!info.isDirectory()) {
    sendJson(res, 400, { ok: false, error: `'${target}' is not a directory` })
    return
  }
  let classified
  try {
    classified = terminalTarget(target, defaultDistro)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
    return
  }
  const failures = []
  for (const candidate of terminalLaunchers(classified)) {
    try {
      await spawnDetached(candidate)
      sendJson(res, 200, { ok: true, kind: classified.kind, launcher: candidate.label })
      return
    } catch (error) {
      failures.push(`${candidate.label}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  sendJson(res, 500, { ok: false, error: `no terminal could be started (${failures.join('; ')})` })
}

/** Tool parameter schema: one required WSL path and an optional distribution. */
const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: {
      type: 'string',
      description: 'Linux absolute path inside WSL, or a complete \\\\wsl.localhost\\<distro>\\... UNC path.',
    },
    distro: {
      type: 'string',
      description: 'WSL distribution name for a Linux path (for example Ubuntu-22.04). Ignored when path is already a WSL UNC path.',
    },
  },
  required: ['path'],
}

/** Structured result of one registration. */
const OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: 'Canonical Windows UNC path of the registered workspace.' },
    title: { type: 'string', description: 'Workspace display title.' },
    distro: { type: 'string', description: 'WSL distribution that owns the directory.' },
    created: { type: 'boolean', description: 'Whether this call created the workspace instead of finding it already registered.' },
  },
  required: ['path', 'title', 'distro', 'created'],
}

/**
 * Register the workspace tool and the browser terminal route.
 * @param {object} ctx Context carrying the tool registry, Workspace registry, and Web server.
 * @param {{defaultDistro?: string, mountName?: string}} [config] Deployment policy from the Loader row.
 */
export function apply(ctx, config = {}) {
  const mountName = config.mountName ?? 'wsl.localhost'
  ctx.tools.register({
    name: 'wsl_add_workspace',
    description: 'Add an existing project directory inside a WSL distribution as a DSH workspace. Accepts a Linux absolute path plus a distribution name (for example path "/home/me/project", distro "Ubuntu-22.04"), or a complete Windows UNC path such as "\\\\wsl.localhost\\Ubuntu-22.04\\home\\me\\project". The directory must already exist. Use this when the user wants a WSL project to appear in the DSH workspace sidebar; a session created in that workspace then runs with the directory as its working directory.',
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: value.created
          ? `Added workspace "${value.title}" at ${value.path}`
          : `Workspace "${value.title}" was already registered at ${value.path}`,
      }],
    },
    async execute(args) {
      const target = wslUncPath(args.path, args.distro ?? config.defaultDistro, mountName)
      let info
      try {
        info = await stat(target.path)
      } catch (error) {
        throw new Error(`cannot add WSL workspace: '${target.path}' is not reachable (${error instanceof Error ? error.message : String(error)})`)
      }
      if (!info.isDirectory()) throw new Error(`cannot add WSL workspace: '${target.path}' is not a directory`)
      const existing = await ctx.workspaceRegistry.resolveByPath(target.path)
      const workspace = existing ?? await ctx.workspaceRegistry.create(target.path)
      return {
        path: workspace.path,
        title: workspace.title,
        distro: target.distro,
        created: existing === undefined,
      }
    },
    presentCall: () => ({
      card: 'generic',
      title: 'Add WSL workspace',
      kind: 'other',
    }),
  })
  ctx.inject(['webServer', 'connection'], (webCtx) => {
    webCtx.effect(
      () => webCtx.webServer.register({
        kind: 'exact',
        path: TERMINAL_ROUTE,
        handler: (req, res) => handleTerminal(webCtx, config.defaultDistro, req, res),
      }),
      'wsl-workspaces: terminal route',
    )
  })
}
