/**
 * Isolated environment for the verification suite.
 *
 * The suite must never depend on (or disturb) the developer's real git
 * configuration, so every git process is started with:
 *   - GIT_CONFIG_NOSYSTEM=1            (ignore /etc/gitconfig, i.e. core.autocrlf)
 *   - GIT_CONFIG_GLOBAL=<tmp>/…        (ignore ~/.gitconfig)
 *   - author/committer identity in env (no `git config --global` writes)
 *   - GIT_TERMINAL_PROMPT=0            (a remote must fail, never hang)
 *
 * @module test/lib/env
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** `…/impl/dsh-git/test` */
export const TEST_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

/** `…/impl/dsh-git` */
export const PLUGIN_DIR = path.dirname(TEST_DIR)

/** Scratch root for every fixture; wiped on each run. */
export const TMP_DIR = path.join(TEST_DIR, 'tmp')

/** Isolated global git config handed to every git child process. */
export const ISOLATED_GITCONFIG = path.join(TMP_DIR, 'gitconfig-isolated')

/** Identity used by fixtures and by the tools' git child processes. */
export const IDENTITY = {
  name: 'DSH Git Verifier',
  email: 'verifier@dsh-git.invalid',
}

/**
 * Delete a file or directory tree.
 *
 * `fs.rmSync(target, { recursive: true, force: true })` is a **silent no-op** in
 * this environment (verified independently: the tree survives and nothing is
 * thrown), so removal is done bottom-up with `unlinkSync`/`rmdirSync`, with a
 * PowerShell fallback for read-only or locked entries. The result is verified:
 * the function throws when anything is left behind.
 *
 * @param {string} target Absolute path to remove.
 */
