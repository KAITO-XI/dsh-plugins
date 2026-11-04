/**
 * Shared git runtime for the `@local/dsh-git` plugin.
 *
 * Everything here is dependency-free (Node built-ins only) so the same code
 * runs inside the DSH host process (cordis plugin) and inside the standalone
 * MCP stdio server.
 *
 * Design rules that every tool module must follow:
 * - Never invoke a shell: `execFile` + fixed argv, so pathspecs and messages
 *   cannot be reinterpreted by cmd.exe.
 * - Always pass `-C <repoRoot>`, `--no-pager`, and `-c core.quotepath=false`
 *   so output is stable, UTF-8 friendly, and never blocks on a pager.
 * - Bound every call: byte buffer, wall-clock timeout, and output truncation.
 * - Destructive commands need an explicit `confirm: true` from the model.
 *
 * @module @local/dsh-git/lib/git
 */
import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import path from 'node:path'

/** One git invocation may not exceed this many stdout bytes. */
const MAX_BUFFER = 32 * 1024 * 1024

/** Default wall-clock budget for a local git command. */
export const TIMEOUT_LOCAL = 30000

/** Wall-clock budget for commands that talk to a remote. */
export const TIMEOUT_NETWORK = 180000

/** Wall-clock budget for a clone of an unknown-size repository. */
export const TIMEOUT_CLONE = 600000

/** Default ceiling on characters returned to the model. */
export const DEFAULT_MAX_CHARS = 20000

/** Hard ceiling on characters returned to the model. */
export const HARD_MAX_CHARS = 200000

/** Marker appended to truncated output. */
const TRUNCATION_NOTE = '\n… [output truncated]'

/**
 * A user-facing failure. The message is shown to the model verbatim, so it must
 * explain what was wrong and how to fix the call.
 */
export class GitError extends Error {
  /**
   * @param {string} message Actionable description.
   * @param {{ detail?: string }} [options] Extra diagnostic (git stderr).
   */
  constructor(message, options = {}) {
    super(message)
    this.name = 'GitError'
    this.detail = options.detail
  }
}

/** Cached absolute path of the git executable, or null before first probe. */
let cachedGitExecutable

/**
 * Candidate git executables, in probe order.
 * @returns {string[]} Absolute paths and bare names to try.
 */
function gitCandidates() {
  const fromEnv = process.env.DSH_GIT_PATH
  const candidates = [
    ...(typeof fromEnv === 'string' && fromEnv.trim() !== '' ? [fromEnv.trim()] : []),
    'git',
    'git.exe',
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files\\Git\\bin\\git.exe',
    'C:\\Program Files\\Git\\mingw64\\bin\\git.exe',
    'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
  ]
  return [...new Set(candidates)]
}

/**
 * Probe once for a working git executable.
 * @returns {Promise<string>} Absolute path or bare name accepted by execFile.
 */
export async function resolveGitExecutable() {
  if (cachedGitExecutable !== undefined) return cachedGitExecutable
  for (const candidate of gitCandidates()) {
    if (candidate.includes('\\') || candidate.includes('/')) {
      if (!existsSync(candidate)) continue
    }
    const result = await runProcess(candidate, ['--version'], { timeout: 10000 }).catch(() => undefined)
    if (result !== undefined && result.code === 0) {
      cachedGitExecutable = candidate
      return candidate
    }
  }
  throw new GitError(
    'git executable not found. Install Git for Windows (https://git-scm.com/download/win) '
    + 'or set the DSH_GIT_PATH environment variable to an absolute git.exe path.',
  )
}

/**
 * Environment for every git child process: no interactive prompts, no pager,
 * UTF-8 output.
 * @returns {NodeJS.ProcessEnv} Environment overrides merged over the parent env.
 */
export function gitEnv() {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: 'echo',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_CONFIG_NOSYSTEM: process.env.DSH_GIT_IGNORE_SYSTEM_CONFIG === '1' ? '1' : process.env.GIT_CONFIG_NOSYSTEM,
    // Keep credential dialogs (Git Credential Manager) from blocking a tool call.
    GCM_INTERACTIVE: 'never',
    LC_ALL: process.env.LC_ALL ?? 'C.UTF-8',
  }
}

/**
 * Run one process without a shell and capture UTF-8 stdout/stderr.
 * @param {string} command Executable.
 * @param {string[]} args Fixed argument vector.
 * @param {{ timeout?: number, cwd?: string, env?: NodeJS.ProcessEnv, allowFailure?: boolean }} options Execution options.
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>} Outcome.
 */
function runProcess(command, args, options = {}) {
  const { timeout = TIMEOUT_LOCAL, cwd, env, allowFailure = true } = options
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      {
        cwd,
        env: env ?? gitEnv(),
        encoding: 'utf8',
        maxBuffer: MAX_BUFFER,
        timeout,
        killSignal: 'SIGKILL',
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const code = error === null || error === undefined
          ? 0
          : typeof error.code === 'number' ? error.code : typeof error.code === 'string' ? 0 : 1
        if (error !== null && error !== undefined && error.killed === true) {
          resolve({
            code,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: `command timed out after ${Math.round(timeout / 1000)}s and was killed`,
            timedOut: true,
          })
          return
        }
        if (error !== null && error !== undefined && error.code === 'ENOENT' && allowFailure !== true) {
          reject(new GitError(`command not found: ${command}`))
          return
        }
        resolve({
          code,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : error === null || error === undefined ? '' : String(error.message ?? error),
        })
      },
    )
    child.on('error', (error) => {
      reject(new GitError(`failed to start ${path.basename(command)}: ${error.message}`))
    })
  })
}

/**
 * Normalize a model-supplied path: trim, expand `~`, resolve against a base.
 * @param {unknown} value Raw path.
 * @param {string} base Directory used for relative paths.
 * @returns {string} Absolute path.
 */
export function normalizeInputPath(value, base = process.cwd()) {
  if (typeof value !== 'string' || value.trim() === '') return base
  let candidate = value.trim().replace(/^"(.*)"$/, '$1')
  if (candidate === '~') candidate = process.env.USERPROFILE ?? process.env.HOME ?? base
  else if (candidate.startsWith('~/') || candidate.startsWith('~\\')) {
    candidate = path.join(process.env.USERPROFILE ?? process.env.HOME ?? base, candidate.slice(2))
  }
  return path.resolve(base, candidate)
}

/**
 * Directory a tool call should start from: the explicit `path` argument, else
 * the server default root (cwd or DSH_GIT_ROOT).
 * @param {{ path?: unknown }} args Tool arguments.
 * @returns {string} Absolute directory.
 */
export function baseDirectory(args = {}) {
  const fallback = typeof process.env.DSH_GIT_ROOT === 'string' && process.env.DSH_GIT_ROOT.trim() !== ''
    ? process.env.DSH_GIT_ROOT.trim()
    : process.cwd()
  return normalizeInputPath(args.path, fallback)
}

/**
 * Resolve the repository that contains `directory`.
 *
 * `git rev-parse --show-toplevel` answers the working-tree root but fails in a
 * bare repository (there is no working tree), so a failed toplevel lookup falls
 * back to `--absolute-git-dir`, which works for bare repositories too.
 *
 * @param {string} directory Absolute directory or file inside a repository.
 * @param {{ command?: string }} [options] Execution overrides.
 * @returns {Promise<{ root: string, gitDir: string, startDir: string, bare: boolean }>} Repository description.
 */
export async function resolveRepo(directory, options = {}) {
  const startDir = directory
  if (!existsSync(startDir)) {
    throw new GitError(`path does not exist: ${startDir}`)
  }
  const asDir = statSync(startDir).isDirectory() ? startDir : path.dirname(startDir)
  const git = options.command ?? await resolveGitExecutable()
  const toplevel = await runProcess(git, ['-C', asDir, 'rev-parse', '--show-toplevel'], { timeout: TIMEOUT_LOCAL })
  if (toplevel.code === 0) {
    const root = toplevel.stdout.trim().replace(/\\+$/, '')
    const gitDirResult = await runProcess(git, ['-C', root, 'rev-parse', '--absolute-git-dir'], { timeout: TIMEOUT_LOCAL })
    const gitDir = gitDirResult.code === 0 ? gitDirResult.stdout.trim() : path.join(root, '.git')
    return { root, gitDir, startDir: asDir, bare: false }
  }
  // No working tree: either a bare repository or a directory git still treats as a repository.
  const gitDirResult = await runProcess(git, ['-C', asDir, 'rev-parse', '--absolute-git-dir'], { timeout: TIMEOUT_LOCAL })
  if (gitDirResult.code === 0) {
    const gitDir = gitDirResult.stdout.trim().replace(/\\+$/, '')
    const bareResult = await runProcess(git, ['-C', asDir, 'rev-parse', '--is-bare-repository'], { timeout: TIMEOUT_LOCAL })
    const bare = bareResult.code === 0 && bareResult.stdout.trim() === 'true'
    return { root: bare ? gitDir : asDir, gitDir, startDir: asDir, bare }
  }
  throw new GitError(
    `not a git repository: ${asDir}\nPass \`path\` as the repository root (or a directory inside it). `
    + 'Use git_repos to discover repositories under a parent folder.',
    { detail: toplevel.stderr.trim() },
  )
}