export function removeTree(target) {
  if (!existsSync(target)) return
  try {
    const stat = lstatSync(target)
    if (stat.isDirectory()) {
      for (const entry of readdirSync(target)) removeTree(path.join(target, entry))
      rmdirSync(target)
      return
    }
    try {
      chmodSync(target, 0o666)
    } catch {
      /* chmod is best effort on Windows */
    }
    unlinkSync(target)
  } catch (error) {
    // Last resort for locked/read-only trees: PowerShell handles both flags.
    try {
      execFileSync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', `Remove-Item -LiteralPath '${target.replace(/'/g, "''")}' -Recurse -Force -ErrorAction Stop`],
        { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
      )
    } catch {
      throw new Error(`could not remove ${target}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/**
 * Reset the scratch directory and (re)create the isolated git config.
 * Called once by `run-all.mjs` BEFORE any suite is imported.
 *
 * The harness asserts that `test/tmp` really disappeared before recreating it:
 * a stale fixture is the classic source of fake "already a git repository" /
 * "requires confirm" failures.
 */
export function resetTmp() {
  removeTree(TMP_DIR)
  if (existsSync(TMP_DIR)) {
    throw new Error(`test/tmp could not be cleared (${TMP_DIR} still exists) — every fixture would run against stale state`)
  }
  mkdirSync(TMP_DIR, { recursive: true })
  if (readdirSync(TMP_DIR).length !== 0) {
    throw new Error(`test/tmp is not empty after the reset: ${readdirSync(TMP_DIR).join(', ')}`)
  }
  writeFileSync(
    ISOLATED_GITCONFIG,
    ['[core]', '\tautocrlf = false', '\tquotepath = true', '[commit]', '\tgpgsign = false', '[advice]', '\tdetachedHead = false', ''].join('\n'),
    'utf8',
  )
}

/**
 * Point this Node process (and every git it spawns through the plugin, which
 * copies `process.env`) at the isolated configuration.
 */
export function isolateProcessEnv() {
  process.env.GIT_CONFIG_GLOBAL = ISOLATED_GITCONFIG
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  process.env.GIT_TERMINAL_PROMPT = '0'
  process.env.GCM_INTERACTIVE = 'never'
  process.env.GIT_AUTHOR_NAME = IDENTITY.name
  process.env.GIT_AUTHOR_EMAIL = IDENTITY.email
  process.env.GIT_COMMITTER_NAME = IDENTITY.name
  process.env.GIT_COMMITTER_EMAIL = IDENTITY.email
  // The plugin falls back to cwd (or DSH_GIT_ROOT) when `path` is omitted.
  delete process.env.DSH_GIT_ROOT
  delete process.env.DSH_GIT_MCP_DEBUG
  delete process.env.DSH_GIT_PATH
  delete process.env.DSH_GIT_IGNORE_SYSTEM_CONFIG
}

/**
 * Run git synchronously and return `{ code, stdout, stderr }` without throwing.
 * @param {string} cwd Working directory.
 * @param {string[]} args Argument vector.
 * @returns {{ code: number, stdout: string, stderr: string }} Outcome.
 */
export function tryGit(cwd, args, envOverride) {
  try {
    const stdout = execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: envOverride ?? process.env,
      maxBuffer: 64 * 1024 * 1024,
    })
    return { code: 0, stdout: String(stdout), stderr: '' }
  } catch (error) {
    const code = typeof error.status === 'number' ? error.status : 1
    return {
      code,
      stdout: typeof error.stdout === 'string' ? error.stdout : '',
      stderr: typeof error.stderr === 'string' ? error.stderr : String(error.message ?? error),
    }
  }
}

/**
 * Run git synchronously and return trimmed stdout; throws with git's stderr.
 * @param {string} cwd Working directory.
 * @param {string[]} args Argument vector.
 * @returns {string} Trimmed stdout.
 */
export function git(cwd, args, envOverride) {
  const result = tryGit(cwd, args, envOverride)
  if (result.code !== 0) {
    throw new Error(`fixture git ${args.join(' ')} failed (${result.code}) in ${cwd}: ${result.stderr.trim() || result.stdout.trim()}`)
  }
  return result.stdout.replace(/\r?\n$/, '')
}

/** Create a directory (recursively) and return it. */
export function mkdir(...parts) {
  const target = path.join(...parts)
  mkdirSync(target, { recursive: true })
  return target
}

/** Write a UTF-8 file below `root`, creating parent directories. */
export function writeFile(root, relative, content) {
  const target = path.join(root, relative)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, content, 'utf8')
  return target
}

/** Read a UTF-8 file below `root`. */
export function readFile(root, relative) {
  return readFileSync(path.join(root, relative), 'utf8')
}

/** Whether a path exists. */
export function exists(target) {
  return existsSync(target)
}

/**
 * Initialize a fixture repository with deterministic local configuration.
 * @param {string} dir Repository directory (created when missing).
 * @param {{ branch?: string, autocrlf?: boolean }} [options] Fixture options.
 * @returns {string} Repository directory.
 */
export function makeRepo(dir, options = {}) {
  const branch = options.branch ?? 'main'
  mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-b', branch])
  git(dir, ['config', 'core.autocrlf', String(options.autocrlf === true)])
  git(dir, ['config', 'core.quotepath', 'true'])
  git(dir, ['config', 'commit.gpgsign', 'false'])
  return dir
}

/**
 * Stage everything and create one commit.
 * @param {string} repo Repository directory.
 * @param {string} message Commit message.
 * @returns {string} New HEAD sha.
 */
export function commitAll(repo, message) {
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', message])
  return git(repo, ['rev-parse', 'HEAD']).trim()
}

/** Current HEAD sha, or null on an unborn branch. */
export function headSha(repo) {
  const result = tryGit(repo, ['rev-parse', 'HEAD'])
  return result.code === 0 ? result.stdout.trim() : null
}

/**
 * Immutable snapshot of the observable repository state, used to prove that a
 * rejected destructive call changed nothing.
 * @param {string} repo Repository directory.
 * @param {string[]} [files] Extra files whose content must be captured.
 * @returns {Record<string, string|null>} Snapshot.
 */
export function snapshotRepo(repo, files = []) {
  const capture = (args) => {
    const result = tryGit(repo, args)
    return result.code === 0 ? result.stdout : `<exit ${result.code}>`
  }
  const snapshot = {
    head: headSha(repo),
    symbolicHead: capture(['symbolic-ref', '--short', 'HEAD']),
    status: capture(['status', '--porcelain=v1', '-z']),
    staged: capture(['diff', '--cached', '--name-status']),
    worktree: capture(['diff', '--name-status']),
    stash: capture(['stash', 'list', '--format=%H %gs']),
    tags: capture(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/tags']),
    branches: capture(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/remotes']),
    remotes: capture(['remote', '-v']),
    reflog: capture(['reflog', '--format=%H %gs']),
    files: {},
  }
  for (const relative of files) {
    try {
      snapshot.files[relative] = readFileSync(path.join(repo, relative), 'utf8')
    } catch {
      snapshot.files[relative] = null
    }
  }
  return snapshot
}

/**
 * First differing key between two snapshots, or null when identical.
 * @param {Record<string, any>} before Snapshot before the call.
 * @param {Record<string, any>} after Snapshot after the call.
 * @returns {string|null} Description of the difference.
 */
export function snapshotDiff(before, after) {
  for (const key of Object.keys(before)) {
    const left = JSON.stringify(before[key])
    const right = JSON.stringify(after[key])
    if (left !== right) return `${key}: before=${left} after=${right}`
  }
  return null
}