/**
 * Run one git command inside an already-resolved repository.
 * @param {{ root: string }} repo Resolved repository.
 * @param {string[]} args Arguments after the global options.
 * @param {{ timeout?: number, allowFailure?: boolean }} [options] Execution options.
 * @returns {Promise<{ code: number, stdout: string, stderr: string, timedOut?: boolean }>} Outcome.
 */
export async function runGit(repo, args, options = {}) {
  const git = await resolveGitExecutable()
  const argv = [
    '-c', 'core.quotepath=false',
    '-c', 'core.pager=cat',
    '-c', 'color.ui=false',
    '-C', repo.root,
    '--no-pager',
    ...args,
  ]
  return runProcess(git, argv, { timeout: options.timeout ?? TIMEOUT_LOCAL, allowFailure: options.allowFailure !== false })
}

/**
 * Run git and throw a `GitError` when it fails.
 * @param {{ root: string }} repo Resolved repository.
 * @param {string[]} args Arguments after the global options.
 * @param {{ timeout?: number, action?: string }} [options] Execution options.
 * @returns {Promise<string>} stdout, trimmed of trailing newlines.
 */
export async function gitOrThrow(repo, args, options = {}) {
  const result = await runGit(repo, args, { timeout: options.timeout })
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim()
    const label = options.action ?? `git ${args.filter((arg) => !arg.startsWith('-')).slice(0, 2).join(' ')}`
    throw new GitError(`${label} failed${result.timedOut === true ? ' (timed out)' : ''}: ${detail || `exit code ${result.code}`}`)
  }
  return result.stdout.replace(/\r?\n$/, '')
}

/**
 * Truncate long output for the model, keeping the head.
 * @param {string} text Output text.
 * @param {number} [maxChars] Ceiling.
 * @returns {string} Possibly truncated text plus a note.
 */
export function truncate(text, maxChars = DEFAULT_MAX_CHARS) {
  const limit = clampNumber(maxChars, { min: 1000, max: HARD_MAX_CHARS, fallback: DEFAULT_MAX_CHARS })
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}${TRUNCATION_NOTE} (${text.length} chars total, limit ${limit})`
}

/**
 * Clamp a numeric argument.
 * @param {unknown} value Raw value.
 * @param {{ min: number, max: number, fallback: number }} bounds Bounds.
 * @returns {number} Clamped integer.
 */
export function clampNumber(value, bounds) {
  const { min, max, fallback } = bounds
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(parsed)))
}

/**
 * Require an explicit confirmation flag for a destructive operation.
 * @param {unknown} confirm Caller flag.
 * @param {string} what Human description of the destructive action.
 */
export function requireConfirm(confirm, what) {
  if (confirm !== true) {
    throw new GitError(`${what} is destructive and requires confirm: true. Re-issue the call with confirm: true only if the user asked for it.`)
  }
}

/**
 * Standard output projection: every tool returns one text block.
 * @returns {{ schema: { type: 'string' }, render: (args: unknown, value: string) => Array<{ type: 'text', text: string }> }} Tool output descriptor.
 */
export function textOutput() {
  return {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : String(value) }],
  }
}

/**
 * Strip credentials from a remote URL before showing it to the model.
 * @param {string} url Remote URL.
 * @returns {string} URL with the userinfo segment masked.
 */
export function maskUrl(url) {
  return url.replace(/(\/\/)([^/@\s]+)@/g, '$1***@')
}

/**
 * Format a porcelain v1 status buffer (`-z`) into grouped entries.
 * @param {string} buffer NUL-separated status output.
 * @returns {{ branch: null|{ head: string, upstream: string|null, ahead: number, behind: number, detached: boolean }, entries: Array<{ index: string, worktree: string, path: string, originalPath?: string }> }} Parsed status.
 */
export function parsePorcelainStatus(buffer) {
  const entries = []
  let branch = null
  const tokens = buffer.split('\0')
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === '') continue
    if (token.startsWith('## ')) {
      branch = parseBranchHeader(token.slice(3))
      continue
    }
    if (token.length < 3) continue
    const index = token[0]
    const worktree = token[1]
    const parsed = { index, worktree, path: token.slice(3) }
    if (index === 'R' || index === 'C' || worktree === 'R' || worktree === 'C') {
      const from = tokens[i + 1]
      if (from !== undefined) {
        parsed.originalPath = from
        i += 1
      }
    }
    entries.push(parsed)
  }
  return { branch, entries }
}

/**
 * Parse the `##` line of porcelain v1 status.
 * @param {string} header Text after `## `.
 * @returns {{ head: string, upstream: string|null, ahead: number, behind: number, detached: boolean }} Branch summary.
 */
function parseBranchHeader(header) {
  let rest = header
  let detached = false
  if (rest.startsWith('HEAD (no branch)')) return { head: 'HEAD', upstream: null, ahead: 0, behind: 0, detached: true }
  if (rest.startsWith('No commits yet on ')) rest = rest.slice('No commits yet on '.length)
  let upstream = null
  let ahead = 0
  let behind = 0
  const bracket = rest.indexOf(' [')
  if (bracket >= 0) {
    const tracking = rest.slice(bracket + 2).replace(/\]$/, '')
    rest = rest.slice(0, bracket)
    const upstreamMatch = /\.\.\.(\S+)/.exec(rest)
    if (upstreamMatch !== null) upstream = upstreamMatch[1]
    const aheadMatch = /ahead (\d+)/.exec(tracking)
    if (aheadMatch !== null) ahead = Number(aheadMatch[1])
    const behindMatch = /behind (\d+)/.exec(tracking)
    if (behindMatch !== null) behind = Number(behindMatch[1])
  } else if (!rest.startsWith('Initial commit')) {
    const upstreamMatch = /\.\.\.(\S+)/.exec(rest)
    if (upstreamMatch !== null) upstream = upstreamMatch[1]
  }
  const headMatch = /\.\.\./.test(rest) ? rest.slice(0, rest.indexOf('...')) : rest
  if (headMatch === '' || headMatch === 'HEAD') detached = true
  return { head: headMatch === '' ? 'HEAD' : headMatch, upstream, ahead, behind, detached }
}

/**
 * Render a status summary as compact text.
 * @param {string} repoRoot Repository root.
 * @param {ReturnType<typeof parsePorcelainStatus>} status Parsed status.
 * @param {{ limit?: number, maxChars?: number }} [options] Rendering options.
 * @returns {string} Text for the model.
 */
export function renderStatus(repoRoot, status, options = {}) {
  const limit = clampNumber(options.limit, { min: 1, max: 5000, fallback: 400 })
  const lines = []
  const { branch } = status
  lines.push(`repo: ${repoRoot}`)
  if (branch !== null) {
    const tracking = branch.upstream === null
      ? 'no upstream'
      : `upstream ${branch.upstream} · ${branch.ahead === 0 && branch.behind === 0 ? 'in sync' : `ahead ${branch.ahead}, behind ${branch.behind}`}`
    lines.push(`branch: ${branch.head}${branch.detached ? ' (detached)' : ''} · ${tracking}`)
  }
  const staged = status.entries.filter((entry) => entry.index !== ' ' && entry.index !== '?')
  const unstaged = status.entries.filter((entry) => entry.worktree !== ' ' && entry.index !== '?')
  const untracked = status.entries.filter((entry) => entry.index === '?' && entry.worktree === '?')
  const conflicted = status.entries.filter((entry) => entry.index === 'U' || entry.worktree === 'U' || (entry.index === 'A' && entry.worktree === 'A') || (entry.index === 'D' && entry.worktree === 'D'))
  lines.push(`changes: ${staged.length} staged · ${unstaged.length} unstaged · ${untracked.length} untracked${conflicted.length > 0 ? ` · ${conflicted.length} conflicted` : ''}`)
  const section = (title, entries, describe) => {
    if (entries.length === 0) return
    lines.push('', `${title} (${entries.length}):`)
    for (const entry of entries.slice(0, limit)) lines.push(`  ${describe(entry)}`)
    if (entries.length > limit) lines.push(`  … ${entries.length - limit} more`)
  }
  section('staged', staged, (entry) => `${entry.index} ${entry.path}${entry.originalPath === undefined ? '' : ` (from ${entry.originalPath})`}`)
  section('unstaged', unstaged, (entry) => `${entry.worktree} ${entry.path}`)
  section('untracked', untracked, (entry) => entry.path)
  section('conflicted', conflicted, (entry) => entry.path)
  if (status.entries.length === 0) lines.push('', 'working tree clean')
  return lines.join('\n')
}

/**
 * Build a tool definition with the shared text output projection.
 * @param {{ name: string, description: string, parameters: object, execute: Function, presentCall: Function }} definition Tool pieces.
 * @returns {object} Tool definition accepted by `ctx.tools.register`.
 */
export function defineGitTool(definition) {
  return {
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
    output: textOutput(),
    execute: async (args) => definition.execute(args ?? {}),
    presentCall: definition.presentCall,
  }
}
